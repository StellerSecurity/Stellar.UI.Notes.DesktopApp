'use strict';
const path = require('node:path');
const linuxAfterPack = require('./linux-after-pack.cjs');
const {prepare} = require('./mac-updater-config.cjs');

module.exports = async function afterPack(context) {
  await linuxAfterPack(context);
  if (context.electronPlatformName !== 'darwin') return;
  const pkg = require('../package.json');
  if (context.packager?.appInfo?.productFilename !== pkg.build.productName) throw Error('Unexpected packaged Mac application name');
  // PublishManager omits app-update.yml for --dir. Run for every Mac target,
  // before signing, so unsigned signing preparations cannot miss this file.
  prepare(path.join(context.appOutDir, `${pkg.build.productName}.app`), pkg);
};
