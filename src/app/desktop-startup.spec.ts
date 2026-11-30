import { HomePage } from './home/home.page';
import { NotesService } from './services/notes.service';
import { CryptoService } from './services/crypto.service';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const saved = [
  { id: 'local-note', title: 'Saved locally', text: '<p><br></p><p>First</p><p><br></p><p><br></p><p>Last</p><p><br></p>', last_modified: 100, folder_id: 'folder', folder: 'Work' },
  { id: 'locked-note', title: 'Protected note', text: 'unchanged-inner-ciphertext', protected: true, last_modified: 99 },
];

describe('Local-first desktop startup', () => {
  const pages: any[] = [];
  let storage: Array<[string, string]>;
  beforeEach(() => {
    storage = Object.entries(localStorage);
    localStorage.clear();
  });
  afterEach(() => {
    for (const page of pages.splice(0)) {
      window.removeEventListener('stellar:notes-changed', page.realtimeHint);
      page.unregisterNetworkListeners();
    }
    localStorage.clear();
    for (const [key, value] of storage) localStorage.setItem(key, value);
  });
  async function fixture(locked = false) {
    const authReady = deferred<void>(), synced = deferred<void>();
    const crypt = new CryptoService();
    // Fixed legacy snapshots verify compatibility with already saved encrypted data.
    const raw = locked ? 'U2FsdGVkX198sQepQ3UCJQN72hGilqzCsqKwoHrB3xolda8Hmzi7xEZMaRd+Z/Yoti6KSz2b1zUmVF+7dwlJ4fOekvDYNJa4USIUJ4ChG1Q30ZR92YDQmmZGpOxdh0KPsstda4pdcdDBK2gW8XSfle0KhKzVPd0Skv693VjnlJY14b3rLOiNbuV46M7iHCh+z6H+e7uzEEtItiz3qhxg5gE3qqd/P7szwwd3NLJq+fBqwcxnrkiKKKJJJ4M6k2/AQTaUOavL9ZWm9HGOR/fY7rUB/yGyaJMHAnyJmNQu1AuJvYpBbk4aWzgMxIrcHnaeLceGMlYrc3NGCgIpyHkbowH590Y3MqCZB3SLZbNdDcPHYHF/M3Pr4rqBpui2prgxQkLDDBxI3KEjeLXD4Ub+QY+mLXVLTR0NNbbQnBZJvIU=' : JSON.stringify(saved);
    const write = jasmine.createSpy('write').and.resolveTo();
    const notes = new NotesService({ open: async () => ({ exists: true, notes: raw, trash: '[]', passwordProtected: locked }), write } as any);
    await notes.initializePersistence();
    notes.setFolders(locked ? 'U2FsdGVkX194SSZGN+TzAafIY4eRvRxBRhxUCo+MHGiRfNa8JTfUqDhqt3nYXDK1TWEKXLKm28l/qdyrZfpdmTO9nZmw2qvcIhxd7GoaGCk=' : JSON.stringify([{ id: 'folder', name: 'Work', last_modified: 100 }]));
    const auth = { isLoggedIn: false, hasActiveSession: false, initializeAuthState: jasmine.createSpy('renew').and.callFake(() => authReady.promise.then(() => { auth.isLoggedIn = true; auth.hasActiveSession = true; })) };
    const remote = { requestImmediateSync: jasmine.createSpy('download').and.callFake(async () => { synced.resolve(); return false; }) };
    const secure = { getItem: jasmine.createSpy('readSecure').and.callFake(async (key: string) => key === 'ssUser' ? JSON.stringify({ email: 'qa@example.invalid' }) : null) };
    const router = { url: '/home', navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
    const data = { getForceDownloadOnHome: () => true, setForceDownloadOnHome: jasmine.createSpy('forceDownload') };
    const args = [crypt, {}, notes, {}, {}, {}, {}, {}, { allTranslations: {} }, {}, {}, { detectChanges() {} }, router, {}, { snapshot: { queryParamMap: { get: () => null }, paramMap: { get: () => null } } }, {}, secure, data, auth, {}, remote, {}] as unknown as ConstructorParameters<typeof HomePage>;
    const page: any = new HomePage(...args);
    page.initializePressGesture = () => {};
    page.subscribeNoteUpdated = () => {};
    spyOn(page, 'hasInternetConnection').and.returnValue(true);
    pages.push(page);
    return { page, authReady, synced, auth, remote, notes, secure, router, write, raw };
  }
  it('shows the saved library and folders before an expired session finishes renewing', async () => {
    const f = await fixture();
    await f.page.ionViewWillEnter();
    expect(f.auth.initializeAuthState).toHaveBeenCalledTimes(1);
    expect(f.page.notes.map((note: any) => note.id)).toEqual(['local-note', 'locked-note']);
    expect(f.page.folders.map((folder: any) => folder.name)).toEqual(['Work']);
    expect(f.page.notes[0].text).toBe(saved[0].text);
    expect(f.page.notes[1].text).toBe(saved[1].text);
    expect(f.remote.requestImmediateSync).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    f.authReady.resolve(); await f.synced.promise;
    expect(f.remote.requestImmediateSync).toHaveBeenCalledTimes(1);
  });
  it('keeps offline notes available when renewal fails', async () => {
    const f = await fixture(); f.page.hasInternetConnection.and.returnValue(false);
    await f.page.ionViewWillEnter();
    f.authReady.reject(new Error('synthetic unavailable network'));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(f.page.notes.length).toBe(2);
    expect(f.page.should_display).toBeTrue();
    expect(f.remote.requestImmediateSync).not.toHaveBeenCalled();
    expect(f.notes.getNotes()).toBe(f.raw);
    expect(f.write).not.toHaveBeenCalled();
  });
  it('does not disclose app-locked notes or load their sync key during renewal', async () => {
    const f = await fixture(true), reads = spyOn(f.notes, 'getNotes').and.callThrough();
    await f.page.ionViewWillEnter();
    expect(f.page.should_display).toBeFalse();
    expect(f.page.notes).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
    f.authReady.resolve();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(f.page.should_display).toBeFalse();
    expect(f.remote.requestImmediateSync).not.toHaveBeenCalled();
    expect(f.secure.getItem).not.toHaveBeenCalledWith('ssEakB64');
  });
  it('shows correctly unlocked local notes while renewal is still pending', async () => {
    const f = await fixture(true);
    f.notes.setNotesAppPassword('local-test-password');
    await f.page.ionViewWillEnter();
    expect(f.page.notes[0].text).toBe(saved[0].text);
    expect(f.page.notes.length).toBe(2);
    expect(f.remote.requestImmediateSync).not.toHaveBeenCalled();
    f.authReady.resolve(); await f.synced.promise;
    expect(f.notes.getNotes()).toBe(f.raw);
  });
  it('restores the last open local note before renewal completes', async () => {
    const f = await fixture(); localStorage.setItem('recentOpenedNoteId', 'local-note');
    await f.page.ionViewWillEnter();
    expect(f.router.navigate).toHaveBeenCalledWith(['/note', 'local-note'], { replaceUrl: true });
    expect(f.auth.hasActiveSession).toBeFalse();
    f.authReady.resolve(); await f.synced.promise;
  });
  it('does not reapply a saved selection or search after background renewal', async () => {
    const f = await fixture();
    const restore = spyOn(f.page, 'restoreUiState').and.callThrough();
    await f.page.ionViewWillEnter();
    f.page.listOfCheckedCheckboxes = ['locked-note']; f.page.search_query = 'new search';
    f.authReady.resolve(); await f.synced.promise;
    expect(restore).toHaveBeenCalledTimes(1);
    expect(f.page.listOfCheckedCheckboxes).toEqual(['locked-note']);
    expect(f.page.search_query).toBe('new search');
  });
  it('finishes app-wide sync after navigation without applying stale account UI', async () => {
    const f = await fixture();
    await f.page.ionViewWillEnter();
    f.page.onNoteDragEnd = () => {}; f.page.endFolderDrag = () => {};
    f.page.persistUiState = () => {}; f.page.exitSearchMode = () => {};
    f.page.ionViewWillLeave();
    f.page.accountEmail = 'current-view@example.invalid';
    f.authReady.resolve(); await f.synced.promise;
    expect(f.remote.requestImmediateSync).toHaveBeenCalledWith('resume');
    expect(f.page.accountEmail).toBe('current-view@example.invalid');
    expect(f.secure.getItem).not.toHaveBeenCalled();
  });
});
