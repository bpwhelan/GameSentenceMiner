import fs from 'node:fs/promises';
import path from 'node:path';
import {validateReleaseMetadata} from './sync-hachidori.mjs';
import {verifyVocrBundle} from './verify-vocr-package.mjs';
import {auditNativePackage} from './native-package-policy.mjs';
import {macSidecars, macSidecarSource} from './native-paths.mjs';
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
} else {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  for (const file of ['native/gsm-replay']) {
    await fs.access(path.join(root, file + suffix), fs.constants.X_OK);
  }
}
if (process.platform === 'win32') {
  const helpers = [`windows-audio-capture/bin/${process.arch}/gsm-windows-audio-capture.exe`];
  // The embedded speech SDK currently builds for x64 only.
  if (process.arch === 'x64') helpers.push(
    'windows-speech-recognition/bin/x64/gsm-windows-speech-recognition.exe',
    'windows-speech-recognition/bin/x64/gsm-windows-speech-recognition-sapi.exe',
  );
  for (const arch of ['x64', 'x86']) {
    const dir = `game-background-hooks/bin/${arch}`;
    const {buildId} = JSON.parse(await fs.readFile(path.join(root, 'native', dir, 'current.json'), 'utf8'));
    if (typeof buildId !== 'string' || !/^[0-9a-f]{16}$/.test(buildId)) throw Error(`Invalid background hook buildId in ${dir}`);
    helpers.push(`${dir}/${buildId}/gsm-game-background-helper.exe`, `${dir}/${buildId}/gsm-game-background.dll`);
  }
  for (const helper of helpers) {
    const stat = await fs.stat(path.join(root, 'native', helper));
    if (!stat.isFile() || !stat.size) throw Error(`Invalid Windows helper: ${helper}`);
  }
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
