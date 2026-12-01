'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {configuration, prepare, check, compare} = require('./mac-updater-config.cjs');
const afterPack = require('./desktop-after-pack.cjs');
const oldLinuxHook = require('./linux-after-pack.cjs');
const pkg = require('../package.json');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-mac-config-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const app = path.join(root, 'Stellar Notes.app');
  const resources = path.join(app, 'Contents', 'Resources');
  fs.mkdirSync(resources, {recursive:true});
  fs.writeFileSync(path.join(resources, 'app.asar'), 'exact synthetic application payload');
  for (const relative of ['Contents/Info.plist', 'Contents/MacOS/Stellar Notes', 'Contents/_CodeSignature/CodeResources']) {
    const file = path.join(app, relative);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, 'synthetic signed provenance: ' + relative);
  }
  return {root, app, resources, metadata:path.join(resources, 'app-update.yml')};
}
test('a --dir preparation reproduces the old omission, then the configured hook fixes it before signing', async t => {
  const f = fixture(t);
  const context = {electronPlatformName:'darwin', appOutDir:f.root, targets:[], packager:{appInfo:{productFilename:'Stellar Notes'}}};
  await oldLinuxHook(context);
  assert.throws(() => check(f.app, pkg), /Missing Mac packaging file: app-update.yml/);
  await afterPack(context);
  const proof = check(f.app, pkg);
  assert.equal(fs.readFileSync(f.metadata, 'utf8'), 'provider: generic\nurl: https://desktopreleasesassetsprod.stellarsecurity.com/notes/mac/\nupdaterCacheDirName: stellar-notes-updater\n');
  assert.equal(proof.version, pkg.version);
  assert.match(proof.appAsarSha256, /^[a-f0-9]{64}$/);
});
test('the configured cross-platform hook retains the reviewed Linux launcher and leaves Windows alone', async t => {
  const f = fixture(t);
  await afterPack({electronPlatformName:'win32', appOutDir:f.root});
  assert.equal(fs.existsSync(path.join(f.root, 'AppRun')), false);
  await afterPack({electronPlatformName:'linux', appOutDir:f.root});
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'AppRun')), fs.readFileSync(path.join(__dirname, 'linux-apprun.sh')));
});
test('metadata comes from the approved source publish config; alternate sources are rejected', () => {
  for (const change of [{provider:'github'}, {url:'http://desktopreleasesassetsprod.stellarsecurity.com/notes/mac/'}, {url:'https://updates.example.invalid/'}, {requestHeaders:{Authorization:'synthetic'}}]) {
    const bad = structuredClone(pkg);
    Object.assign(bad.build.mac.publish[0], change);
    assert.throws(() => configuration(bad), /approved generic Notes Mac feed/);
  }
});
for (const [name, mutate] of [
  ['wrong URL', text => text.replace('/notes/mac/', '/notes/win/')],
  ['wrong provider', text => text.replace('provider: generic', 'provider: github')],
  ['wrong cache', text => text.replace('stellar-notes-updater', '../another-app')],
  ['duplicate field', text => text + 'provider: github\n'],
  ['additional header', text => text + 'requestHeaders: {}\n']
]) test('rejects ' + name + ' without overwriting existing bytes', t => {
  const f = fixture(t), invalid = mutate(configuration(pkg));
  fs.writeFileSync(f.metadata, invalid);
  assert.throws(() => prepare(f.app, pkg), /metadata differs/);
  assert.equal(fs.readFileSync(f.metadata, 'utf8'), invalid);
});
test('rejects configuration symlinks even when their target contains the approved configuration', t => {
  const f = fixture(t), target = path.join(f.root, 'outside.yml');
  fs.writeFileSync(target, configuration(pkg));
  fs.symlinkSync(target, f.metadata);
  assert.throws(() => check(f.app, pkg), /regular Mac packaging file/);
});
test('rejects a symlinked Resources directory instead of writing outside the app', t => {
  const f = fixture(t), outside = path.join(f.root, 'outside');
  fs.renameSync(f.resources, outside);
  fs.symlinkSync(outside, f.resources);
  assert.throws(() => prepare(f.app, pkg), /real directories/);
  assert.throws(() => check(f.app, pkg), /real directories/);
  assert.equal(fs.existsSync(path.join(outside, 'app-update.yml')), false);
});
test('archive comparison rejects a different signed executable, bundle identity or resource seal', t => {
  for (const relative of ['Contents/Info.plist', 'Contents/MacOS/Stellar Notes', 'Contents/_CodeSignature/CodeResources']) {
    const candidate = fixture(t), extracted = fixture(t);
    prepare(candidate.app, pkg); prepare(extracted.app, pkg);
    fs.appendFileSync(path.join(extracted.app, relative), 'another signed build');
    assert.throws(() => compare(candidate.app, extracted.app, pkg), /signed identity or resource seal differs/);
  }
});
test('archive comparison rejects missing metadata, wrong metadata and a different application payload', t => {
  const candidate = fixture(t), extracted = fixture(t);
  prepare(candidate.app, pkg);
  assert.throws(() => compare(candidate.app, extracted.app, pkg), /Missing Mac packaging file/);
  prepare(extracted.app, pkg);
  assert.deepEqual(compare(candidate.app, extracted.app, pkg), check(candidate.app, pkg));
  fs.writeFileSync(extracted.metadata, configuration(pkg).replace('/notes/mac/', '/notes/linux/'));
  assert.throws(() => compare(candidate.app, extracted.app, pkg), /metadata differs/);
  fs.writeFileSync(extracted.metadata, configuration(pkg));
  fs.appendFileSync(path.join(extracted.resources, 'app.asar'), 'different build');
  assert.throws(() => compare(candidate.app, extracted.app, pkg), /differs from the verified candidate/);
});
test('the repository wires the mandatory hook, Mac post-build gate and CI regression suite', () => {
  assert.equal(pkg.build.afterPack, 'tools/desktop-after-pack.cjs');
  assert.match(pkg.scripts['electron:macBuild'], /mac-updater-config\.cjs check/);
  const ci = fs.readFileSync(path.join(__dirname, '..', 'azure-pipelines-desktop-build.yml'), 'utf8');
  assert.match(ci, /job: MacReleaseContracts/);
  assert.match(ci, /mac-updater-config\.test\.cjs/);
  assert.match(ci, /mac-upgrade-evidence\.test\.cjs/);
});
