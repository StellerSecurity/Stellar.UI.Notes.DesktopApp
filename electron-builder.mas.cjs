// Keep Mac App Store packaging separate from the direct-download release.
const base = require('./package.json').build;
const sandbox = {
  entitlements: 'build/entitlements.mas.plist',
  entitlementsInherit: 'build/entitlements.mas.inherit.plist',
  hardenedRuntime: false,
  notarize: false,
  gatekeeperAssess: false,
  forceCodeSigning: true
};
module.exports = {
  ...base,
  directories: { ...base.directories, output: 'dist-mas' },
  // New Apple build for the existing rejected 0.1.8 store version.
  buildVersion: '0.1.9',
  mac: { ...base.mac, target: [{ target: 'mas', arch: ['arm64'] }], publish: null },
  mas: { ...sandbox, type: 'distribution', artifactName: 'Stellar-Notes-${version}-Mac-App-Store-${arch}.${ext}' },
  masDev: { ...sandbox, type: 'development' }
};
