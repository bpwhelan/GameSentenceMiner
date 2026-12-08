// The application supplies the OCR worker. The model weights stay in the
// user's installed ScreenAI component on every platform.
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {macSidecarSource, root} from './native-paths.mjs';
import * as windows from './build-screenai-windows.mjs';

const mac = process.platform === 'darwin';
const linux = process.platform === 'linux' && process.arch === 'x64';
export const supportsScreenAIWorker = windows.supportsScreenAIWorker || linux ||
  (mac && ['arm64', 'x64'].includes(process.arch));
const source = path.join(root, 'native/gsm-overlay/screenai-worker');
const output = path.join(root, 'native/screenai');
const executable = 'gsm-screenai';
const library = 'libtensorflowlite_c.dylib';
export const macScreenAILibrary = path.join(output, library);
const metadata = ['metadata/names.json', 'metadata/recognizers.json', 'metadata/langid.json'];
const notices = ['LICENSE.Swift', 'LICENSE.Dispatch', 'LICENSE.Foundation', 'LICENSE.ICU', 'UPSTREAM.md'];
const resources = [...metadata, ...notices, 'LICENSE.MacPopup', ...(mac ? ['LICENSE.TensorFlowLite'] : [])];

// The Google component on macOS is a Mach-O main executable. Use TensorFlow's
// universal C library so the signed worker can load its own TFLite runtime.
const tensorflow = 'https://raw.githubusercontent.com/tensorflow/flutter-tflite/85fb92ecea445b1949da35b35b92b0792c29ddba/';
const macAssets = [
  ['macos/libtensorflowlite_c-mac.dylib', library, 'b800483ff1ac0911ae8634ed77a69ffd9b14e4c36a92e43e341d0f7d85fc99c0'],
  ['LICENSE', 'LICENSE.TensorFlowLite', 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'],
];

async function prepareMacRuntime() {
  for (const [remote, name, digest] of macAssets) {
    const local = path.join(output, name);
    const valid = data => createHash('sha256').update(data).digest('hex') === digest;
    if (valid(await fs.readFile(local).catch(() => Buffer.alloc(0)))) continue;
    const response = await fetch(tensorflow + remote, {signal: AbortSignal.timeout(120_000)});
    if (!response.ok) throw Error('Fetching ' + remote + ' failed with ' + response.status);
    const data = Buffer.from(await response.arrayBuffer());
    if (!valid(data)) throw Error('Unexpected TensorFlow Lite checksum for ' + name);
    await fs.writeFile(local, data);
  }
}

export async function verifyScreenAIWorker(dir) {
  if (windows.supportsScreenAIWorker) return windows.verifyScreenAIWorker(dir);
  if (!supportsScreenAIWorker) return;
  for (const name of resources) {
    const stat = await fs.stat(path.join(dir, name));
    if (!stat.isFile() || !stat.size) throw Error('Invalid ScreenAI resource ' + name);
  }
  const bundledMac = mac && path.resolve(dir) !== output;
  await fs.access(bundledMac ? macSidecarSource(executable) : path.join(dir, executable), fs.constants.X_OK);
  if (mac) await fs.access(macScreenAILibrary);
}

async function compile(tmp, swift) {
  const options = {cwd: source, stdio: 'inherit'};
  const args = ['-O', '-whole-module-optimization', '-import-objc-header', 'UnixLite.h', ...swift];
  if (mac) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
    args.push('-target', arch + '-apple-macosx14.0', '-L', output, '-ltensorflowlite_c',
      '-Xlinker', '-rpath', '-Xlinker', '@executable_path/../Frameworks',
      '-Xlinker', '-rpath', '-Xlinker', '@executable_path');
  } else {
    // Like the Windows import library, this link-only stub records the SONAME
    // and symbols. The runtime loader resolves them from the actual component.
    const header = (await Promise.all(['Lite.h', 'UnixLite.h'].map(
      name => fs.readFile(path.join(source, name), 'utf8')))).join('\n');
    const stub = [...new Set([...header.matchAll(/(TfLite\w+)\(/g)].map(m => m[1]))]
      .map(name => 'void ' + name + '(void) {}').join('\n');
    const lib = path.join(tmp, 'libchromescreenai.so');
    execFileSync('cc', ['-shared', '-fPIC', '-Wl,-soname,libchromescreenai.so', '-x', 'c', '-', '-o', lib],
      {input: stub, cwd: tmp});
    args.push('-static-stdlib', '-L', tmp, '-lchromescreenai');
  }
  const binary = path.join(tmp, executable);
  execFileSync('swiftc', [...args, '-o', binary], options);
  if (linux) execFileSync('strip', ['--strip-unneeded', binary], options);
  // Replace by rename so a running development worker can finish its read.
  await fs.rename(binary, path.join(output, executable));
}

export async function buildScreenAI({required = true, destination} = {}) {
  if (windows.supportsScreenAIWorker) return windows.buildScreenAI({required, destination});
  if (!supportsScreenAIWorker) return;
  const swift = ['Lite.swift', 'main.swift', ...(await fs.readdir(path.join(source, 'MacPopup')))
    .filter(n => n.endsWith('.swift')).sort().map(n => 'MacPopup/' + n)];
  const hash = createHash('sha256').update(await fs.readFile(import.meta.filename))
    .update(process.platform + '-' + process.arch);
  for (const name of [...swift, 'Lite.h', 'UnixLite.h', ...metadata, ...notices, 'MacPopup/LICENSE']) {
    hash.update(name).update(await fs.readFile(path.join(source, name)));
  }
  const digest = hash.digest('hex');
  const marker = path.join(output, 'unix-source.sha256');
  const cached = (await fs.readFile(marker, 'utf8').catch(() => '')) === digest &&
    await verifyScreenAIWorker(output).then(() => true, () => false);
  if (!cached) {
    if (spawnSync('swiftc', ['--version']).status !== 0) {
      if (required) throw Error('Install Swift 6.4 on Linux or select Xcode 26 on macOS to build ScreenAI.');
      console.warn('Swift unavailable. This development build will use the original ScreenAI library.');
      await fs.rm(path.join(output, executable), {force: true});
      return;
    }
    await fs.mkdir(path.join(output, 'metadata'), {recursive: true});
    if (mac) await prepareMacRuntime();
    const tmp = await fs.mkdtemp(path.join(output, '.build-'));
    try {
      await compile(tmp, swift);
      for (const name of [...metadata, ...notices]) {
        await fs.copyFile(path.join(source, name), path.join(output, name));
      }
      await fs.copyFile(path.join(source, 'MacPopup/LICENSE'), path.join(output, 'LICENSE.MacPopup'));
      await verifyScreenAIWorker(output);
      await fs.writeFile(marker, digest);
    } finally {
      await fs.rm(tmp, {recursive: true, force: true});
    }
  }
  if (destination) {
    await fs.mkdir(path.join(destination, 'metadata'), {recursive: true});
    for (const name of resources) await fs.copyFile(path.join(output, name), path.join(destination, name));
    const target = mac ? macSidecarSource(executable) : path.join(destination, executable);
    await fs.mkdir(path.dirname(target), {recursive: true});
    await fs.copyFile(path.join(output, executable), target);
    await fs.chmod(target, 0o755);
    await verifyScreenAIWorker(destination);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildScreenAI();
}
