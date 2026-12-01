'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FEED = 'https://desktopreleasesassetsprod.stellarsecurity.com/notes/mac/';
const CACHE = 'stellar-notes-updater';
function configuration(pkg) {
  const publish = pkg?.build?.mac?.publish;
  if (pkg?.name !== 'stellar-notes' || pkg?.build?.productName !== 'Stellar Notes' ||
      !Array.isArray(publish) || publish.length !== 1 || publish[0]?.provider !== 'generic' ||
      publish[0]?.url !== FEED || Object.keys(publish[0]).sort().join(',') !== 'provider,url') {
    throw Error('Mac publish configuration must use the approved generic Notes Mac feed');
  }
  // Match electron-builder AppInfo.updaterCacheDirName for the pinned package name.
  return `provider: ${publish[0].provider}\nurl: ${publish[0].url}\nupdaterCacheDirName: ${CACHE}\n`;
}
function regular(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { throw Error('Missing Mac packaging file: ' + path.basename(file)); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) throw Error('Expected regular Mac packaging file: ' + path.basename(file));
  return file;
}
function resourcesDirectory(app) {
  for (const directory of [app, path.join(app, 'Contents'), path.join(app, 'Contents', 'Resources')]) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Mac app and Resources must be real directories');
  }
  return path.join(app, 'Contents', 'Resources');
}
function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(regular(file))).digest('hex'); }
function check(app, pkg) {
  const resources = resourcesDirectory(app);
  const file = regular(path.join(resources, 'app-update.yml'));
  if (fs.readFileSync(file, 'utf8') !== configuration(pkg)) throw Error('Mac updater metadata differs from approved provider, feed or cache');
  const asar = regular(path.join(resources, 'app.asar'));
  return {version: pkg.version, appAsarSha256: digest(asar), updaterConfigSha256: digest(file)};
}
function prepare(app, pkg) {
  const contents = configuration(pkg);
  const resources = resourcesDirectory(app);
  const file = path.join(resources, 'app-update.yml');
  // Do not silently repair a wrong feed or overwrite a symlink.
  if (!fs.existsSync(file) && !fs.lstatSync(resources).isSymbolicLink()) {
    fs.writeFileSync(file, contents, {flag: 'wx'});
  }
  return check(app, pkg);
}
function compare(candidate, extracted, pkg) {
  const expected = check(candidate, pkg), actual = check(extracted, pkg);
  if (expected.appAsarSha256 !== actual.appAsarSha256 || expected.updaterConfigSha256 !== actual.updaterConfigSha256) {
    throw Error('Archived Mac application differs from the verified candidate');
  }
  // The finalizer also checks Apple's full seal on the extracted ZIP. Bind its
  // executable, bundle identity and resource seal to the signed candidate too.
  for (const relative of ['Contents/Info.plist', 'Contents/MacOS/Stellar Notes', 'Contents/_CodeSignature/CodeResources']) {
    if (digest(path.join(candidate, relative)) !== digest(path.join(extracted, relative))) throw Error('Archived Mac signed identity or resource seal differs: ' + relative);
  }
  return actual;
}
if (require.main === module) {
  try {
    const [mode, app, second] = process.argv.slice(2);
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json')));
    let result;
    if (mode === 'prepare' && app) result = prepare(path.resolve(app), pkg);
    else if (mode === 'check' && app) result = check(path.resolve(app), pkg);
    else if (mode === 'compare' && app && second) result = compare(path.resolve(app), path.resolve(second), pkg);
    else throw Error('Expected prepare APP, check APP, or compare CANDIDATE EXTRACTED_APP');
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {FEED, CACHE, configuration, prepare, check, compare};
