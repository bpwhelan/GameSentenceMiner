import fs from 'node:fs/promises';
import path from 'node:path';
import {validateReleaseMetadata} from './sync-hachidori.mjs';
import {verifyVocrBundle} from './verify-vocr-package.mjs';
import {auditNativePackage} from './native-package-policy.mjs';
import {macSidecars, macSidecarSource, windowsHelpers} from './native-paths.mjs';
import {supportsScreenAIWorker, verifyScreenAIWorker} from './build-screenai.mjs';
import {verifyOnnxRuntime} from './prepare-onnxruntime.mjs';

const root=path.resolve(process.argv[2]||'build/native-desktop/app');
if (supportsScreenAIWorker) await verifyScreenAIWorker(path.join(root, 'native/screenai'));
await verifyOnnxRuntime(path.join(root, 'native/onnxruntime'), {bundledMac: process.platform === 'darwin'});
for(const relative of [
  'dist/renderer/index.html',
  'resources/locales/en_us.json',
  'resources/assets/fireredvad/fireredvad_vad.onnx',
  'resources/assets/fireredvad/cmvn.ark',
  'resources/assets/silero/silero_vad_v6.onnx',
  'resources/web/templates/components/word_frequency_sources/jiten_global.json',
  'GSM_Overlay/index.html',
  'GSM_Overlay/yomitan/manifest.json',
  'GSM_Overlay/owotan/manifest.json',
  'GSM_Overlay/owotan/lib/hoshidicts.wasm',
  'GSM_Overlay/hachidori/manifest.json',
  'LICENSE',
]) {
  await fs.access(path.join(root,relative));
}
if (process.platform === 'darwin') {
  for (const name of macSidecars) await fs.access(macSidecarSource(name), fs.constants.X_OK);
} else if (process.platform === 'win32') {
  for (const helper of Object.values(await windowsHelpers(root))) {
    const stat = await fs.stat(path.join(root, helper));
    if (!stat.isFile() || !stat.size) throw Error(`Invalid Windows helper: ${helper}`);
  }
} else {
  await fs.access(path.join(root, 'native/gsm-replay'), fs.constants.X_OK);
}
const agentRuntime=JSON.parse(await fs.readFile(path.join(root,'native/agent-runtime.json'),'utf8'));
if(agentRuntime.schemaVersion!==1 || agentRuntime.platform!==`${process.platform}-${process.arch}` || !/^[a-f0-9]{64}$/.test(agentRuntime.archive?.sha256))throw Error('Missing pinned Agent runtime metadata');
for(const forbidden of ['runtime','node_modules','desktop-runtime','dist/main','dist/shared']) {
  if(await fs.access(path.join(root,forbidden)).then(()=>true,()=>false)) {
    throw Error(`Forbidden Node/JS runtime directory found in staged package: ${forbidden}`);
  }
}
const vendor=JSON.parse(await fs.readFile(path.join(root,'GSM_Overlay/hachidori/SOURCE.json')));
validateReleaseMetadata(vendor.release);
await verifyVocrBundle(path.join(root,'resources/assets/vocr'), {downloadable: true});
const audit=await auditNativePackage(root);
console.log(`Audited package contents: ${(audit.total/1024**2).toFixed(1)} MiB, ${audit.count} files, zero Node/Electron runtime payloads.`);
console.log('Verified native services, renderer, dictionary engines, and downloadable Agent runtime metadata.');
