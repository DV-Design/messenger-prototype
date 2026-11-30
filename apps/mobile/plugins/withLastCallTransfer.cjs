/** Large files keep moving in the background (plugins/transfer, msg-2we). */
const { withAndroidManifest, withDangerousMod, withMainApplication } = require('expo/config-plugins');
const fs = require('node:fs/promises');
const path = require('node:path');

const PACKAGE = 'dev.messenger.prototype.transfer';
const FILES = ['LastCallTransfer.java', 'LastCallTransferJob.java', 'LastCallTransferService.java', 'LastCallTransferModule.java', 'LastCallTransferPackage.java'];

function applyManifest(manifest) {
  const root = manifest.manifest;
  root['uses-permission'] ??= [];
  for (const name of ['android.permission.RUN_USER_INITIATED_JOBS', 'android.permission.FOREGROUND_SERVICE']) {
    if (!root['uses-permission'].some(item => item.$['android:name'] === name)) root['uses-permission'].push({ $: { 'android:name': name } });
  }
  const app = root.application[0];
  app.service ??= [];
  const services = [
    { $: { 'android:name': `${PACKAGE}.LastCallTransferJob`, 'android:exported': 'false', 'android:permission': 'android.permission.BIND_JOB_SERVICE' } },
    // No foregroundServiceType: used only below Android 14, where a type is not required.
    { $: { 'android:name': `${PACKAGE}.LastCallTransferService`, 'android:exported': 'false' } },
  ];
  for (const service of services) {
    const at = app.service.findIndex(item => item.$['android:name'] === service.$['android:name']);
    if (at >= 0) app.service[at] = service; else app.service.push(service);
  }
  return manifest;
}

function applyMainApplication(source) {
  const marker = `add(${PACKAGE}.LastCallTransferPackage())`;
  if (source.includes(marker)) return source;
  const target = 'PackageList(this).packages.apply {';
  if (!source.includes(target)) throw new Error('LastCall transfer plugin requires Expo Kotlin MainApplication package list');
  return source.replace(target, `${target}\n      // LastCall background file transfers\n      ${marker}`);
}

function withLastCallTransfer(config) {
  config = withAndroidManifest(config, mod => { mod.modResults = applyManifest(mod.modResults); return mod; });
  config = withMainApplication(config, mod => { mod.modResults.contents = applyMainApplication(mod.modResults.contents); return mod; });
  return withDangerousMod(config, ['android', async mod => {
    const target = path.join(mod.modRequest.platformProjectRoot, 'app/src/main/java/dev/messenger/prototype/transfer');
    await fs.mkdir(target, { recursive: true });
    for (const file of FILES) await fs.copyFile(path.join(__dirname, 'transfer', file), path.join(target, file));
    return mod;
  }]);
}

module.exports = withLastCallTransfer;
module.exports.applyManifest = applyManifest;
module.exports.applyMainApplication = applyMainApplication;
