const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const root = path.resolve(__dirname, '..');
const { verifyArchive } = require('./check-mas-package.cjs');

function shellFixture(mas) {
  const requested = [], events = [], timers = [];
  const updater = { on: name => events.push(name) };
  const app = { whenReady: () => ({ then() {} }), on() {} };
  const dependencies = {
    electron: { app, protocol: { registerSchemesAsPrivileged() {} }, ipcMain: { handle() {}, on() {} } },
    'electron-updater': { autoUpdater: updater },
    './desktop-update-status.cjs': { createUpdateStatus: () => ({}) },
    './desktop-persistence.cjs': {},
    './desktop-localization.cjs': {},
    './desktop-session-credential.cjs': { installSessionCredentialIPC() {} },
    './desktop-realtime-protocol.cjs': {}
  };
  const context = {
    process: { mas, platform: 'darwin' }, __dirname: root, console,
    setTimeout: fn => timers.push(fn), clearTimeout() {},
    require(name) {
      requested.push(name);
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      if (['path', 'fs', 'os', 'https', 'crypto', 'child_process'].includes(name)) return require(name);
      if (['js-yaml', 'libsodium-wrappers-sumo'].includes(name)) return {};
      throw new Error(`Unexpected dependency: ${name}`);
    }
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, 'electron-start.js'), 'utf8') +
    '\nglobalThis.qa = { scheduleStartupUpdateCheck, installDownloadedUpdate, installing: () => installingUpdate };', context);
  return { context, requested, events, timers, updater };
}

test('App Store launch never loads the unsupported external updater', async () => {
  const f = shellFixture(true);
  assert.equal(f.requested.includes('electron-updater'), false);
  assert.equal(f.events.length, 0);
  f.context.qa.scheduleStartupUpdateCheck();
  assert.equal(f.timers.length, 0);
  await f.context.qa.installDownloadedUpdate({ version: '999.0.0' });
  assert.equal(f.context.qa.installing(), false);
});

test('direct-download Mac keeps existing updater and persistence behavior', () => {
  const f = shellFixture(false);
  assert.equal(f.requested.includes('electron-updater'), true);
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.ok(f.events.includes('update-downloaded'));
  f.context.qa.scheduleStartupUpdateCheck();
  assert.equal(f.timers.length, 1);
});

test('store packaging preserves desktop identity and isolates output', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')));
  const config = require(path.join(root, 'electron-builder.mas.cjs'));
  assert.equal(config.appId, pkg.build.appId);
  assert.equal(config.directories.output, 'dist-mas');
  assert.equal(config.mac.publish, null);
  assert.equal(pkg.build.mac.target.includes('dmg'), true);
  assert.equal(pkg.build.mac.forceCodeSigning, true);
  assert.equal(config.mas.forceCodeSigning, true);
  assert.equal(config.masDev.forceCodeSigning, true);
});

test('shared packaging hook cannot add a direct-download update feed to MAS', async () => {
  const config = require(path.join(root, 'electron-builder.mas.cjs'));
  const afterPack = require(path.join(root, config.afterPack));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-mas-hook-'));
  try {
    const app = path.join(temporary, 'Stellar Notes.app');
    const resources = path.join(app, 'Contents', 'Resources');
    fs.mkdirSync(resources, { recursive: true });
    const payload = path.join(resources, 'app.asar');
    fs.writeFileSync(payload, 'isolated QA application payload');
    await afterPack({
      electronPlatformName: 'mas', appOutDir: temporary,
      packager: { appInfo: { productFilename: 'Stellar Notes' } }
    });
    assert.equal(fs.existsSync(path.join(resources, 'app-update.yml')), false);
    assert.equal(fs.readFileSync(payload, 'utf8'), 'isolated QA application payload');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test('packaged crypto guard catches a missing transitive sodium runtime', () => {
  const archive = { files: {} };
  for (const name of ['electron-start.js', 'desktop-persistence.cjs', 'desktop-session-credential.cjs',
    'node_modules/libsodium-wrappers-sumo/dist/modules-sumo/libsodium-wrappers.js',
    'node_modules/libsodium-sumo/dist/modules-sumo/libsodium-sumo.js',
    'dist/StellerPhoneNotesApp/index.html']) {
    const parts = name.split('/');
    let node = archive;
    for (const part of parts.slice(0, -1)) node = node.files[part] ||= { files: {} };
    node.files[parts.at(-1)] = { size: 10 };
  }
  verifyArchive(archive);
  delete archive.files.node_modules.files['libsodium-sumo'];
  assert.throws(() => verifyArchive(archive), /libsodium-sumo/);
});
