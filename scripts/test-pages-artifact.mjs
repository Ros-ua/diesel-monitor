import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForPagesArtifact } from './wait-pages-artifact.mjs';

const config = {
  apiUrl:'https://api.github.com', repository:'Ros-ua/diesel-monitor',
  runId:'51023916520', artifactId:'17532382354', token:'synthetic-token',
};
const artifact = {id:17532382354,name:'github-pages',size_in_bytes:10994746,expired:false,workflow_run:{id:51023916520}};
const json = (...artifacts) => ({ok:true,json:async()=>({total_count:artifacts.length,artifacts})});
const http = status => ({ok:false,status,json:async()=>{throw new Error('must not read error body');}});
function run(fetchFn, delays=[], extras={}) {
  return waitForPagesArtifact({...config,fetchFn,sleep:async ms=>delays.push(ms),...extras});
}

test('exact id, name, run and positive size; GET scoped to current run',async()=>{
 const waits=[]; let calls=0;
 await run(async(url,opts)=>{
   calls++;
   assert.equal(url,'https://api.github.com/repos/Ros-ua/diesel-monitor/actions/runs/51023916520/artifacts?name=github-pages&per_page=100');
   assert.equal(opts.headers.Authorization,'Bearer synthetic-token');assert.equal(opts.redirect,'error');
   assert.ok(opts.signal); return json(artifact);
 },waits);
 assert.deepEqual(waits,[10000,5000]);assert.equal(calls,1);
});
test('later visibility after empty result/503 is accepted',async()=>{
 const waits=[];let calls=0;
 await run(async()=>[json(),http(503),json(artifact)][calls++],waits);
 assert.equal(calls,3); assert.deepEqual(waits,[10000,5000,5000,5000]);
});
test('404 or network failure is retried',async()=>{
 let calls=0;await run(async()=>{calls++;if(calls===1)throw new Error('transport');return calls===2?http(404):json(artifact);});assert.equal(calls,3);
});
test('six empty results fail closed; exactly five between-attempt sleeps',async()=>{
 const waits=[];let calls=0;await assert.rejects(run(async()=>{calls++;return json();},waits),/bounded wait/);
 assert.equal(calls,6);assert.deepEqual(waits,[10000,5000,5000,5000,5000,5000]);
});
test('permission/rate-limit response fails immediately',async()=>{
 for(const status of [401,403,429]){let calls=0;await assert.rejects(run(async()=>{calls++;return http(status);}),new RegExp('HTTP '+status));assert.equal(calls,1);}
});
test('expired, empty, wrong ID, wrong name, wrong run rejected',async()=>{
 for(const changed of [{expired:true},{size_in_bytes:0},{id:1},{name:'wrong'},{workflow_run:{id:9}},{workflow_run:undefined}]) {
   let calls=0;await assert.rejects(run(async()=>{calls++;return json({...artifact,...changed});}),/Unexpected Pages artifact/);assert.equal(calls,1);
 }
});
test('multiple name matches or inconsistent pagination fail closed',async()=>{
 await assert.rejects(run(async()=>json(artifact,{...artifact,id:1})),/Multiple/);
 await assert.rejects(run(async()=>({ok:true,json:async()=>({total_count:2,artifacts:[artifact]})})),/Unexpected artifact list/);
});
test('malformed response and no token fail closed',async()=>{
 await assert.rejects(run(async()=>({ok:true,json:async()=>null})),/Unexpected artifact list/);
 let calls=0;await assert.rejects(run(async()=>{calls++;return json(artifact);},[],{token:''}),/Invalid Pages artifact gate environment/);assert.equal(calls,0);
});
test('never send token to another host or invalid run',async()=>{
 for(const extras of [{apiUrl:'https://untrusted.example'},{runId:'../another'},{artifactId:'x'},{repository:'../a/b'}]){
   let calls=0;await assert.rejects(run(async()=>{calls++;return json(artifact);},[],extras),/Invalid Pages artifact gate environment/);assert.equal(calls,0);
 }
});
