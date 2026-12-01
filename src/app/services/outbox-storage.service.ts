// src/app/services/outbox-storage.service.ts
import { Injectable } from '@angular/core';
import { Storage as IonicStorage } from '@ionic/storage-angular';
import { OutboxOp } from '../models/Sync';

const OUTBOX_KEY = 'notes.sync.outbox.v1';
const CONFIRMED_KEY = 'notes.sync.confirmed-versions.v1';
type Confirmation = {id:string;version:number;parents:number[];revisionId:string};

@Injectable({ providedIn: 'root' })
export class OutboxStorage {
  private ready: Promise<void>;
  private serial: Promise<unknown> = Promise.resolve();
  private sessionGeneration = 0;
  get generation(): number { return this.sessionGeneration; }
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const result = this.serial.then(() => this.ready).then(action);
    this.serial = result.catch(() => undefined);
    return result;
  }

  constructor(private storage: IonicStorage) {
    this.ready = this.init();
  }

  private async init() {
    await this.storage.create();
    const existing = await this.storage.get(OUTBOX_KEY);
    if (!Array.isArray(existing)) {
      await this.storage.set(OUTBOX_KEY, []);
    }
  }

  private async read(): Promise<OutboxOp[]> {
    await this.ready;
    return (await this.storage.get(OUTBOX_KEY)) ?? [];
  }

  private async write(items: OutboxOp[]) {
    await this.ready;
    await this.storage.set(OUTBOX_KEY, items);
  }

  private async confirmations(): Promise<Map<string, Confirmation>> {
    const saved = await this.storage.get(CONFIRMED_KEY);
    return new Map((Array.isArray(saved) ? saved : []).filter((x:any) =>
      typeof x?.id === 'string' && typeof x.revisionId === 'string' && x.revisionId.length>0 && Number.isSafeInteger(x.version) && x.version > 0 &&
      Array.isArray(x.parents) && x.parents.length <= 128 && x.parents.every((n:any) => Number.isSafeInteger(n) && n >= 0 && n < x.version)
    ).map((x:Confirmation) => [x.id,x]));
  }

  private applyConfirmations(op: OutboxOp, confirmed: Map<string, Confirmation>): OutboxOp {
    if (op.type !== 'upload' || op.conflict) return op;
    let changed = false;
    const notes = op.payload.notes.map(note => {
      const receipt = confirmed.get(note.id);
      // Only carry forward our own confirmed ancestry, never an arbitrary remote
      // version, an older snapshot, or a conflict awaiting the user's decision.
      const localParents = op.localLineage?.[note.id]?.parents;
      if (!receipt || !Array.isArray(localParents) || !localParents.includes(receipt.revisionId) || Number(note.last_modified) <= receipt.version ||
          !receipt.parents.includes(Number(note.base_version ?? 0))) return note;
      changed = true;
      return {...note,base_version:receipt.version};
    });
    if (!changed) return op;
    const opId = crypto.randomUUID(); // A changed wire body needs a new idempotency ID.
    return {...op,opId,payload:{...op.payload,op_id:opId,notes}};
  }

  /** Persist server-confirmed ancestry before dropping the accepted ciphertext. */
  async acknowledgeUpload(opId:string, notes:ReadonlyArray<any>, generation=this.generation, lineage:OutboxOp['localLineage']={}):Promise<void> {
    await this.exclusive(async () => {
      if (generation !== this.generation) throw Error('Note session changed');
      const confirmed = await this.confirmations();
      for (const note of notes) {
        const version = Number(note.last_modified), base = Number(note.base_version ?? 0);
        const revisionId = lineage?.[note.id]?.revisionId;
        if (typeof note.id !== 'string' || typeof revisionId !== 'string' || !revisionId.length || !Number.isSafeInteger(version) || version <= 0 ||
            !Number.isSafeInteger(base) || base < 0 || base >= version) continue;
        const previous = confirmed.get(note.id);
        if (previous && previous.version >= version) continue;
        const parents = [...new Set([base,...(previous?.version === base ? previous.parents : [])])].slice(0,128);
        confirmed.set(note.id,{id:note.id,version,parents,revisionId});
      }
      if (generation !== this.generation) throw Error('Note session changed');
      await this.storage.set(CONFIRMED_KEY,Array.from(confirmed.values()));
      if (generation !== this.generation) throw Error('Note session changed');
      const items = (await this.read()).filter(item => item.opId !== opId);
      await this.write(items.map(item => this.applyConfirmations(item,confirmed)));
    });
  }

  /** Add a new operation to the queue (FIFO). */
  async enqueue(op: OutboxOp, coalesce = false, immediate = false, generation = this.generation) {
    return this.exclusive(async () => {
      let items = await this.read();
      if (generation !== this.generation) throw new Error('Note session changed');
      op = this.applyConfirmations(op,await this.confirmations());
      // Only compact complete single-note snapshots, never folder/batch/delete operations.
      const single = (item: OutboxOp) => item.type === 'upload' && item.payload.notes?.length === 1
        && !(item.payload as any).folders?.length && !item.payload.deleted_ids?.length;
      if (coalesce && single(op)) {
        const note = op.payload.notes[0];
        const barrier = items.reduce((last, item, i) => !single(item) ? i : last, -1);
        const previous = items.filter((item, i) => i > barrier && single(item) && item.payload.notes[0].id === note.id);
        // Encryption can complete out of order. Never replace a newer durable version.
        if (previous.some(item => Number(item.payload.notes[0].last_modified) >= Number(note.last_modified))) return;
        const now = Date.now();
        op = { ...op, createdAt: Math.min(now, ...previous.map(item => item.createdAt ?? now)),
          attempt: Math.max(op.attempt ?? 0, ...previous.map(item => item.attempt ?? 0)) };
        op.nextAt = immediate ? now : Math.min(now + 500, op.createdAt! + 5000);
        const superseded = new Set(previous.map(item => item.opId));
        items = items.filter(item => !superseded.has(item.opId));
      }
      const index = items.findIndex(item => item.opId === op.opId);
      if (index < 0) items.push(op); else items[index] = op;
      await this.write(items);
      return op;
    });
  }

  /**
   * Read up to `limit` ops that are due (nextAt <= now), without removing them.
   * Use `drop()` to remove after successful processing.
   */
  async peekBatch(limit = 50, now = Date.now()): Promise<OutboxOp[]> {
    return this.exclusive(async () => {
      const items = await this.read();
      if (!items.length) return [];
      const confirmed = await this.confirmations();
      const current = items.map(item => this.applyConfirmations(item,confirmed));
      if (current.some((item,index) => item !== items[index])) await this.write(current);
      return current.filter(x => !x.conflict && (x.nextAt ?? 0) <= now).slice(0, limit);
    });
  }

  /** Remove a set of operations by id (after successful processing). */
  async drop(opIds: string[]) {
    return this.exclusive(async () => {
      const items = await this.read();
      await this.write(items.filter(i => !opIds.includes(i.opId)));
    });
  }

  /** Replace the entire queue (useful after updating attempts/nextAt). */
  async replace(updated: OutboxOp[]) {
    await this.exclusive(() => this.write(updated));
  }

  update(opId: string, change: (op: OutboxOp) => OutboxOp): Promise<void> {
    return this.exclusive(async () => this.write((await this.read()).map(item => item.opId === opId ? change(item) : item)));
  }

  /** Introspect the whole queue (debug/metrics). */
  async getAll(): Promise<OutboxOp[]> {
    return this.exclusive(() => this.read());
  }

  /** Remove only versions explicitly covered by the user's conflict choice. */
  async discardChosenVersions(versions: Record<string, number>): Promise<void> {
    return this.exclusive(async () => {
      const result: OutboxOp[] = [];
      for (const item of await this.read()) {
        if (item.type !== 'upload') { result.push(item); continue; }
        const notes = item.payload.notes.filter(n => !(n.id in versions) || Number(n.last_modified) > versions[n.id]);
        if (notes.length === item.payload.notes.length) { result.push(item); continue; }
        if (!notes.length && !(item.payload as any).folders?.length && !item.payload.deleted_ids?.length) continue;
        // A changed body needs a fresh idempotency identity.
        const opId = globalThis.crypto.randomUUID();
        result.push({ ...item, opId, payload: { ...item.payload, op_id: opId, notes } });
      }
      await this.write(result);
    });
  }

  /** Optional: clear everything (use with care). */
  async clear(): Promise<void> {
    this.sessionGeneration++;
    await this.exclusive(async () => {await this.storage.set(CONFIRMED_KEY,[]);await this.write([]);});
  }
}
