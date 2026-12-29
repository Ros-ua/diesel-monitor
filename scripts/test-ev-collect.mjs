import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { QUERY, main, parseStations, overpass } from './ev-collect.mjs';

const now = Date.parse('2026-12-22T10:00:00Z');
const mkNode = id => ({ type:'node', id, lat:50.45, lon:30.52, tags:{ amenity:'charging_station', operator:'Ionity', 'socket:ccs':'1' } });
function response(n=4) {
 return { osm3s:{timestamp_osm_base:new Date(now-60_000).toISOString(),timestamp_areas_base:new Date(now-3600_000).toISOString()},elements:[...Array.from({length:n},(_,i)=>mkNode(i+1)),{type:'count',tags:{nodes:String(n),ways:'0',relations:'0',total:String(n)}}] };
}
const ok = data => ({ok:true,json:async()=>data});
const bad = status => ({ok:false,status,json:async()=>{throw new Error('should not parse');}});
const sleep = async()=>{};
test('valid payload, unchanged mapping; occupied excluded',()=>{let d=response();d.elements[0].lat=45;d.elements[0].lon=34;let s=parseStations(d,4,now);assert.equal(s.length,3);assert.equal(s[0].net,'Ionity');assert.deepEqual(s[0].sk,['CCS']);});
test('200 runtime remark',()=>{let d=response();d.remark='runtime error';assert.throws(()=>parseStations(d,4,now),/incomplete/);});
test('empty payload or missing final count',()=>{let d=response(0);assert.throws(()=>parseStations(d,4,now),/unsafe/);d=response();d.elements.pop();assert.throws(()=>parseStations(d,4,now),/count/);});
test('count mismatch and duplicate',()=>{let d=response();d.elements.pop();d.elements.pop();d.elements.push({type:'count',tags:{nodes:'4'}});assert.throws(()=>parseStations(d,4,now),/count/);d=response();d.elements[1].id=d.elements[0].id;assert.throws(()=>parseStations(d,4,now),/duplicate/);});
test('stale/missing/future timestamp',()=>{for(const t of ['2026-12-01T00:00:00Z',undefined,'2026-12-30T00:00:00Z']){let d=response();d.osm3s.timestamp_osm_base=t;assert.throws(()=>parseStations(d,4,now),/timestamp/);}});
test('area stale',()=>{let d=response();d.osm3s.timestamp_areas_base='2026-12-01T00:00:00Z';assert.throws(()=>parseStations(d,4,now),/area timestamp/);});
test('material count drop',()=>assert.throws(()=>parseStations(response(2),4,now),/unsafe/));
test('XML followed by valid retry on private.coffee',async()=>{const calls=[];let s=await overpass(QUERY,d=>parseStations(d,4,now),{sleep,fetchFn:async(url,opts)=>{calls.push(url);assert.match(opts.headers['User-Agent'],/github\.com\/Ros-ua\/diesel-monitor/);return calls.length===1?{ok:true,json:async()=>{throw new SyntaxError('Unexpected token <');}}:ok(response());}});assert.equal(s.length,4);assert.match(calls[0],/private\.coffee/);assert.equal(calls[1],calls[0]);});
test('HTTP 503 and 500 followed by third primary attempt recovers',async()=>{let calls=0;let s=await overpass(QUERY,d=>parseStations(d,4,now),{sleep,fetchFn:async(url)=>{assert.match(url,/private\.coffee/);return ++calls<3?bad([503,500][calls-1]):ok(response())}});assert.equal(calls,3);assert.equal(s.length,4);});
test('deadline abort then retry',async()=>{let calls=0;let s=await overpass(QUERY,d=>parseStations(d,4,now),{sleep,timeoutMs:1,fetchFn:async(_,opts)=>{if(++calls===1){assert.ok(opts.signal);await new Promise(r=>setTimeout(r,10));assert.ok(opts.signal.aborted);throw new Error('timeout');}return ok(response());}});assert.equal(s.length,4);});
test('three failed requests preserve byte-identical old snapshot, no temp file',async()=>{const dir=await mkdtemp(path.join(tmpdir(),'ev-test-'));try{const file=path.join(dir,'ev.json');const old=JSON.stringify({updated:'old',count:4,stations:[1,2,3,4]});await writeFile(file,old);let n=0;await assert.rejects(main({dataFile:file,now,sleep,fetchFn:async()=>{n++;return bad([502,504,502][n-1]);}}),/HTTP 502/);assert.equal(n,3);assert.equal(await readFile(file,'utf8'),old);assert.deepEqual(await readdir(dir),['ev.json']);}finally{await rm(dir,{recursive:true,force:true});}});
test('valid data writes only new complete snapshot atomically',async()=>{const dir=await mkdtemp(path.join(tmpdir(),'ev-test-'));try{const file=path.join(dir,'ev.json');await writeFile(file,JSON.stringify({updated:'old',count:4,stations:[1,2,3,4]}));await main({dataFile:file,now,sleep,fetchFn:async()=>ok(response())});const d=JSON.parse(await readFile(file,'utf8'));assert.equal(d.updated,new Date(now).toISOString());assert.equal(d.count,4);assert.equal(d.stations.length,4);assert.deepEqual(await readdir(dir),['ev.json']);}finally{await rm(dir,{recursive:true,force:true});}});
test('all calls are sequential same permitted endpoint, exact query and bounded backoff', async()=>{
 const delays=[],urls=[]; let inFlight=0;
 await assert.rejects(overpass(QUERY, d=>parseStations(d,4,now), {
   sleep: async ms=>delays.push(ms),
   fetchFn: async (url,opts)=>{
     assert.equal(inFlight++,0);
     urls.push(url);assert.equal(opts.method,'POST');assert.equal(decodeURIComponent(opts.body.slice(5)),QUERY);
     await Promise.resolve();inFlight--;
     const d=response();d.remark='runtime error';
     return ok(d);
   }
 }),/incomplete/);
 assert.equal(urls.length,3);assert.ok(urls.every(u=>u==='https://overpass.private.coffee/api/interpreter'));
 assert.deepEqual(delays,[8000,16000]);
});

const PRIMARY='https://overpass.private.coffee/api/interpreter';
const FALLBACK='https://ovp.dresel.systems/api/interpreter';
// Test-only network kill switch: every call must use a mock fetch.
globalThis.fetch = async()=>{ throw new Error('LIVE NETWORK FORBIDDEN IN TEST'); };
test('two gateways permit one fallback with exact same query and budget',async()=>{
 const calls=[], delays=[];
 const result=await overpass(QUERY,(d,{fallback})=>{assert.equal(fallback,true);return parseStations(d,4,now)}, {
   sleep:async ms=>delays.push(ms),
   fetchFn:async(url,opts)=>{
     calls.push(url);assert.equal(opts.redirect,'error');assert.equal(opts.method,'POST');
     assert.equal(decodeURIComponent(opts.body.slice(5)),QUERY);
     return calls.length<3?bad(504):ok(response());
   }
 });
 assert.equal(result.length,4);assert.deepEqual(calls,[PRIMARY,PRIMARY,FALLBACK]);assert.deepEqual(delays,[8000,16000]);
});
for(const status of [400,401,403,404,406,429]){
 test(`HTTP ${status} stops on primary, never bypasses denial or rate limit`,async()=>{
   let calls=[];await assert.rejects(overpass(QUERY,()=>{assert.fail('never validate')},{
     sleep,fetchFn:async url=>{calls.push(url);return calls.length===1?bad(503):bad(status)}
   }),new RegExp(`HTTP ${status}`));assert.deepEqual(calls,[PRIMARY,PRIMARY]);
 });
}
test('first valid primary response does not use or contact fallback',async()=>{
 const calls=[];let s=await overpass(QUERY,(d,{fallback})=>{assert.equal(fallback,false);return parseStations(d,4,now)},{sleep,fetchFn:async url=>{calls.push(url);return ok(response());}});
 assert.equal(s.length,4);assert.deepEqual(calls,[PRIMARY]);
});
test('gateway then invalid response never switches to fallback',async()=>{
 const calls=[];await assert.rejects(overpass(QUERY,d=>parseStations(d,4,now),{sleep,fetchFn:async url=>{
   calls.push(url);return calls.length===1?bad(504):ok({ ...response(),remark:'runtime error'});
 }}),/incomplete/);assert.deepEqual(calls,[PRIMARY,PRIMARY,PRIMARY]);
});
test('gateway then network failure never switches to fallback',async()=>{
 const calls=[];await assert.rejects(overpass(QUERY,d=>parseStations(d,4,now),{sleep,fetchFn:async url=>{
   calls.push(url);if(calls.length===1)return bad(504);throw new TypeError('network failed');
 }}),/network failed/);assert.deepEqual(calls,[PRIMARY,PRIMARY,PRIMARY]);
});
// Test-only fixture override lets an isolated offline runner verify against the
// exact historical map bytes; CI itself is deterministic and self-contained.
const snapshot = process.env.DIESEL_EV_TEST_FIXTURE
  ? await readFile(process.env.DIESEL_EV_TEST_FIXTURE)
  : Buffer.from(JSON.stringify({updated:'2026-12-14T19:41:19.273Z',count:908,
      stations:Array.from({length:908},(_,i)=>({lat:50.45,lon:30.52+i/100000,net:'Ionity',name:'Fixture '+i,pw:45,sk:['CCS']}))
    }));
const previousFixture = JSON.parse(snapshot.toString('utf8'));
assert.equal(previousFixture.count,908);
assert.equal(previousFixture.stations.length,908);
function tagsForStation(station){
 const tags={amenity:'charging_station'};
 if(station.net)tags.operator=station.net;
 if(station.name)tags.name=station.name;
 else if(station.net)tags.name='charging station';
 if(station.pw)tags.maxpower=String(station.pw);
 const socketTags={'Type2':'socket:type2','CCS':'socket:ccs','CHAdeMO':'socket:chademo','Type1':'socket:type1'};
 for(const value of station.sk??[])if(socketTags[value])tags[socketTags[value]]='1';
 return tags;
}
function fullFixture(){
 const els=previousFixture.stations.map((station,i)=>({type:'node',id:i+1,lat:station.lat,lon:station.lon,tags:tagsForStation(station)}));
 return {osm3s:{timestamp_osm_base:new Date(now-60_000).toISOString(),timestamp_areas_base:new Date(now-3600_000).toISOString()},elements:[...els,{type:'count',tags:{nodes:String(els.length),ways:'0',relations:'0',total:String(els.length)}}]};
}
function replaceCount(d,n){d.elements.splice(n);d.elements.push({type:'count',tags:{nodes:String(n),ways:'0',relations:'0',total:String(n)}});return d;}
async function fixtureRun({ending,expect,prior=snapshot}){
 const dir=await mkdtemp(path.join(tmpdir(),'ev-fallback-isolated-'));
 try{
   const file=path.join(dir,'ev.json');
   await writeFile(file,prior);
   const calls=[];
   const run=main({dataFile:file,now,sleep,fetchFn:async url=>{calls.push(url);return calls.length<3?bad(504):ending;}});
   if(expect){await assert.rejects(run,expect);assert.deepEqual(await readFile(file),prior);}
   else{await run;const data=JSON.parse(await readFile(file,'utf8'));assert.equal(data.count,908);assert.equal(data.stations.length,908);assert.equal(data.updated,new Date(now).toISOString());}
   assert.deepEqual(calls,[PRIMARY,PRIMARY,FALLBACK]);assert.deepEqual(await readdir(dir),['ev.json']);
 }finally{await rm(dir,{recursive:true,force:true});}
}
test('valid fallback updates only complete snapshot against 908-station baseline fixture',()=>fixtureRun({ending:ok(fullFixture())}));
const invalidFallbacks=[
 ['HTTP 504',()=>bad(504),/HTTP 504/],
 ['HTTP 429',()=>bad(429),/HTTP 429/],
 ['HTTP 206',()=>({ok:true,status:206,json:async()=>fullFixture()}),/partial HTTP 206/],
 ['HTML or invalid JSON',()=>({ok:true,json:async()=>{throw new SyntaxError('HTML')}}),/HTML/],
 ['runtime remark',()=>ok({...fullFixture(),remark:'runtime error'}),/incomplete/],
 ['empty result',()=>ok(replaceCount(fullFixture(),0)),/unsafe/],
 ['missing final count',()=>{let d=fullFixture();d.elements.pop();return ok(d)},/count/],
 ['mismatched final count',()=>{let d=fullFixture();d.elements.splice(10,1);return ok(d)},/count/],
 ['valid count marker but 700 stations only',()=>ok(replaceCount(fullFixture(),700)),/count below/],
 ['valid count marker but 907 stations only',()=>ok(replaceCount(fullFixture(),907)),/count below/],
 ['duplicated station ID',()=>{let d=fullFixture();d.elements[1].id=d.elements[0].id;return ok(d)},/duplicate/],
 ['missing area timestamp',()=>{let d=fullFixture();delete d.osm3s.timestamp_areas_base;return ok(d)},/freshness/],
 ['stale area timestamp',()=>{let d=fullFixture();d.osm3s.timestamp_areas_base='2026-12-01T00:00:00Z';return ok(d)},/area timestamp/],
 ['stale OSM timestamp',()=>{let d=fullFixture();d.osm3s.timestamp_osm_base='2026-12-01T00:00:00Z';return ok(d)},/timestamp/],
 ['future OSM timestamp',()=>{let d=fullFixture();d.osm3s.timestamp_osm_base='2026-12-30T00:00:00Z';return ok(d)},/timestamp/],
 ['bad count metadata',()=>{let d=fullFixture();d.elements.at(-1).tags.total='909';return ok(d)},/count metadata/],
 ['more than 10 percent coordinate mismatch',()=>{let d=fullFixture();for(let i=0;i<91;i++){d.elements[i].lat=50.123;d.elements[i].lon=30+i/100000;}return ok(d)},/geographically inconsistent/],
 ['outside bounds',()=>{let d=fullFixture();d.elements[0].lat=1;return ok(d)},/outside expected bounds/],
 ['growth over 25 percent',()=>{let d=fullFixture();d.elements.pop();for(let i=0;i<228;i++){d.elements.push({type:'node',id:10000+i,lat:50.33,lon:30+i/100000,tags:{amenity:'charging_station',operator:'Ionity'}})}d.elements.push({type:'count',tags:{nodes:String(d.elements.length),ways:'0',relations:'0',total:String(d.elements.length)}});return ok(d)},/growth exceeds/],
 ['invalid name metadata',()=>{let d=fullFixture();d.elements[0].tags.name=42;return ok(d)},/invalid station metadata/],
 ['network identity replaced',()=>{let d=fullFixture();for(const e of d.elements.slice(0,-1)){e.tags.operator='Tesla';e.tags.name='Fixture';}return ok(d)},/network metadata loss/],
 ['name metadata removed',()=>{let d=fullFixture();for(const e of d.elements.slice(0,-1)){e.tags.name='charging station';}return ok(d)},/name metadata loss/],
 ['power metadata removed',()=>{let d=fullFixture();for(const e of d.elements.slice(0,-1))delete e.tags.maxpower;return ok(d)},/power metadata loss/],
 ['socket metadata removed',()=>{let d=fullFixture();for(const e of d.elements.slice(0,-1))for(const k of Object.keys(e.tags))if(k.startsWith('socket:'))delete e.tags[k];return ok(d)},/socket metadata loss/],
 ['fallback snapshot older than previous publication',()=>{let d=fullFixture();let p=JSON.parse(snapshot);p.updated=new Date(now).toISOString();return {ending:ok(d),prior:Buffer.from(JSON.stringify(p))}},/freshness/]
];
for(const [name,make,expect] of invalidFallbacks){
 test(`fallback ${name} preserves byte-identical prior map and no temp files`,()=>{
   let v=make();return fixtureRun({ending:v.ending??v,prior:v.prior??snapshot,expect});
 });
}
test('90-percent multiset overlap threshold is relative and accepts conservative complete fallback',async()=>{
 let d=fullFixture();
 for(let i=0;i<90;i++){d.elements[i].lat=50.123;d.elements[i].lon=30+i/100000;}
 const p={...previousFixture,stations:previousFixture.stations.map(({lat,lon})=>({lat,lon}))};
 await fixtureRun({ending:ok(d),prior:Buffer.from(JSON.stringify(p))});
});
test('invalid previous snapshot fails before any fetch or write',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'ev-invalid-baseline-'));try{
  const file=path.join(dir,'ev.json');const old='{"count":908,"stations":[]}';await writeFile(file,old);
  let calls=0;await assert.rejects(main({dataFile:file,now,sleep,fetchFn:async()=>{calls++;return ok(fullFixture())}}),/invalid previous snapshot/);
  assert.equal(calls,0);assert.equal(await readFile(file,'utf8'),old);assert.deepEqual(await readdir(dir),['ev.json']);
 }finally{await rm(dir,{recursive:true,force:true})}
});

test('fallback count and overlap adapt to a different baseline of four points',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'ev-relative-'));
 try{
   const file=path.join(dir,'ev.json');
   const old=JSON.stringify({updated:'2026-12-14T19:41:19.273Z',count:4,stations:Array.from({length:4},()=>({lat:50.45,lon:30.52}))});
   await writeFile(file,old);
   let calls=0;
   const opts={dataFile:file,now,sleep,fetchFn:async()=>++calls<3?bad(504):ok(response())};
   await main(opts);assert.equal(JSON.parse(await readFile(file,'utf8')).count,4);
   await writeFile(file,old);calls=0;
   let d=response();d.elements[0].lat=50.46;
   await assert.rejects(main({...opts,fetchFn:async()=>++calls<3?bad(504):ok(d)}),/geographically inconsistent/);
   assert.equal(await readFile(file,'utf8'),old);
   assert.deepEqual(await readdir(dir),['ev.json']);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('primary HTTP206 with a self-consistent full JSON body fails closed, no fallback',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'ev-http206-'));
 try{
   const file=path.join(dir,'ev.json');await writeFile(file,snapshot);const calls=[];
   await assert.rejects(main({dataFile:file,now,sleep,fetchFn:async url=>{calls.push(url);return {ok:true,status:206,json:async()=>fullFixture()};}}),/partial HTTP 206/);
   assert.deepEqual(calls,[PRIMARY,PRIMARY,PRIMARY]);assert.deepEqual(await readFile(file),snapshot);
   assert.deepEqual(await readdir(dir),['ev.json']);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('fallback legitimate edits to known power, socket and names are accepted if present',async()=>{
 let d=fullFixture();
 // Only 5 changes to known networks, enough below 10% on both fixtures.
 const known=d.elements.slice(0,-1).filter((e,i)=>previousFixture.stations[i].net).slice(0,5);
 for(const e of known){e.tags.operator='Tesla';e.tags.name='Renamed';}
 for(let i=0;i<previousFixture.stations.length;i++){
   const prev=previousFixture.stations[i],e=d.elements[i];
   if(prev.pw)e.tags.maxpower='55';
   if(prev.sk.length){for(const k of Object.keys(e.tags))if(k.startsWith('socket:'))delete e.tags[k];e.tags['socket:type1']='1';}
   // Do not change names globally: names can themselves determine network.
   if(prev.name&&!prev.net)e.tags.name='Renamed';
 }
 await fixtureRun({ending:ok(d)});
});
