'use strict';
// Black-box tests of an installed release. Node built-ins only; never import app code.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const {syncOperation,safeSyncFailure,snapshotExpression}=require('./packaged-sync-diagnostics.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(action, label, timeout = 45000) {
  const end = Date.now() + timeout;
  do { const result = await action(); if (result) return result; await delay(200); } while (Date.now() < end);
  throw Error(`Timed out: ${label}`);
}
function loopbackWebSocket(value) {
  const url = new URL(value);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !/^\/devtools\/page\/[\w-]+$/.test(url.pathname)) {
    throw Error('Debug target is not a loopback page');
  }
  return url.href;
}
async function freePort() {
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
class CDP {
  constructor(socket) {
    this.socket = socket; this.next = 0; this.pending = new Map(); this.exceptions = 0;
    this.runtimeDiagnostics = [];
    this.authResponses = []; this.authRequests = new Map();
    this.syncRequests = new Map(); this.syncResponses = []; this.syncFailures = [];
    socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      if(msg.method==='Network.requestWillBeSent') {
        const operation=syncOperation(msg.params.request?.url);
        if(operation)this.syncRequests.set(msg.params.requestId,operation);
      }
      if(msg.method==='Network.responseReceived') {
        const operation=syncOperation(msg.params.response?.url);
        if(operation)this.syncResponses.push({operation,status:msg.params.response.status});
      }
      if(msg.method==='Network.loadingFailed' && this.syncRequests.has(msg.params.requestId)) {
        this.syncResponses.push({operation:this.syncRequests.get(msg.params.requestId),error:/^net::ERR_[A-Z_]+$/.test(msg.params.errorText)?msg.params.errorText:'failed'});
      }
      if(msg.method==='Network.loadingFinished' || msg.method==='Network.loadingFailed')this.syncRequests.delete(msg.params.requestId);
      if(msg.method==='Runtime.consoleAPICalled') {
        const failure=safeSyncFailure(msg.params.args);
        if(failure)this.syncFailures.push(failure);
      }
      if (msg.method === 'Runtime.exceptionThrown') this.exceptions++;
      if (msg.method === 'Runtime.exceptionThrown' || (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error')) {
        const detail = msg.params.exceptionDetails;
        const args = detail ? [detail.exception] : msg.params.args;
        // Keep categories and static source coordinates only. Never retain error messages or values.
        const categories = (args || []).filter(Boolean).map(a => {
          const description = a.description || a.value || '';
          const member = String(description).match(/Cannot read properties of (?:undefined|null) \(reading '([A-Za-z_$][A-Za-z0-9_$]*)'\)/);
          return { type: a.className || a.type, missingMember: member?.[1] };
        });
        const frames = (detail?.stackTrace || msg.params.stackTrace)?.callFrames || [];
        this.runtimeDiagnostics.push({ categories, frames: frames.slice(0, 5).map(f => ({
          source: /(?:^|\/)[a-zA-Z0-9_.-]+\.js$/.test(f.url) ? f.url.split('/').pop() : 'other', line: f.lineNumber, column: f.columnNumber,
        })) });
      }
      if (msg.method === 'Network.loadingFailed' && msg.params.type === 'Script') {
        this.runtimeDiagnostics.push({ scriptLoadFailed: /^net::ERR_[A-Z_]+$/.test(msg.params.errorText) ? msg.params.errorText : 'failed' });
      }
      if (msg.method === 'Network.responseReceived') {
        const response = msg.params.response;
        const url = new URL(response.url);
        if (url.hostname === 'stellarprivatenotesuiappapiprod.stellarsecurity.com' && /^\/api\/v1\/logincontroller\/(create|auth)$/.test(url.pathname)) {
          const safe = { operation: url.pathname.endsWith('/create') ? 'create' : 'login', httpStatus: response.status };
          this.authResponses.push(safe); this.authRequests.set(msg.params.requestId, safe);
        }
      }
      if (msg.method === 'Network.loadingFinished' && this.authRequests.has(msg.params.requestId)) {
        const safe = this.authRequests.get(msg.params.requestId);
        this.authRequests.delete(msg.params.requestId);
        this.send('Network.getResponseBody', { requestId: msg.params.requestId }).then(result => {
          // Parse only this run's QA auth response; never retain tokens, keys or server messages.
          const body = JSON.parse(result.base64Encoded ? Buffer.from(result.body, 'base64').toString() : result.body);
          safe.applicationCode = Number(body.response_code) || null;
          safe.tokenReturned = typeof body.token === 'string' && body.token.length > 0;
        }).catch(() => { safe.bodyUnavailable = true; });
      }
      const item = this.pending.get(msg.id);
      if (!item) return;
      this.pending.delete(msg.id); clearTimeout(item.timer);
      if (msg.error) item.reject(Error(`CDP ${item.method} failed`)); else item.resolve(msg.result);
    });
    socket.addEventListener('close', () => {
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(Error('Debug session closed')); }
      this.pending.clear();
    });
  }
  static async connect(url) {
    const socket = new WebSocket(loopbackWebSocket(url));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(Error('Debug connection timeout')); }, 10000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('Debug connection failed')); }, { once: true });
    });
    const cdp = new CDP(socket); await cdp.send('Runtime.enable'); await cdp.send('Network.enable'); return cdp;
  }
  send(method, params = {}) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error(`CDP ${method} timeout`)); }, 15000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async value(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    // Do not emit exception details: authentication failures can contain secrets.
    if (result.exceptionDetails) throw Error('Renderer test expression failed');
    return result.result.value;
  }
  async click(selector) {
    // CDP input alone does not activate an Electron window. Switch to the target
    // as a user would, so Ionic's animation-frame work can hydrate new controls.
    await this.send('Page.bringToFront');
    if (this.activateNative && !(await this.value(`document.visibilityState === 'visible' && document.hasFocus()`))) {
      await this.activateNative();
    }
    try {
      // Windows can activate the top-level window without reporting DOM focus
      // until the subsequent click. Require visible, progressing rendering instead.
      await until(() => this.value(`document.visibilityState === 'visible'`), 'visible test window');
      await this.value(`new Promise(resolve => requestAnimationFrame(() => resolve(true)))`);
    } catch (error) {
      console.log('QA window readiness:', JSON.stringify(await this.value(`({visibility:document.visibilityState,focused:document.hasFocus()})`)));
      throw error;
    }
    let previous;
    let point;
    try { point = await until(async () => {
      const point = await this.value(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e =>
        !e.closest('.ion-page-hidden,.ion-page-invisible') && e.getBoundingClientRect().width && e.getBoundingClientRect().height);
      if (!el) return null;
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null;
      const x=r.x+r.width/2,y=r.y+r.height/2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
      const hit = document.elementFromPoint(x,y);
      if (!hit || !(el.contains(hit) || hit.contains(el))) return null;
      return {x,y};
    })()`);
      const stable = point && previous && point.x === previous.x && point.y === previous.y;
      previous = point; return stable ? point : false;
    }, `visible stationary control ${selector}`);
    } catch (error) {
      const layout = await this.value(`(() => ({ visibility:document.visibilityState, focused:document.hasFocus(), viewport:[innerWidth,innerHeight], candidates:[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => {
        const r=el.getBoundingClientRect(),h=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        return {rect:[r.x,r.y,r.width,r.height],hidden:!!el.closest('.ion-page-hidden,.ion-page-invisible'),display:getComputedStyle(el).display,defined:!!customElements.get(el.localName),hydrated:el.classList.contains('hydrated'),shadow:!!el.shadowRoot,hit:h?.tagName,hitClass:typeof h?.className==='string'?h.className:null};
      }), checkboxCount:document.querySelectorAll('ion-checkbox').length }))()`);
      console.log('QA control layout:', JSON.stringify({selector,...layout}));
      console.log('QA runtime diagnostics:', JSON.stringify(this.runtimeDiagnostics.slice(-20)));
      throw error;
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  }
  async text(selector, text) { await this.click(selector); await this.send('Input.insertText', { text }); }
  async key(key, code, virtualKey, modifiers = 0) {
    const params = { key, code, windowsVirtualKeyCode: virtualKey, modifiers };
    const text = !modifiers && (key === 'Enter' ? '\r' : key.length === 1 ? key : undefined);
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(text ? { text } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
  }
  async screenshot(file) {
    // Never capture credentials, login forms or unexpected user data.
    assert.equal(await this.value(`!!document.querySelector('.desktop-layout') && ![...document.querySelectorAll('input[type=password]')].some(e => !e.closest('.ion-page-hidden') && e.getBoundingClientRect().width && e.getBoundingClientRect().height)`), true);
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
  }
}

async function stopChild(child, timeout = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await Promise.race([exited, delay(timeout)]);
  if (child.exitCode === null && child.signalCode === null) throw Error('QA child did not exit before cleanup');
}

async function launch(executable, profile) {
  const port = await freePort();
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
    // The hosted Windows desktop reports foreground QA windows as occluded.
    // Keep rendering available for UI tests, as Chromium automation does. This
    // changes only CI launch behavior; sandbox, web security and timers remain enabled.
    ...(process.platform === 'win32' ? ['--disable-backgrounding-occluded-windows'] : []),
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0' } });
  // Consume output but never publish raw application logs (they may contain tokens).
  const startupStages=new Set();
  child.stdout.on('data',bytes=>{
    const text=bytes.toString();
    for(const label of ['App ready','Loading renderer entry','Renderer entry loaded','Renderer entry missing','Failed to load renderer entry']) {
      if(text.includes(label))startupStages.add(label);
    }
  });
  let startupFailure = '', debuggerListening=false;
  let debuggerResponses=0, debuggerTargetKinds=[];
  child.stderr.on('data', bytes => {
    const text = bytes.toString();
    if(text.includes('DevTools listening on'))debuggerListening=true;
    for (const label of ['No usable sandbox', 'Missing X server', 'error while loading shared libraries', 'Running as root']) {
      if (text.includes(label)) startupFailure = label;
    }
  });
  let spawnFailed = false; child.on('error', () => { spawnFailed = true; });
  let cdp;
  try {
    const target = await until(async () => {
      if (spawnFailed || child.exitCode !== null) throw Error(`Packaged application failed to start${startupFailure ? ': ' + startupFailure : ''}`);
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
        const targets = await response.json();
        debuggerResponses++;
        debuggerTargetKinds=targets.map(t=>({type:t.type,protocol:new URL(t.url || 'about:blank').protocol}));
        return targets.find(t => t.type === 'page' && t.url.startsWith('file:') && /\/index\.html(?:[?#]|$)/.test(t.url)) ||
          targets.find(t=>t.type==='page' && ['about:blank','chrome-error://chromewebdata/'].includes(t.url));
      } catch { return false; }
    }, 'packaged renderer debugging target', 60000);
    cdp = await CDP.connect(target.webSocketDebuggerUrl);
    if (process.platform === 'win32') {
      cdp.activateNative = async () => {
        const activation = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
          path.join(__dirname, 'activate-qa-window.ps1'), '-TargetProcessId', String(child.pid), '-ExpectedExecutable', executable,
        ], { stdio: 'ignore', windowsHide: true });
        const [code] = await once(activation, 'exit');
        if (code !== 0) throw Error('Native Windows QA activation failed');
      };
    }
    await until(() => cdp.value(`!!document.querySelector('.notes-header button:has(ion-icon[name="create-outline"])')`), 'application home');
    assert.equal(await cdp.value(`typeof require === 'undefined' && typeof process === 'undefined'`), true, 'Node must be isolated from renderer');
    let stopped = false;
    return { cdp, child, async stop() {
      if (stopped) return; stopped = true;
      try { await cdp.send('Page.close'); } catch { /* Window closure disconnects CDP. */ }
      cdp.socket.close();
      if (child.exitCode === null && child.signalCode === null) await Promise.race([once(child, 'exit'), delay(5000)]);
      await stopChild(child);
    } };
  } catch (error) {
    console.log('QA startup stages:',JSON.stringify({stages:[...startupStages],debuggerListening,debuggerResponses,debuggerTargetKinds,exitCode:child.exitCode,startupFailure}));
    if (cdp) {
      console.log('QA startup diagnostics:', JSON.stringify(cdp.runtimeDiagnostics.slice(-20)));
      try { console.log('QA startup structure:', JSON.stringify(await cdp.value(`({
        readyState:document.readyState, visibility:document.visibilityState,
        appRoots:document.querySelectorAll('app-root').length,
        homePages:document.querySelectorAll('app-home').length,
        desktopLayouts:document.querySelectorAll('.desktop-layout').length,
        createButtons:document.querySelectorAll('.notes-header button:has(ion-icon[name="create-outline"])').length,
        bodyChildren:document.body?.childElementCount
      })`))); } catch { /* Keep the original startup error. */ }
    }
    cdp?.socket.close();
    try { await stopChild(child); } catch { console.error('QA child termination failed'); }
    throw error;
  }
}

const renderedNotes = `[...document.querySelectorAll('.home-note-list .note-row')].map(row=>({id:row.id,text:row.textContent}))`;
const editorHtml = `document.querySelector('.ql-editor')?.innerHTML || ''`;
const editorText = `document.querySelector('.ql-editor')?.textContent || ''`;

async function note(cdp, marker) {
  return cdp.value(`(() => {
    const row=[...document.querySelectorAll('.home-note-list .note-row')].find(row=>row.textContent.includes(${JSON.stringify(marker)}));
    if(!row)return null;
    let group=row.previousElementSibling;
    while(group && !group.classList.contains('note-group'))group=group.previousElementSibling;
    return {id:row.id,favorite:!!row.querySelector('.favorite'),pinned:group?.textContent.trim()==='Pinned'};
  })()`);
}
async function openNote(cdp, id) {
  await cdp.click(`.home-note-list .note-row[id="${id}"]`);
  await until(() => cdp.value(`!!document.querySelector('.ql-editor[contenteditable=true]')`), 'note editor');
}
async function newNote(cdp, marker) {
  await cdp.click('.notes-header button:has(ion-icon[name="create-outline"])');
  await cdp.text('.ql-editor[contenteditable=true]', marker);
  return until(() => note(cdp, marker), 'new note appears in the real note list');
}
async function credentialsForm(cdp, route, credentials, submit) {
  await cdp.value(`location.hash = ${JSON.stringify(route)}`);
  await cdp.text('ion-input[formcontrolname=email] input', credentials.username);
  await cdp.text('ion-input[formcontrolname=password] input', credentials.password);
  await until(() => cdp.value(`!![...document.querySelectorAll('form.ng-valid')].find(e => !e.closest('.ion-page-hidden,.ion-page-invisible'))`), 'valid QA form');
  await cdp.click(submit);
  try {
    await until(() => cdp.value(`!location.hash.includes('/profile/') && !!document.querySelector('.notes-header button:has(ion-icon[name="create-outline"])')`), 'QA authentication', 60000);
  } catch {
    const state = await cdp.value(`({valid:!!document.querySelector('form.ng-valid'),busy:!!document.querySelector('.create-button ion-spinner,.login-button ion-spinner')})`);
    console.log('QA auth diagnostics:', JSON.stringify({ operation: route.endsWith('create-account') ? 'create' : 'login', ...state, responses: cdp.authResponses }));
    throw Error('QA authentication did not complete; see credential-free status diagnostics');
  }
}
async function append(cdp, text) {
  await cdp.click('.ql-editor'); await cdp.key('End', 'End', 35, 2);
  await cdp.send('Input.insertText', { text });
  await cdp.click('.notes-heading-copy'); // Let the normal editor blur/save path run.
}

async function run(executable, output, sync) {
  if (!['win32', 'linux'].includes(process.platform)) throw Error('Run on the target Windows/Linux CI machine');
  if (process.env.TF_BUILD !== 'True' || !process.env.AGENT_TEMPDIRECTORY) throw Error('Requires an isolated Azure build agent');
  if (!fs.statSync(executable).isFile()) throw Error('Packaged executable missing');
  fs.mkdirSync(output, { recursive: true });
  const root = fs.mkdtempSync(path.join(process.env.AGENT_TEMPDIRECTORY, 'stellar-qa-'));
  const profileA = path.join(root, 'profile-a'); const profileB = path.join(root, 'profile-b');
  const marker = `QA-PACKAGED-${crypto.randomUUID()}`;
  const report = { platform: process.platform, tests: [], syncRequested: sync, success: false };
  let a, b;
  async function check(name, action) {
    const started = Date.now(); await action();
    report.tests.push({ name, passed: true, milliseconds: Date.now() - started });
    console.log(`PASS ${name}`);
  }
  try {
    a = await launch(executable, profileA);
    await check('packaged startup and empty isolated profile', async () => {
      assert.deepEqual(await a.cdp.value(renderedNotes), []);
      await a.cdp.screenshot(path.join(output, '01-startup.png'));
    });
    let first, expectedHtml;
    await check('editor typing, literal dash-space and bold before persistence restart', async () => {
      first = await newNote(a.cdp, marker);
      await a.cdp.key('Home', 'Home', 36, 2);
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.key('End', 'End', 35, 2);
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.send('Input.insertText', { text: '-' });
      await a.cdp.key(' ', 'Space', 32);
      await a.cdp.send('Input.insertText', { text: 'literal dash' });
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.click('.ql-bold');
      await a.cdp.send('Input.insertText', { text: 'BOLD QA' });
      await a.cdp.click('.ql-bold');
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.key('Enter', 'Enter', 13);
      await a.cdp.click('.notes-heading-copy');
      await until(async () => {
        const html=await a.cdp.value(editorHtml);
        return /<strong>BOLD QA<\/strong>/.test(html) && html.includes('- literal dash') && !/<li[ >]/.test(html);
      }, 'formatting persisted');
      expectedHtml=await a.cdp.value(editorHtml);
      assert.match(expectedHtml,/^(?:<p><br><\/p>){2}/,'Leading blank lines must be visible');
      assert.match(expectedHtml,/(?:<p><br><\/p>){2}$/,'Trailing blank lines must be visible');
      await a.cdp.screenshot(path.join(output, '02-editor.png'));
    });
    await check('graceful restart restores saved note and formatting', async () => {
      await a.stop(); a = await launch(executable, profileA);
      const saved = await until(() => note(a.cdp, marker), 'saved note list after restart');
      await openNote(a.cdp, saved.id);
      await until(() => a.cdp.value(`(${editorHtml}).includes('BOLD QA')`), 'restored note content');
      assert.equal(await a.cdp.value(editorHtml), expectedHtml,'Restart must preserve formatting and all blank lines');
      await until(() => a.cdp.value(`document.querySelector('.ql-editor')?.textContent.includes('BOLD QA')`), 'reopened editor');
      await a.cdp.screenshot(path.join(output, '03-restart.png'));
    });
    if (sync) {
      // Reserved domain avoids sending verification mail to an unrelated person.
      // A different disposable QA account is created for each platform run; no production account is accepted.
      const credentials = { username: `notes-qa-${crypto.randomUUID()}@example.invalid`, password: crypto.randomBytes(32).toString('base64url') };
      await check('create dedicated QA account and authenticate two isolated clients', async () => {
        await credentialsForm(a.cdp, '/profile/create-account', credentials, '.create-button');
        report.qaAccount = credentials.username;
        // A restart exercises normal secure storage/auth initialization after registration.
        await a.stop(); a = await launch(executable, profileA);
        b = await launch(executable, profileB);
        assert.deepEqual(await b.cdp.value(renderedNotes), []);
        await credentialsForm(b.cdp, '/profile/login', credentials, '.login-button');
      });
      await check('note sync A to B with identical rich text', async () => {
        const remote = await until(() => note(b.cdp, marker), 'real service sync A to B', 90000);
        first = remote;
        await openNote(b.cdp, remote.id);
        await openNote(a.cdp, (await note(a.cdp,marker)).id);
        await until(() => b.cdp.value(`(${editorHtml}).includes('BOLD QA')`), 'downloaded note content');
        assert.equal(await a.cdp.value(editorHtml),expectedHtml,'Upload must preserve all blank lines');
        assert.equal(await b.cdp.value(editorHtml), await a.cdp.value(editorHtml));
      });
      await check('edit B to A updates the already-open editor', async () => {
        await openNote(a.cdp, first.id); await a.cdp.click('.notes-heading-copy');
        await append(b.cdp, ' RETURN-FROM-B');
        await until(() => a.cdp.value(`document.querySelector('.ql-editor')?.textContent.includes('RETURN-FROM-B')`), 'live editor update', 90000);
        assert.equal(await a.cdp.value(editorHtml), await b.cdp.value(editorHtml));
        await a.cdp.screenshot(path.join(output, '04-live-sync.png'));
      });
      await check('favorite and pin sync to second client', async () => {
        await a.cdp.click('.editor-note-actions button:has(ion-icon[name="star-outline"])');
        await a.cdp.click('.editor-note-actions button:has(ion-icon[name="ellipsis-horizontal"])');
        await a.cdp.click('.desktop-note-actions-popover .sn-menu button:has(ion-icon[name="pin-outline"])');
        await until(async () => { const n = await note(b.cdp, marker); return n?.pinned && n?.favorite; }, 'metadata sync', 90000);
      });
      await check('offline edit survives restart and automatically synchronizes', async () => {
        assert.match(report.qaAccount,/^notes-qa-[a-f0-9-]+@example\.invalid$/);
        const replayDiagnostics=report.offlineDiagnostics={rounds:[]};
        report.offlineReplayRounds=0;
        for(let round=1;round<=3;round++) {
          const offlineMarker='OFFLINE-RETURN-'+round;
          const expression=snapshotExpression.replace("'OFFLINE-RETURN'",JSON.stringify(offlineMarker));
          const snapshot=async cdp=>({state:await cdp.value(expression).catch(()=>({unavailable:true})),responses:cdp.syncResponses.slice(-40),failures:cdp.syncFailures.slice(-20)});
          const diagnostic={round,beforeOffline:await snapshot(b.cdp)};
          replayDiagnostics.rounds.push(diagnostic);
          await b.cdp.send('Network.enable');
          await b.cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
          await append(b.cdp, ' '+offlineMarker);
          await until(() => b.cdp.value(`(${editorText}).includes(${JSON.stringify(offlineMarker)})`), 'offline editor update round '+round);
          await delay(2000);
          assert.ok(!(await a.cdp.value(editorText)).includes(offlineMarker), 'Offline client unexpectedly uploaded');
          diagnostic.beforeRestart=await snapshot(b.cdp);
          await b.stop(); b = await launch(executable, profileB);
          const restored=await until(()=>note(b.cdp,marker),'saved offline note after restart');
          await openNote(b.cdp,restored.id);
          assert.ok((await b.cdp.value(editorText)).includes(offlineMarker));
          diagnostic.afterRestart=await snapshot(b.cdp);
          try {
            await until(() => a.cdp.value(`(${editorText}).includes(${JSON.stringify(offlineMarker)})`), 'outbox replay after restart round '+round, 90000);
          } catch(error) {
            diagnostic.afterTimeout={a:await snapshot(a.cdp),b:await snapshot(b.cdp)};
            try {
              await a.cdp.send('Page.bringToFront');
              if(a.cdp.activateNative)await a.cdp.activateNative();
              await delay(2000);
              diagnostic.afterFocus={a:await snapshot(a.cdp),b:await snapshot(b.cdp)};
            } catch {diagnostic.focusProbeUnavailable=true;}
            throw error;
          }
          const recoveredHtml=await a.cdp.value(editorHtml);
          assert.equal(recoveredHtml,await b.cdp.value(editorHtml),'Offline replay must preserve identical rich text');
          assert.match(recoveredHtml,/^(?:<p><br><\/p>){2}/,'Offline replay must preserve leading empty paragraphs');
          assert.ok(recoveredHtml.includes('<strong>BOLD QA</strong>'));
          assert.ok(recoveredHtml.includes('RETURN-FROM-B'));
          for(let previous=1;previous<=round;previous++)assert.equal(recoveredHtml.split('OFFLINE-RETURN-'+previous).length,2,'Each offline edit must occur exactly once');
          diagnostic.afterReplay={a:await snapshot(a.cdp),b:await snapshot(b.cdp)};
          report.offlineReplayRounds=round;
          console.log('PASS offline reconnect round '+round+'/3');
          await a.cdp.screenshot(path.join(output, '05-offline-recovery-'+round+'.png'));
        }
      });
      await check('delete only this run’s QA note and sync deletion', async () => {
        // Client A already displays this note; do not navigate it again before selection.
        await a.cdp.click('.editor-note-actions button:has(ion-icon[name="ellipsis-horizontal"])');
        await a.cdp.click('.desktop-note-actions-popover .sn-menu button.danger');
        await a.cdp.click('.confirmation-modal button.destructive');
        await until(async () => !(await note(a.cdp, marker)) && !(await note(b.cdp, marker)), 'deletion sync', 90000);
        await a.cdp.screenshot(path.join(output, '06-deletion.png'));
      });
      await check('deleted note stays deleted after both clients restart', async () => {
        await a.stop(); await b.stop();
        a = await launch(executable, profileA); b = await launch(executable, profileB);
        await delay(10000); // Allow the normal startup sync/poll to complete.
        assert.equal(await note(a.cdp, marker), null, 'Deleted note returned on A');
        assert.equal(await note(b.cdp, marker), null, 'Deleted note returned on B');
        await b.cdp.screenshot(path.join(output, '07-deletion-restart.png'));
      });
    }
    assert.equal(a.cdp.exceptions, 0, 'Uncaught renderer exception');
    if (b) assert.equal(b.cdp.exceptions, 0, 'Uncaught second renderer exception');
    report.success = true;
  } catch (error) {
    // Only first-party error labels are retained; never dump page, network or credential objects.
    report.failure = String(error.message).slice(0, 240);
    try { await a?.cdp.screenshot(path.join(output, 'failure-qa.png')); } catch { /* Never capture a login form. */ }
    throw error;
  } finally {
    await Promise.allSettled([a?.stop(), b?.stop()]);
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
    console.log('QA result:', JSON.stringify(report));
    // Only this run's mkdtemp profiles are removed. Chromium/Windows may hold
    // database files briefly after process exit; retain the original test error.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries:20, retryDelay:100 }); }
    catch { console.error('QA profile cleanup failed; isolated agent disposal is required'); process.exitCode = 1; }

  }
}
if (require.main === module) {
  const [executable, output, option] = process.argv.slice(2);
  if (!executable || !output || (option && option !== '--create-qa-account')) {
    console.error('Usage: node tools/packaged-app-test.cjs EXECUTABLE REPORT_DIRECTORY [--create-qa-account]');
    process.exitCode = 1;
  } else run(path.resolve(executable), path.resolve(output), option === '--create-qa-account').catch(error => {
    console.error(`Packaged app test failed: ${String(error.message).slice(0, 240)}`); process.exitCode = 1;
  });
}
module.exports = { loopbackWebSocket, until, stopChild };
