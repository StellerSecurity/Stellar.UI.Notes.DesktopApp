'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {assertChecksumRejection, validate} = require('./mac-upgrade-evidence.cjs');
function fixture(policy = 'automatic-upgrade') {
  const expected = {version:'0.1.8', source:'a'.repeat(40), zipSha256:'b'.repeat(64), appAsarSha256:'c'.repeat(64), updaterConfigSha256:'d'.repeat(64), migrationPolicy:policy, releaseNotes:'Stellar Notes 0.1.8 requires manual installation from the legacy release.'};
  const receipt = {schema:1, mode:'actual-packaged-upgrade', platform:'darwin', arch:'arm64', fromVersion:'0.1.7', toVersion:expected.version, source:expected.source, zipSha256:expected.zipSha256, appAsarSha256:expected.appAsarSha256, updaterConfigSha256:expected.updaterConfigSha256, migrationPolicy:policy, baselineConfigurationFixture:false, automaticBaselineDiscoveryVerified:true, candidateSignatureVerified:true, updaterConfigurationVerified:true, candidateAutomaticDiscoveryVerified:true, upgradeInstalled:true, savedDataPreserved:true, secondRestartPassed:true, corruptDownloadError:{code:'ERR_CHECKSUM_MISMATCH', message:'sha512 checksum mismatch, expected known hash, got corrupt hash'}};
  if (policy === 'manual-install-required') Object.assign(receipt, {automaticBaselineDiscoveryVerified:false, legacyBaselineMissingUpdaterConfig:true, manualInstallPreservedData:true, releaseNotesSha256:crypto.createHash('sha256').update(expected.releaseNotes).digest('hex')});
  return {expected, receipt};
}
test('only the specific downloaded-byte checksum failure counts as corruption rejection', () => {
  assert.doesNotThrow(() => assertChecksumRejection(fixture().receipt.corruptDownloadError));
  for (const error of [undefined, {code:'ENOENT',message:'app-update.yml missing'}, {code:'ERR_CHECKSUM_MISMATCH',message:'ENOENT'}, {code:'ERR_CANCELLED',message:'sha512 checksum mismatch, expected A, got B'}, new Error('test failed')]) {
    assert.throws(() => assertChecksumRejection(error), /specific SHA512 checksum rejection/);
  }
});
test('accepts complete automatic discovery, actual installation and preserved-data evidence', () => {
  const {receipt, expected} = fixture();
  assert.equal(validate(receipt, expected), true);
});
test('a modified baseline or fixture-only result cannot become an automatic-upgrade pass', () => {
  for (const key of ['baselineConfigurationFixture', 'mode', 'automaticBaselineDiscoveryVerified']) {
    const {receipt, expected} = fixture();
    receipt[key] = key === 'baselineConfigurationFixture' ? true : key === 'mode' ? 'fixture-only' : false;
    assert.throws(() => validate(receipt, expected), /unmodified-baseline|automatic discovery/);
  }
});
test('rejects stale exact-artifact evidence and incomplete actual upgrade checks', () => {
  for (const key of ['source', 'zipSha256', 'appAsarSha256', 'updaterConfigSha256', 'candidateSignatureVerified', 'updaterConfigurationVerified', 'candidateAutomaticDiscoveryVerified', 'upgradeInstalled', 'savedDataPreserved', 'secondRestartPassed']) {
    const {receipt, expected} = fixture();
    receipt[key] = typeof receipt[key] === 'boolean' ? false : 'e'.repeat(receipt[key].length);
    assert.throws(() => validate(receipt, expected));
  }
});
test('a same-version reinstall or downgrade is not an upgrade pass', () => {
  for (const fromVersion of ['0.1.8', '0.1.9', '1.0.0']) {
    const {receipt, expected} = fixture();
    assert.throws(() => validate({...receipt,fromVersion}, expected), /upgrade|unmodified-baseline/);
  }
});
test('legacy migration is a distinct manual-install policy with real preservation and disclosed release notes', () => {
  const {receipt, expected} = fixture('manual-install-required');
  assert.equal(validate(receipt, expected), true);
  assert.throws(() => validate(receipt, {...expected,migrationPolicy:'automatic-upgrade'}), /explicit migration policy/);
  for (const key of ['legacyBaselineMissingUpdaterConfig', 'manualInstallPreservedData']) {
    assert.throws(() => validate({...receipt,[key]:false}, expected), /manual-install preservation/);
  }
  assert.throws(() => validate(receipt, {...expected,releaseNotes:'Stellar Notes 0.1.8 release'}), /Public release notes/);
  assert.throws(() => validate({...receipt,releaseNotesSha256:'e'.repeat(64)}, expected), /Public release notes/);
});
