import { of, throwError } from 'rxjs';
import { RemoteDownloadSyncService } from './services/remote-download-sync.service';
import { HomePage } from './home/home.page';
import { AddNotePage } from './add-note/add-note.page';
import { NotesApiV1Service } from './services/notes-api-v1.service';
import { NotesService } from './services/notes.service';
import { OutboxStorage } from './services/outbox-storage.service';
import { SyncWorkerService } from './services/sync-worker.service';
import { CryptoService } from './services/crypto.service';
import { CryptoKeyService } from './services/crypto-key.service';
import { decryptTextWithMK, unpackCipherBlob } from '@stellarsecurity/stellar-crypto';

const keyText='12345678901234567890123456789012';
const key=Uint8Array.from(keyText,c=>c.charCodeAt(0));
function fixture(options: {offline?:boolean; fail?:boolean; protected?:boolean} = {}) {
  const crypto=new CryptoService();
  const note={id:'flags',title:options.protected ? crypto.encrypt('private title','pass') : 'title',
    text:options.protected ? crypto.encrypt('<p>private</p>','pass') : '<p>latest typed text</p>',
    last_modified:10,favorite:false,pinned:false,protected:!!options.protected,auto_wipe:false};
  let stored=JSON.stringify([note,{id:'other',text:'keep',last_modified:1}]);const queues=new Map<string,any>();
  const outbox=new OutboxStorage({create:async()=>{},get:async(k:string)=>structuredClone(queues.get(k)),set:async(k:string,v:any)=>{queues.set(k,structuredClone(v));}} as any);
  const notes=new NotesService();
  spyOn(notes,'getNotes').and.callFake(()=>stored);spyOn(notes,'setNotes').and.callFake(value=>{stored=value;});
  spyOn(notes,'appHasPasswordChallenge').and.returnValue(false);spyOn(notes,'setNoteIsUpdatedSubject');
  const server=new Map<string,any>();
  const http={post:jasmine.createSpy('post').and.callFake((_url:string,payload:any)=>{
    if(options.fail) return throwError(()=>({status:500}));
    for(const n of payload.notes ?? []) { if(Number(n.last_modified) >= Number(server.get(n.id)?.last_modified ?? 0)) server.set(n.id,structuredClone(n)); }
    return of({note_ack_v1:true});
  })};
  const secure={getItem:async(k:string)=>k==='ssEakB64'?btoa(keyText):'synthetic-token'};
  const api=new NotesApiV1Service(http as any,secure as any,new CryptoKeyService(),outbox,notes);
  const worker=new SyncWorkerService(http as any,outbox,{} as any,secure as any,notes);
  spyOn<any>(worker,'isOnline').and.callFake(async()=>!options.offline);
  const page:any=Object.create(HomePage.prototype);
  Object.assign(page,{notes:[{...note,text:'STALE SIDEBAR'}],noteService:notes,cryptoService:crypto,authService:{isLoggedIn:true},
    notesApiServiceV1:api,syncWorker:worker,applyFilters:()=>{},toastController:{create:async()=>({present:()=>{}})}});
  return {page,notes,note,outbox,worker,http,server,options,read:()=>JSON.parse(stored)};
}
const event=()=>({stopPropagation:()=>{}} as Event);

describe('Desktop favorite and pin durable immediate sync',()=>{
 for(const flag of ['favorite','pinned'] as const) {
  it('uploads '+flag+' on and off immediately, with current text and unchanged encryption format',async()=>{
    const f=fixture();const toggle=flag==='favorite'?'toggleFavoriteFromHome':'togglePinnedFromHome';
    for(const expected of [true,false]) {
      await f.page[toggle](event(),'flags');const saved=f.server.get('flags');
      expect(saved[flag]).toBe(expected);expect((await f.outbox.getAll()).length).toBe(0);
      expect(await decryptTextWithMK(key,{...unpackCipherBlob(saved.text),v:1,aad_b64:btoa('flags')})).toBe('<p>latest typed text</p>');
      expect(f.read().find((n:any)=>n.id==='other').text).toBe('keep');
      expect(saved.auto_wipe).toBeFalse();
    }
    expect(f.http.post.calls.count()).toBe(2);
  });
 }
 it('retains rapid mixed toggles offline, then uploads the final snapshot on reconnect',async()=>{
   const f=fixture({offline:true});
   await Promise.all(Array.from({length:51},(_,i)=>i%2 ? f.page.togglePinnedFromHome(event(),'flags') : f.page.toggleFavoriteFromHome(event(),'flags')));
   expect(f.http.post).not.toHaveBeenCalled();const pending=await f.outbox.getAll();expect(pending.length).toBe(1);
   f.options.offline=false;await f.worker.trySync();
   expect(f.server.get('flags').favorite).toBeFalse();expect(f.server.get('flags').pinned).toBeTrue();
   expect((await f.outbox.getAll()).length).toBe(0);
 });
 it('retains failed uploads and retries without reverting the local flag',async()=>{
   const f=fixture({fail:true});await f.page.toggleFavoriteFromHome(event(),'flags');
   expect(f.read()[0].favorite).toBeTrue();const [pending]=await f.outbox.getAll();expect(pending.attempt).toBe(1);
   f.options.fail=false;await f.outbox.update(pending.opId,op=>({...op,nextAt:0}));await f.worker.trySync();
   expect(f.server.get('flags').favorite).toBeTrue();expect((await f.outbox.getAll()).length).toBe(0);
 });
 it('keeps password-protected note contents encrypted and propagates flags into the open editor',async()=>{
   const f=fixture({protected:true});f.notes.currentNote={...f.note};
   await f.page.togglePinnedFromHome(event(),'flags');
   const saved=f.server.get('flags');expect(saved.protected).toBeTrue();expect(f.notes.currentNote.pinned).toBeTrue();
   expect(await decryptTextWithMK(key,{...unpackCipherBlob(saved.text),v:1,aad_b64:btoa('flags')})).toBe(f.note.text);
   expect(f.read()[0].text).toBe(f.note.text);
 });
 it('does not resurrect a missing note or upload after logout',async()=>{
   const f=fixture();await f.page.togglePinnedFromHome(event(),'missing');expect(f.http.post).not.toHaveBeenCalled();
   f.page.authService.isLoggedIn=false;await f.page.toggleFavoriteFromHome(event(),'flags');
   expect(f.read()[0].favorite).toBeTrue();expect(f.http.post).not.toHaveBeenCalled();
 });
 it('surfaces encryption failures while retaining local changes',async()=>{
   const f=fixture();spyOn(f.page.notesApiServiceV1,'upload').and.rejectWith(new Error('fixture failure'));
   const toast=spyOn(f.page.toastController,'create').and.callThrough();
   await f.page.togglePinnedFromHome(event(),'flags');expect(f.read()[0].pinned).toBeTrue();
   expect(f.notes.syncNeedsAttention$.value).toBeFalse();expect(toast).toHaveBeenCalled();
 });
 it('requests immediate durable uploads from the note actions menu too',async()=>{
   const page:any=Object.create(AddNotePage.prototype);page.currentNote={id:'a',favorite:false,pinned:false};
   const save=spyOn(page,'save');await page.toggleFavorite();await page.togglePinned();
   expect(save.calls.allArgs()).toEqual([[null,true],[null,true]]);
 });
});


describe('Desktop realtime download concurrency', () => {
 it('coalesces hints during an older download and waits for the fresh snapshot', async () => {
  const service:any=new RemoteDownloadSyncService({} as any,{} as any,{} as any,{} as any,{} as any,{} as any,{} as any);
  let release!:(value:boolean)=>void;
  const perform=spyOn(service,'performSync').and.returnValues(new Promise(resolve=>release=resolve),Promise.resolve(true));
  const first=service.requestImmediateSync('resume');
  const hints=Array.from({length:20},()=>service.requestImmediateSync('realtime'));
  expect(perform).toHaveBeenCalledTimes(1);release(true);await Promise.all([first,...hints]);
  expect(perform).toHaveBeenCalledTimes(2);
 });
 it('keeps ordinary concurrent refreshes single-flight', async () => {
  const service:any=new RemoteDownloadSyncService({} as any,{} as any,{} as any,{} as any,{} as any,{} as any,{} as any);
  const perform=spyOn(service,'performSync').and.resolveTo(true);
  await Promise.all([service.requestImmediateSync(),service.requestImmediateSync()]);
  expect(perform).toHaveBeenCalledTimes(1);
 });
});

describe('Open editor server metadata during the typing grace period',()=>{
 function editorFixture(remoteChanges:any={},baselineChanges:any={}) {
  const baseline:any={id:'typing-note',text:'<p>Last saved body</p>',title:'Last saved title',last_modified:10,base_version:10,
   favorite:false,pinned:false,protected:false,auto_wipe:true,folder:'',folder_id:null,...baselineChanges};
  const remote={...baseline,last_modified:20,base_version:20,favorite:true,pinned:true,folder:'Work',folder_id:'work',...remoteChanges};
  const state=new NotesService();
  spyOn(state,'getNotes').and.returnValue(JSON.stringify([remote,{id:'other',text:'preserve other note',last_modified:1}]));
  spyOn(state,'appHasPasswordChallenge').and.returnValue(false);spyOn(state,'shouldAskForPassword').and.returnValue(false);
  const acknowledge=spyOn(state,'reconcileServerConfirmation').and.callThrough();
  const render=jasmine.createSpy('setExternalContent');
  const page:any=Object.create(AddNotePage.prototype);
  Object.assign(page,{viewActive:true,note_locked:false,notes_id:baseline.id,currentNote:{...baseline},notes:[{...baseline}],
   notesService:state,authService:{isLoggedIn:true},typing:true,isEditingTitle:false,notes_password_stored:'',
   note_text:'<p><br></p><p>Uncommitted composition</p><p><br></p>',note_title:'Uncommitted title',
   richTextEditorComponent:{setExternalContent:render},cryptoService:new CryptoService()});
  const save=spyOn(page,'storeNoteInStorage').and.resolveTo();
  return {page,state,render,acknowledge,save,remote,baseline};
 }
 for(const editing of ['typing','isEditingTitle'])it('rebases metadata while '+editing+' without replacing draft text or the caret',()=>{
  const f=editorFixture();f.page.typing=editing==='typing';f.page.isEditingTitle=editing==='isEditingTitle';
  f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(20);expect(f.page.currentNote.favorite).toBeTrue();expect(f.page.currentNote.pinned).toBeTrue();
  expect(f.page.note_text).toBe('<p><br></p><p>Uncommitted composition</p><p><br></p>');expect(f.page.note_title).toBe('Uncommitted title');
  expect(f.render).not.toHaveBeenCalled();
  f.page.save(null);
  expect(f.page.currentNote.base_version).toBe(20);expect(f.page.currentNote.favorite).toBeTrue();expect(f.page.currentNote.pinned).toBeTrue();
  expect(f.page.currentNote.folder_id).toBe('work');expect(f.page.currentNote.text).toBe('<p><br></p><p>Uncommitted composition</p><p><br></p>');
 });
 it('does not rebase over a remote body change while the local editor is typing',()=>{
  const f=editorFixture({text:'<p>Different remote body</p>'});f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(10);expect(f.page.note_text).toContain('Uncommitted composition');expect(f.render).not.toHaveBeenCalled();
 });
 it('does not rebase over a different remote title',()=>{
  const f=editorFixture({title:'Different remote title'});f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(10);expect(f.page.note_title).toBe('Uncommitted title');expect(f.render).not.toHaveBeenCalled();
 });
 it('preserves remote auto-wipe metadata when the next text edit is saved',()=>{
  const f=editorFixture({auto_wipe:false});f.page.refreshSyncedNote();f.page.save(null);expect(f.page.currentNote.auto_wipe).toBeFalse();
 });
 it('can update metadata for an unlocked protected note without replacing its displayed draft',()=>{
  const f=editorFixture({}, {protected:true,text:'unchanged sealed body',title:'unchanged sealed title'});f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(20);expect(f.page.currentNote.text).toBe('unchanged sealed body');
  expect(f.page.note_text).toContain('Uncommitted composition');expect(f.render).not.toHaveBeenCalled();
 });
 it('does not acknowledge or rebase an outstanding local mutation',()=>{
  const f=editorFixture();f.state.markPendingMutation('typing-note','update',15);f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(10);expect(f.state.getPendingMutation('typing-note')).not.toBeNull();
  expect(f.acknowledge).not.toHaveBeenCalled();expect(f.render).not.toHaveBeenCalled();
 });
 for(const editing of [true,false])it('adopts an acknowledged own-save version without replacing the draft (typing='+editing+')',()=>{
  const f=editorFixture({last_modified:10,base_version:10},{base_version:5});f.page.typing=editing;
  f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(10);expect(f.render).not.toHaveBeenCalled();
  expect(f.page.note_text).toBe('<p><br></p><p>Uncommitted composition</p><p><br></p>');
  f.page.save(null);expect(f.page.currentNote.base_version).toBe(10);
 });
 for(const change of [{text:'different body'},{title:'different title'},{protected:true}])it('does not accept an equal-timestamp acknowledgement with changed content '+JSON.stringify(change),()=>{
  const f=editorFixture({last_modified:10,base_version:10,...change},{base_version:5});f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(5);expect(f.render).not.toHaveBeenCalled();
 });
 it('does not adopt an own-save acknowledgement while a newer local mutation is pending',()=>{
  const f=editorFixture({last_modified:10,base_version:10},{base_version:5});f.state.markPendingMutation('typing-note','update',11);f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(5);expect(f.render).not.toHaveBeenCalled();
 });
 it('does not roll back an already acknowledged base version',()=>{
  const f=editorFixture({last_modified:10,base_version:5},{base_version:10});f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(10);expect(f.render).not.toHaveBeenCalled();
 });
 it('does not apply an older metadata snapshot',()=>{
  const f=editorFixture({last_modified:5,base_version:5});f.page.refreshSyncedNote();expect(f.page.currentNote.base_version).toBe(10);
 });
 it('does not rebase over a changed protected-note envelope',()=>{
  const f=editorFixture({protected:true,text:'changed encrypted envelope'});f.page.refreshSyncedNote();
  expect(f.page.currentNote.base_version).toBe(10);expect(f.page.note_text).toContain('Uncommitted composition');expect(f.render).not.toHaveBeenCalled();
 });
});

describe('Durable own-upload confirmation ancestry',()=>{
 function setup() {
  const saved=new Map<string,any>();
  const storage={create:async()=>{},get:async(k:string)=>structuredClone(saved.get(k)),set:async(k:string,v:any)=>{saved.set(k,structuredClone(v));}};
  let serverVersion=10;
  const received:any[]=[];
  const http={post:jasmine.createSpy('post').and.callFake((_url:string,payload:any)=>{
   for(const note of payload.notes ?? []) {
    received.push(structuredClone(note));
    if(note.base_version!==serverVersion)return throwError(()=>({status:409}));
    serverVersion=Number(note.last_modified);
   }
   return of({note_ack_v1:true});
  })};
  function client() {
   const queue=new OutboxStorage(storage as any), state=new NotesService();
   const secure={getItem:async(k:string)=>k==='ssEakB64'?btoa(keyText):'synthetic-token'};
   const api=new NotesApiV1Service(http as any,secure as any,new CryptoKeyService(),queue,state);
   const worker=new SyncWorkerService(http as any,queue,{} as any,secure as any,state);
   spyOn<any>(worker,'isOnline').and.resolveTo(true);
   return {queue,api,worker};
  }
  const snapshot=(version:number,base=10):any=>({id:'confirmed-note',text:'<p><br></p><p>Saved '+version+'</p><p><br></p>',title:'Synthetic',last_modified:version,base_version:base,local_revision_id:'local-'+version,local_revision_parents:['local-'+(version-10)]});
  return {saved,storage,http,received,client,snapshot,version:()=>serverVersion};
 }
 it('uploads three offline edits after successive restarts even before the editor receives its own download echo',async()=>{
  const f=setup();
  for(const version of [20,30,40]) {
   const c=f.client(); // Same persisted queue, new process/edit session, stale editor base.
   await c.api.upload(0,[f.snapshot(version)],undefined,[],true,true);
   await c.worker.trySync();
   expect(f.version()).withContext('offline edit '+version).toBe(version);
   expect(await c.queue.getAll()).withContext('no stranded conflict after restart').toEqual([]);
  }
  expect(f.received.map(n=>n.base_version)).toEqual([10,20,30]);
 });
 it('retains an independent branch from the same old base instead of overwriting an accepted edit',async()=>{
  const f=setup(),c=f.client();await c.api.upload(0,[f.snapshot(20)]);
  const independent=f.snapshot(30);independent.local_revision_parents=['local-10'];
  await c.api.upload(0,[independent],undefined,[],true,true);await c.worker.trySync();
  expect(f.version()).toBe(20);const [retained]=await c.queue.getAll();expect(retained.conflict).toBeTrue();
  expect(retained.payload.notes[0].base_version).toBe(10);
 });
 it('keeps local edit lineage off the server wire',async()=>{
  const f=setup();await f.client().api.upload(0,[f.snapshot(20)]);
  expect(f.received[0].local_revision_id).toBeUndefined();expect(f.received[0].local_revision_parents).toBeUndefined();
 });
 it('uses the confirmed payload for a direct upload too',async()=>{
  const f=setup();await f.client().api.upload(0,[f.snapshot(20)]);
  await f.client().api.upload(0,[f.snapshot(30)]);
  expect(f.version()).toBe(30);expect(f.received.map(n=>n.base_version)).toEqual([10,20]);
 });
 it('advances a superseding queued edit without changing its ciphertext or dropping it',async()=>{
  const f=setup(),c=f.client();
  await c.api.upload(0,[f.snapshot(20)],undefined,[],true,true);const first=(await c.queue.getAll())[0];
  await c.api.upload(0,[f.snapshot(30)],undefined,[],true,true);const later=(await c.queue.getAll())[0];
  await (c.queue as any).acknowledgeUpload(first.opId,first.payload.notes,c.queue.generation,first.localLineage);
  const [updated]=await c.queue.getAll();expect(updated.opId).not.toBe(later.opId);expect(updated.payload.op_id).toBe(updated.opId);
  expect(updated.payload.notes[0]).toEqual({...later.payload.notes[0],base_version:20});
 });
 for(const variant of ['conflict','unknown base','older snapshot'])it('preserves '+variant+' instead of silently rebasing it',async()=>{
  const f=setup(),c=f.client();await c.api.upload(0,[f.snapshot(20)],undefined,[],true,true);const first=(await c.queue.getAll())[0];
  const other:any={opId:'retained',type:'upload',payload:{op_id:'retained',notes:[f.snapshot(variant==='older snapshot'?15:30,variant==='unknown base'?11:10)]},localLineage:{'confirmed-note':{revisionId:'local-30',parents:['local-20']}},conflict:variant==='conflict',nextAt:0};
  await c.queue.enqueue(other);await (c.queue as any).acknowledgeUpload(first.opId,first.payload.notes,c.queue.generation,first.localLineage);
  expect((await c.queue.getAll()).find(n=>n.opId==='retained')).toEqual(other);
 });
 it('repairs queued descendants after interruption between receipt persistence and queue persistence',async()=>{
  const f=setup(),c=f.client();await c.api.upload(0,[f.snapshot(20)],undefined,[],true,true);const first=(await c.queue.getAll())[0];
  await c.api.upload(0,[f.snapshot(30)],undefined,[],true,true);
  const set=f.storage.set;let fail=true;spyOn(f.storage,'set').and.callFake(async(k,v)=>{if(k==='notes.sync.outbox.v1'&&fail){fail=false;throw Error('synthetic disk failure');}await set(k,v);});
  await expectAsync((c.queue as any).acknowledgeUpload(first.opId,first.payload.notes,c.queue.generation,first.localLineage)).toBeRejected();
  const restored=f.client();const due=await restored.queue.peekBatch();
  expect(due.length).toBe(1);expect(due[0].payload.notes[0].last_modified).toBe(30);expect(due[0].payload.notes[0].base_version).toBe(20);
 });
 it('keeps the accepted ciphertext queued if confirmation persistence fails',async()=>{
  const f=setup(),c=f.client();await c.api.upload(0,[f.snapshot(20)],undefined,[],true,true);const first=(await c.queue.getAll())[0];
  const set=f.storage.set;spyOn(f.storage,'set').and.callFake(async(k,v)=>{if(k==='notes.sync.confirmed-versions.v1')throw Error('synthetic disk failure');await set(k,v);});
  await expectAsync((c.queue as any).acknowledgeUpload(first.opId,first.payload.notes,c.queue.generation,first.localLineage)).toBeRejected();expect(await c.queue.getAll()).toEqual([first]);
 });
 it('clears confirmation ancestry on logout and rejects an acknowledgement from the previous session',async()=>{
  const f=setup(),c=f.client();await c.api.upload(0,[f.snapshot(20)]);const generation=c.queue.generation;
  await c.queue.clear();await expectAsync((c.queue as any).acknowledgeUpload('old',[f.snapshot(30)],generation)).toBeRejected();
  await c.api.upload(0,[f.snapshot(30)],undefined,[],true,true);
  expect((await c.queue.getAll())[0].payload.notes[0].base_version).toBe(10);
 });
});
