// The ScreenAI models stay in the user's existing Chrome component. Only the
// worker, Swift redistributables and tensor metadata belong in the app.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'native/gsm-overlay/screenai-worker');
const output = path.join(root, 'native/screenai');
const binary = 'gsm-screenai.exe';
const runtime = [
  '_FoundationICU', 'BlocksRuntime', 'dispatch', 'Foundation', 'FoundationEssentials',
  'FoundationInternationalization', 'swift_Concurrency', 'swift_RegexParser',
  'swift_StringProcessing', 'swiftCore', 'swiftCRT', 'swiftDispatch', 'swiftObservation',
  'swiftSynchronization', 'swiftWinSDK', 'msvcp140', 'vcruntime140', 'vcruntime140_1',
].map(name => name + '.dll');
const licenses = ['Swift', 'Foundation', 'Dispatch', 'ICU'].map(name => 'LICENSE.' + name);
const metadata = ['names.json', 'langid.json', 'recognizers.json'];
const files = [binary, ...runtime, ...licenses, 'LICENSE.MacPopup', 'UPSTREAM.md',
  ...metadata.map(name => 'metadata/' + name)];

export const supportsScreenAIWorker = process.platform === 'win32' && process.arch === 'x64';

export async function verifyScreenAIWorker(dir) {
  for (const name of files) {
    const stat = await fs.stat(path.join(dir, name));
    if (!stat.isFile() || !stat.size) throw Error('Invalid ScreenAI worker file: ' + name);
  }
}

export async function buildScreenAI({required = true, destination} = {}) {
  if (!supportsScreenAIWorker) return;
  const swift = ['Lite.swift', 'main.swift', ...(await fs.readdir(path.join(source, 'MacPopup')))
    .filter(name => name.endsWith('.swift')).sort().map(name => 'MacPopup/' + name)];
  const hash = createHash('sha256').update(await fs.readFile(import.meta.filename));
  for (const name of [...swift, 'Lite.h', ...licenses, 'MacPopup/LICENSE', 'UPSTREAM.md',
    ...metadata.map(name => 'metadata/' + name)]) {
    hash.update(name).update(await fs.readFile(path.join(source, name)));
  }
  const digest = hash.digest('hex');
  const marker = path.join(output, 'source.sha256');
  const cached = (await fs.readFile(marker, 'utf8').catch(() => '')) === digest &&
    await verifyScreenAIWorker(output).then(() => true, () => false);
  if (!cached) {
    const dirs = process.env.PATH.split(path.delimiter).filter(Boolean);
    const bin = dirs.find(dir => existsSync(path.join(dir, 'swiftc.exe')));
    if (!bin) {
      if (required) throw Error('Install Swift for Windows 6.4.3 to package the ScreenAI worker.');
      console.warn('Swift compiler unavailable. This development build will use the ScreenAI DLL.');
      // A stale protocol or metadata must never be used with new Rust sources.
      await fs.rm(path.join(output, binary), {force: true});
      return;
    }
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-screenai-build-'));
    try {
      const options = {cwd: source, stdio: 'inherit', windowsHide: true};
      const header = await fs.readFile(path.join(source, 'Lite.h'), 'utf8');
      const names = [...header.matchAll(/(TfLite\w+)\(/g)].map(match => match[1]);
      const def = path.join(tmp, 'Lite.def'), lib = path.join(tmp, 'Lite.lib');
      await fs.writeFile(def, ['LIBRARY chrome_screen_ai.dll', 'EXPORTS', ...names, ''].join('\n'));
      execFileSync(path.join(bin, 'lld-link.exe'), ['/lib', '/machine:x64', '/def:' + def, '/out:' + lib], options);
      const sdk = process.env.SDKROOT ? ['-sdk', process.env.SDKROOT] : [];
      execFileSync(path.join(bin, 'swiftc.exe'), [...sdk, '-O', '-whole-module-optimization',
        '-import-objc-header', 'Lite.h', ...swift, lib, '-o', path.join(tmp, binary)], options);
      const rtl = dirs.find(dir => existsSync(path.join(dir, 'swiftCore.dll')) && existsSync(path.join(dir, 'Foundation.dll')));
      if (!rtl) throw Error('The Swift for Windows runtime must be on PATH.');
      await fs.mkdir(path.join(output, 'metadata'), {recursive: true});
      for (const name of runtime) {
        const from = [rtl, path.join(process.env.SystemRoot, 'System32')].find(dir => existsSync(path.join(dir, name)));
        if (!from) throw Error('Missing Swift runtime dependency: ' + name);
        await fs.copyFile(path.join(from, name), path.join(output, name));
      }
      for (const name of [...licenses, 'UPSTREAM.md', ...metadata.map(n => 'metadata/' + n)]) {
        await fs.copyFile(path.join(source, name), path.join(output, name));
      }
      await fs.copyFile(path.join(source, 'MacPopup/LICENSE'), path.join(output, 'LICENSE.MacPopup'));
      await fs.copyFile(path.join(tmp, binary), path.join(output, binary));
      await verifyScreenAIWorker(output);
      await fs.writeFile(marker, digest);
    } finally {
      await fs.rm(tmp, {recursive: true, force: true});
    }
  }
  if (destination) {
    await fs.mkdir(path.join(destination, 'metadata'), {recursive: true});
    for (const name of files) await fs.copyFile(path.join(output, name), path.join(destination, name));
    await verifyScreenAIWorker(destination);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildScreenAI();
}
