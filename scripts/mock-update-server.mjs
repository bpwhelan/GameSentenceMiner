#!/usr/bin/env node
/**
 * Lightweight local mock update server for sanity-checking the real Rust
 * Tauri updater pipeline (manifest check -> throttled download -> minisign
 * verification -> temp-file staging -> Restart to Update handoff).
 *
 * Uses zero extra dependencies; all artifacts live in OS temp dir.
 * Only works with debug builds (GSM_DEV_UPDATE_ENDPOINT / GSM_DEV_UPDATE_PUBKEY
 * are compiled out of release builds).
 *
 * Usage:
 *   node scripts/mock-update-server.mjs [options]
 *
 * Options:
 *   --launch            Launch dev GSM automatically with the mock env vars
 *   --version=2099.1.0  Advertised update version (default: 2099.1.0)
 *   --size-mb=24        Padded payload size in MB (default: 24)
 *   --speed-mbps=6      Simulated download speed in MB/s (default: 6)
 *   --fail-download     Drop the download halfway to test error/retry UX
 *   --bad-sig           Serve a corrupted signature to test verification failure
 *   --port=0            Bind to a specific localhost port (default: random)
 *   --self-test         Generate, sign, verify, and serve once, then exit 0
 *   --smoke             Test interrupted, retried and repeated downloads in an isolated debug desktop
 */

import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {verifyNativeFile} from './verify-native-signature.mjs';
import {nativeExecutable} from './native-paths.mjs';
import {runNativeSmokeProcess} from './run-native-smoke-process.mjs';

const root = path.resolve(import.meta.dirname, '..');
const tauriCli = path.join(root, 'node_modules/@tauri-apps/cli/tauri.js');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const prefix = `--${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};

const version = option('version', '2099.1.0');
const sizeMb = Math.max(1, Number(option('size-mb', '24')) || 24);
const speedMbps = Math.max(0.5, Number(option('speed-mbps', '6')) || 6);
const port = Number(option('port', '0')) || 0;
const failDownload = flag('fail-download');
const badSig = flag('bad-sig');
const shouldLaunch = flag('launch');
const selfTest = flag('self-test');
const smoke = flag('smoke');
if (smoke && (badSig || failDownload || shouldLaunch || selfTest)) {
  throw Error('--smoke runs its own failure and retry sequence. Use it without other modes.');
}

const workDir = smoke ? await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-update-test-'))
  : path.join(os.tmpdir(), 'gsm-mock-updater');

function run(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...options,
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${commandArgs.join(' ')} failed (${code}): ${stderr.trim()}`));
    });
  });
}

async function ensureSigningKeys() {
  const keyPath = path.join(workDir, 'mock.key');
  const pubPath = `${keyPath}.pub`;
  const hasKey = await fs.access(keyPath).then(() => true, () => false);
  const hasPub = await fs.access(pubPath).then(() => true, () => false);
  if (!hasKey || !hasPub) {
    await run(process.execPath, [tauriCli, 'signer', 'generate', '--ci', '-f', '-p', '', '-w', keyPath]);
  }
  const pubkey = (await fs.readFile(pubPath, 'utf8')).trim();
  return {keyPath, pubkey};
}

async function buildMockInstallerExe(targetPath) {
  if (process.platform !== 'win32') {
    throw new Error('Mock installer stub currently targets Windows (.exe).');
  }
  const srcPath = path.join(workDir, 'mock_installer.rs');
  const rawExePath = path.join(workDir, 'mock_installer_raw.exe');
  const rustSource = `
#![windows_subsystem = "windows"]
#[link(name = "user32")]
extern "system" {
    fn MessageBoxW(hwnd: *mut core::ffi::c_void, text: *const u16, caption: *const u16, utype: u32) -> i32;
}
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let msg = format!(
        "Mock GSM Update installer ran successfully!\\n\\nUpdater passed args:\\n{}\\n\\nNo files were modified.",
        if args.is_empty() { "(none)".to_string() } else { args.join(" ") }
    );
    let text = wide(&msg);
    let title = wide("GSM Mock Updater");
    unsafe { MessageBoxW(core::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x40); }
}
`;
  await fs.writeFile(srcPath, rustSource, 'utf8');
  await run('rustc', ['-O', srcPath, '-o', rawExePath]);

  const rawBytes = await fs.readFile(rawExePath);
  const targetBytes = Math.max(rawBytes.length, Math.round(sizeMb * 1024 * 1024));
  const padded = Buffer.alloc(targetBytes, 0);
  rawBytes.copy(padded, 0);
  await fs.writeFile(targetPath, padded);
  return padded;
}

await fs.mkdir(workDir, {recursive: true});
const {keyPath, pubkey} = await ensureSigningKeys();

const assetName = `GSM_${version}_x64-setup.exe`;
const assetPath = path.join(workDir, assetName);
const payload = await buildMockInstallerExe(assetPath);

await run(process.execPath, [
  tauriCli,
  'signer',
  'sign',
  '-f',
  keyPath,
  '-p',
  '',
  '--app-version',
  version,
  assetPath,
]);
const realSignature = (await fs.readFile(`${assetPath}.sig`, 'utf8')).trim();
await verifyNativeFile(assetPath, realSignature, pubkey, version);

const servedSignature = badSig
  ? realSignature.slice(0, -4) + (realSignature.endsWith('AAAA') ? 'BBBB' : 'AAAA')
  : realSignature;

let activePort = 0;
let downloads = 0;
const server = http.createServer(async (req, res) => {
  const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  if (urlPath === '/tauri-latest.json') {
    const manifest = {
      version,
      notes: `Mock update v${version} served locally for updater sanity testing.`,
      pub_date: new Date().toISOString(),
      platforms: {
        'windows-x86_64': {
          signature: servedSignature,
          url: `http://127.0.0.1:${activePort}/${assetName}`,
        },
        'windows-x86_64-nsis': {
          signature: servedSignature,
          url: `http://127.0.0.1:${activePort}/${assetName}`,
        },
      },
    };
    console.log(`[mock-updater] GET /tauri-latest.json -> v${version}`);
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(manifest, null, 2));
    return;
  }

  if (urlPath === `/${assetName}`) {
    downloads++;
    const interrupted = failDownload || (smoke && downloads === 1);
    console.log(
      `[mock-updater] GET /${assetName} (${(payload.length / (1024 * 1024)).toFixed(1)} MB at ~${speedMbps} MB/s${interrupted ? ', will drop at 50%' : ''})`,
    );
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(payload.length),
    });

    const chunkSize = 256 * 1024;
    const delayMs = Math.max(10, Math.round((chunkSize / (speedMbps * 1024 * 1024)) * 1000));
    const cutoff = interrupted ? Math.floor(payload.length / 2) : payload.length;

    for (let offset = 0; offset < cutoff; offset += chunkSize) {
      if (res.destroyed) return;
      const end = Math.min(offset + chunkSize, cutoff);
      res.write(payload.subarray(offset, end));
      await delay(delayMs);
    }

    if (interrupted) {
      console.log('[mock-updater] Dropping download connection.');
      res.destroy(new Error('Simulated network drop'));
      return;
    }
    res.end();
    console.log('[mock-updater] Download completed.');
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
activePort = server.address().port;
const endpoint = `http://127.0.0.1:${activePort}/tauri-latest.json`;

if (smoke) {
  const profile = path.join(workDir, 'profile');
  try {
    await fs.mkdir(profile);
    const result = await runNativeSmokeProcess(nativeExecutable(), root, {
      ...process.env, GSM_APP_ROOT: root, GSM_PROFILE_DIR: profile, GSM_SHARED_DATA_DIR: profile,
      GSM_DEV_UPDATE_ENDPOINT: endpoint, GSM_DEV_UPDATE_PUBKEY: pubkey,
      GSM_SMOKE_TEST: '1', GSM_SMOKE_SUITE: 'updater', GSM_TEST_RESULT: path.join(profile, 'result.json'),
    }, 'updater', 'retry');
    if (downloads !== 2 || result.detail.version !== version || result.detail.bytes !== payload.length) {
      throw Error(`Unexpected updater result after ${downloads} downloads: ${JSON.stringify(result)}`);
    }
    console.log('[mock-updater] Interrupted download, retry, verification and repeat request passed.');
  } finally {
    server.close();
  }
  await fs.rm(workDir, {recursive: true, force: true, maxRetries: 3});
  process.exit(0);
}

if (selfTest) {
  const response = await fetch(endpoint);
  const manifest = await response.json();
  if (manifest.version !== version || !manifest.platforms['windows-x86_64-nsis']?.signature) {
    throw new Error('Self-test manifest check failed.');
  }
  console.log(`[mock-updater] Self-test passed: signed v${version} (${(payload.length / (1024 * 1024)).toFixed(1)} MB) verified.`);
  server.close();
  process.exit(0);
}

console.log('');
console.log('=== GSM Local Mock Update Server ===');
console.log(`Version:   v${version}${badSig ? ' (CORRUPTED SIGNATURE)' : ''}${failDownload ? ' (DROP AT 50%)' : ''}`);
console.log(`Payload:   ${(payload.length / (1024 * 1024)).toFixed(1)} MB @ ~${speedMbps} MB/s`);
console.log(`Endpoint:  ${endpoint}`);
console.log('');

if (shouldLaunch) {
  console.log('Launching dev GSM with mock updater env vars...');
  console.log('(Close any running GSM instance first if single-instance redirects.)');
  const child = spawn(process.execPath, [path.join(root, 'scripts/start-tauri.mjs')], {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      GSM_DEV_UPDATE_ENDPOINT: endpoint,
      GSM_DEV_UPDATE_PUBKEY: pubkey,
    },
  });
  child.on('exit', (code) => {
    console.log(`[mock-updater] GSM exited with code ${code ?? 0}. Server stays up for relaunches; press Ctrl+C to stop.`);
  });
} else {
  console.log('Run GSM in another PowerShell terminal (close any running GSM first):');
  console.log(`  $env:GSM_DEV_UPDATE_ENDPOINT="${endpoint}"`);
  console.log(`  $env:GSM_DEV_UPDATE_PUBKEY="${pubkey}"`);
  console.log('  node scripts/start-tauri.mjs');
  console.log('');
  console.log('Or re-run this script with --launch to start GSM automatically.');
  console.log('Press Ctrl+C to stop the mock server.');
}
