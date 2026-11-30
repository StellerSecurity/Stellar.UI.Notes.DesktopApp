'use strict';

function syncOperation(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'stellarprivatenotesuiappapiprod.stellarsecurity.com') return null;
    return /^\/api\/v1\/notescontroller\/(upload|download|sync-plan)$/.exec(url.pathname)?.[1] || null;
  } catch { return null; }
}

function safeSyncFailure(args) {
  if (args?.[0]?.value !== '[notes-sync-failure]' || typeof args?.[1]?.value !== 'string') return null;
  try {
    const value = JSON.parse(args[1].value);
    return {
      operation: ['upload', 'delete'].includes(value.operation) ? value.operation : 'other',
      status: Number.isInteger(value.status) && value.status >= 0 && value.status <= 599 ? value.status : null,
      reason: ['confirmation-mismatch', 'timeout', 'payload-too-large', 'connection-failed', 'http-error', 'other'].includes(value.reason) ? value.reason : 'other',
      requestBytes: Number.isSafeInteger(value.requestBytes) && value.requestBytes >= 0 ? value.requestBytes : null,
      noteCount: Number.isSafeInteger(value.noteCount) && value.noteCount >= 0 ? value.noteCount : null,
    };
  } catch { return null; }
}

function summarizeQueue(value, now) {
  if (!Array.isArray(value)) return { available: false };
  const age = n => Number.isFinite(n) ? now - n : null;
  return { available: true, count: value.length, items: value.slice(-10).map(item => ({
    type: ['upload', 'delete'].includes(item?.type) ? item.type : 'other',
    attempt: Number.isSafeInteger(item?.attempt) ? item.attempt : null,
    conflict: item?.conflict === true,
    dueInMs: Number.isFinite(item?.nextAt) ? item.nextAt - now : null,
    ageMs: age(item?.createdAt),
    noteCount: Array.isArray(item?.payload?.notes) ? item.payload.notes.length : null,
    noteAgeMs: Array.isArray(item?.payload?.notes) ? item.payload.notes.slice(0, 10).map(note => age(note?.last_modified)) : [],
  })) };
}

const snapshotExpression = `(async () => {
  const state = {online:navigator.onLine,visibility:document.visibilityState,focused:document.hasFocus(),
    offlineTextPresent:(document.querySelector('.ql-editor')?.textContent || '').includes('OFFLINE-RETURN')};
  try {
    if (!(await indexedDB.databases()).some(db => db.name === '__stellar_notes')) return {...state,outbox:{available:false,databaseAbsent:true}};
    const value = await new Promise((resolve,reject) => {
      const request=indexedDB.open('__stellar_notes');
      request.onupgradeneeded=()=>request.transaction.abort();
      request.onerror=()=>reject(Error('QA queue unavailable'));
      request.onsuccess=()=>{
        const db=request.result;
        if(!db.objectStoreNames.contains('_ionickv')){db.close();resolve(null);return;}
        const tx=db.transaction('_ionickv','readonly');
        const read=tx.objectStore('_ionickv').get('notes.sync.outbox.v1');
        read.onsuccess=()=>resolve(read.result);read.onerror=()=>reject(Error('QA queue unavailable'));
        tx.oncomplete=()=>db.close();tx.onabort=()=>{db.close();reject(Error('QA queue unavailable'));};
      };
    });
    return {...state,outbox:(${summarizeQueue.toString()})(value,Date.now())};
  } catch {return {...state,outbox:{available:false}};}
})()`;

module.exports = { syncOperation, safeSyncFailure, summarizeQueue, snapshotExpression };
