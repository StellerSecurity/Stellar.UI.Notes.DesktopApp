'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Script}=require('node:vm');
const {syncOperation,safeSyncFailure,summarizeQueue,snapshotExpression}=require('./packaged-sync-diagnostics.cjs');
test('network diagnostics retain only known operation names on the production gateway',()=>{
  assert.equal(syncOperation('https://stellarprivatenotesuiappapiprod.stellarsecurity.com/api/v1/notescontroller/upload?token=PRIVATE'),'upload');
  for(const url of ['https://unrelated.invalid/api/v1/notescontroller/upload','http://stellarprivatenotesuiappapiprod.stellarsecurity.com/api/v1/notescontroller/upload','https://stellarprivatenotesuiappapiprod.stellarsecurity.com/api/v2/auth/refresh','invalid'])assert.equal(syncOperation(url),null);
});
test('sync warning diagnostics discard IDs, tokens, bodies and arbitrary strings',()=>{
  const value=safeSyncFailure([{value:'[notes-sync-failure]'},{value:JSON.stringify({operation:'upload',status:409,reason:'http-error',requestBytes:123,noteCount:1,token:'PRIVATE',body:'PRIVATE',id:'PRIVATE'})}]);
  assert.deepEqual(value,{operation:'upload',status:409,reason:'http-error',requestBytes:123,noteCount:1});
  assert.equal(JSON.stringify(value).includes('PRIVATE'),false);
  assert.equal(safeSyncFailure([{value:'unrelated'},{value:'PRIVATE'}]),null);
});
test('malformed warning values cannot inject data into the report',()=>{
  assert.equal(safeSyncFailure([{value:'[notes-sync-failure]'},{value:'not json'}]),null);
  const result=safeSyncFailure([{value:'[notes-sync-failure]'},{value:'{"operation":"PRIVATE","reason":"PRIVATE","status":"PRIVATE","requestBytes":-1,"noteCount":"PRIVATE"}'}]);
  assert.equal(JSON.stringify(result).includes('PRIVATE'),false);
});
test('outbox summaries contain bounded counts/timing and preserve conflict evidence without payloads',()=>{
  const op={type:'upload',attempt:2,conflict:true,nextAt:1200,createdAt:800,opId:'PRIVATE',payload:{notes:[{id:'PRIVATE',text:'PRIVATE',last_modified:900}],token:'PRIVATE'}};
  assert.deepEqual(summarizeQueue([op],1000),{available:true,count:1,items:[{type:'upload',attempt:2,conflict:true,dueInMs:200,ageMs:200,noteCount:1,noteAgeMs:[100]}]});
  const bounded=summarizeQueue(Array(100).fill(op),1000);
  assert.equal(bounded.items.length,10);assert.equal(JSON.stringify(bounded).includes('PRIVATE'),false);
  assert.deepEqual(summarizeQueue(null,1000),{available:false});
});
test('renderer snapshot is a valid read-only queue expression, with no credential reads',()=>{
  assert.doesNotThrow(()=>new Script(snapshotExpression));
  assert.match(snapshotExpression,/transaction\('_ionickv','readonly'\)/);
  assert.doesNotMatch(snapshotExpression,/ssToken|ssIdentity|localStorage|\.put\(|\.delete\(|\.clear\(/);
});
