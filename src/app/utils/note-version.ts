/** Keep local revisions increasing even when the device clock moves backwards. */
export function nextNoteVersion(notes: ReadonlyArray<{ last_modified?: number }> = [], now = Date.now()): number {
  return notes.reduce((version, note) => {
    const previous = Number(note?.last_modified);
    return Number.isSafeInteger(previous) && previous >= 0 ? Math.max(version, previous + 1) : version;
  }, now);
}

/** Local-only edit ancestry; never sent to the server or used as an access token. */
export function nextLocalRevision(note?: {local_revision_id?:string;local_revision_parents?:string[]}|null) {
  return {local_revision_id:crypto.randomUUID(),local_revision_parents:[...new Set([
    note?.local_revision_id,...(Array.isArray(note?.local_revision_parents) ? note.local_revision_parents : [])
  ].filter((id):id is string=>typeof id==='string' && id.length>0))].slice(0,128)};
}
