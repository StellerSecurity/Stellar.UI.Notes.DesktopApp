'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {check} = require('./mac-updater-config.cjs');

function assertChecksumRejection(error) {
  // ENOENT, an absent configuration, cancellation or another early error is not
  // evidence that electron-updater rejected corrupted downloaded bytes.
  if (error?.code !== 'ERR_CHECKSUM_MISMATCH' || !/^sha512 checksum mismatch, expected .+, got .+/i.test(error.message || '')) {
    throw Error('Corrupt-download test must observe the specific SHA512 checksum rejection');
  }
}
function validate(receipt, expected) {
  if (receipt?.schema !== 1 || receipt.mode !== 'actual-packaged-upgrade' || receipt.platform !== 'darwin' || receipt.arch !== 'arm64' ||
      receipt.source !== expected.source || receipt.toVersion !== expected.version || receipt.fromVersion === receipt.toVersion ||
      !/^\d+\.\d+\.\d+$/.test(receipt.fromVersion || '') || receipt.baselineConfigurationFixture !== false ||
      receipt.migrationPolicy !== expected.migrationPolicy) {
    throw Error('Actual unmodified-baseline signed Mac upgrade evidence and an explicit migration policy are required');
  }
  const from = receipt.fromVersion.split('.').map(Number), to = expected.version.split('.').map(Number);
  const changed = from.findIndex((part, index) => part !== to[index]);
  if (changed < 0 || !from.every(Number.isSafeInteger) || from[changed] >= to[changed]) throw Error('Expected an actual upgrade from an older version');
  for (const key of ['zipSha256', 'appAsarSha256', 'updaterConfigSha256']) {
    if (!/^[a-f0-9]{64}$/.test(expected[key] || '') || receipt[key] !== expected[key]) throw Error('Mac upgrade evidence does not bind the exact candidate: ' + key);
  }
  for (const key of ['candidateSignatureVerified', 'updaterConfigurationVerified', 'candidateAutomaticDiscoveryVerified', 'upgradeInstalled', 'savedDataPreserved', 'secondRestartPassed']) {
    if (receipt[key] !== true) throw Error('Mac upgrade evidence is incomplete: ' + key);
  }
  if (expected.migrationPolicy === 'automatic-upgrade') {
    if (receipt.automaticBaselineDiscoveryVerified !== true) throw Error('Unmodified baseline automatic discovery was not verified');
  } else if (expected.migrationPolicy === 'manual-install-required') {
    if (receipt.legacyBaselineMissingUpdaterConfig !== true || receipt.manualInstallPreservedData !== true || receipt.automaticBaselineDiscoveryVerified !== false) {
      throw Error('Explicit legacy manual-install preservation evidence is required');
    }
    if (!/manual/i.test(expected.releaseNotes || '') || !expected.releaseNotes.includes(expected.version) ||
        receipt.releaseNotesSha256 !== crypto.createHash('sha256').update(expected.releaseNotes).digest('hex')) {
      throw Error('Public release notes must disclose the version-specific manual installation requirement');
    }
  } else throw Error('Unsupported Mac migration policy');
  assertChecksumRejection(receipt.corruptDownloadError);
  return true;
}
if (require.main === module) {
  try {
    const [receiptFile, app, zip, source, migrationPolicy, notes] = process.argv.slice(2);
    if (!receiptFile || !app || !zip || !/^[a-f0-9]{40}$/.test(source || '') || !migrationPolicy || !notes) {
      throw Error('Expected RECEIPT APP FINAL_ZIP FULL_SOURCE_SHA MIGRATION_POLICY PUBLIC_RELEASE_NOTES');
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json')));
    const proof = check(path.resolve(app), pkg);
    const stat = fs.lstatSync(zip);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Expected regular final ZIP');
    const zipSha256 = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    const releaseNotes = fs.readFileSync(notes, 'utf8');
    validate(JSON.parse(fs.readFileSync(receiptFile)), {...proof, source, zipSha256, migrationPolicy, releaseNotes});
    console.log('Exact signed Mac upgrade evidence verified; fixture-only results were not accepted.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = {assertChecksumRejection, validate};
