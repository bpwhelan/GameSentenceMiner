// The application supplies the pure-Rust ScreenAI OCR worker. The model weights
// stay in the user's installed Chrome ScreenAI component on every platform.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {macSidecarSource, nativeTargetDirectory, root} from './native-paths.mjs';

const win = process.platform === 'win32' && process.arch === 'x64';
const linux = process.platform === 'linux' && process.arch === 'x64';
const mac = process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch);
export const supportsScreenAIWorker = win || linux || mac;

const source = path.join(root, 'native/gsm-screenai');
const output = path.join(root, 'native/screenai');
const executableName = 'gsm-screenai';
const binary = win ? `${executableName}.exe` : executableName;
const library = 'libtensorflowlite_c.dylib';
export const macScreenAILibrary = path.join(output, library);
const metadata = ['metadata/names.json', 'metadata/recognizers.json', 'metadata/langid.json'];
const notices = ['LICENSE.MacPopup', 'UPSTREAM.md'];
const resources = [...metadata, ...notices, ...(mac ? ['LICENSE.TensorFlowLite'] : [])];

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

async function collectFiles(dir, prefix = '') {
  const entries = await fs.readdir(dir, {withFileTypes: true});
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'target') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(full, rel));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

async function cleanStaleOutputs() {
  const entries = await fs.readdir(output, {withFileTypes: true}).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const keep = new Set([
    binary,
    'metadata',
    'source.sha256',
    ...notices,
    ...(mac ? [library, 'LICENSE.TensorFlowLite'] : []),
  ]);
  for (const entry of entries) {
    if (keep.has(entry.name)) continue;
    await fs.rm(path.join(output, entry.name), {recursive: true, force: true}).catch(() => {});
  }
}

async function installBinary(from, to) {
  const staged = `${to}.tmp-${process.pid}`;
  await fs.copyFile(from, staged);
  if (!win) await fs.chmod(staged, 0o755);
  try {
    // Replace by rename so a running Unix development worker can finish its read.
    await fs.rename(staged, to);
  } catch (error) {
    if (win && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
      const displaced = `${to}.old-${process.pid}`;
      try {
        // Windows cannot overwrite a running executable, but moving it aside lets
        // the active worker keep running while staging the replacement binary.
        await fs.rename(to, displaced);
        try {
          await fs.rename(staged, to);
        } catch (replaceError) {
          await fs.rename(displaced, to).catch(() => {});
          throw replaceError;
        }
        await fs.rm(displaced, {force: true}).catch(() => {});
        return;
      } catch {
        await fs.rm(staged, {force: true}).catch(() => {});
        await fs.copyFile(from, to);
        return;
      }
    }
    await fs.rm(staged, {force: true}).catch(() => {});
    throw error;
  }
}

export async function verifyScreenAIWorker(dir) {
  if (!supportsScreenAIWorker) return;
  for (const name of resources) {
    const stat = await fs.stat(path.join(dir, name));
    if (!stat.isFile() || !stat.size) throw Error('Invalid ScreenAI resource ' + name);
  }
  const bundledMac = mac && path.resolve(dir) !== path.resolve(output);
  const exePath = bundledMac ? macSidecarSource(executableName) : path.join(dir, binary);
  const stat = await fs.stat(exePath);
  if (!stat.isFile() || !stat.size) throw Error('Invalid ScreenAI worker binary: ' + exePath);
  if (!win) await fs.access(exePath, fs.constants.X_OK);
  if (mac) {
    const libStat = await fs.stat(macScreenAILibrary);
    if (!libStat.isFile() || !libStat.size) throw Error('Invalid macOS TensorFlow Lite library');
  }
}

export async function buildScreenAI({destination} = {}) {
  if (!supportsScreenAIWorker) return;
  const sourceFiles = await collectFiles(source);
  const hash = createHash('sha256')
    .update(await fs.readFile(fileURLToPath(import.meta.url)))
    .update(`${process.platform}-${process.arch}`);
  for (const name of sourceFiles) {
    hash.update(name).update(await fs.readFile(path.join(source, name)));
  }
  const digest = hash.digest('hex');
  const marker = path.join(output, 'source.sha256');
  const cached = (await fs.readFile(marker, 'utf8').catch(() => '')) === digest &&
    await verifyScreenAIWorker(output).then(() => true, () => false);
  if (!cached) {
    await fs.mkdir(path.join(output, 'metadata'), {recursive: true});
    await cleanStaleOutputs();
    if (mac) await prepareMacRuntime();
    const targetDir = await nativeTargetDirectory({manifest: 'native/gsm-screenai/Cargo.toml'});
    execFileSync(
      'cargo',
      ['build', '--locked', '--release', '-p', 'gsm-screenai', '--target-dir', targetDir],
      {cwd: root, stdio: 'inherit', windowsHide: true},
    );
    await installBinary(path.join(targetDir, 'release', binary), path.join(output, binary));
    for (const name of [...metadata, ...notices]) {
      await fs.copyFile(path.join(source, name), path.join(output, name));
    }
    await verifyScreenAIWorker(output);
    await fs.writeFile(marker, digest);
  }
  if (destination) {
    await fs.mkdir(path.join(destination, 'metadata'), {recursive: true});
    for (const name of resources) await fs.copyFile(path.join(output, name), path.join(destination, name));
    const target = mac ? macSidecarSource(executableName) : path.join(destination, binary);
    await fs.mkdir(path.dirname(target), {recursive: true});
    await fs.copyFile(path.join(output, binary), target);
    if (!win) await fs.chmod(target, 0o755);
    await verifyScreenAIWorker(destination);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildScreenAI();
}
