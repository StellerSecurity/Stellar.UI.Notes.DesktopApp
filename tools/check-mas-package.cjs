'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

function verifyArchive(header) {
  function entry(name) {
    return name.split('/').reduce((node, part) => node?.files?.[part], header);
  }
  for (const name of [
    'electron-start.js', 'desktop-persistence.cjs', 'desktop-session-credential.cjs',
    'node_modules/libsodium-wrappers-sumo/dist/modules-sumo/libsodium-wrappers.js',
    'node_modules/libsodium-sumo/dist/modules-sumo/libsodium-sumo.js',
    'dist/StellerPhoneNotesApp/index.html'
  ]) {
    const file = entry(name);
    assert.ok(file && !file.files && Number.isSafeInteger(file.size) && file.size > 0,
      'Required packaged file missing or empty: ' + name);
  }
}

if (require.main === module) {
  const app = process.argv[2];
  assert.ok(app, 'Provide the packaged MAS app path');
  const resources = path.join(app, 'Contents/Resources');
  const archive = fs.readFileSync(path.join(resources, 'app.asar'));
  const length = archive.readUInt32LE(12);
  assert.ok(length > 0 && length <= archive.length - 16, 'Invalid ASAR header');
  verifyArchive(JSON.parse(archive.subarray(16, 16 + length).toString('utf8')));
  assert.equal(fs.existsSync(path.join(resources, 'app-update.yml')), false,
    'MAS package must not contain a direct-download update feed');
  console.log('MAS packaged renderer and crypto dependencies verified; no external update feed.');
}
module.exports = { verifyArchive };
