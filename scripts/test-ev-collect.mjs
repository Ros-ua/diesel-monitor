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
test('HTTP 503 and 429 followed by third attempt recovers',async()=>{let calls=0;let s=await overpass(QUERY,d=>parseStations(d,4,now),{sleep,fetchFn:async()=>++calls<3?bad([503,429][calls-1]):ok(response())});assert.equal(calls,3);assert.equal(s.length,4);});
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
