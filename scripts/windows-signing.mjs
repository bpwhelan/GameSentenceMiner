import {execFileSync} from 'node:child_process';
import {hash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {root, windowsHelpers} from './native-paths.mjs';
import {packageAgentRuntime, verifyAgentRuntimeArchive} from './package-agent-runtime.mjs';

const stage = path.join(root, 'build/native-desktop');
const app = path.join(stage, 'app');
const signing = path.join(stage, 'signpath');
const unsigned = path.join(signing, 'unsigned');
const signed = path.join(signing, 'signed');
const output = path.join(root, 'dist/native-release/win32-x64');
const onnx = 'native/onnxruntime/gsm_onnxruntime.dll';
export const signPathTarget = path.join(signing, 'target');

async function filesIn(directory) {
  const files = [];
  for (const entry of await fs.readdir(directory, {recursive: true, withFileTypes: true})) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw Error(`Unexpected link or special file in ${directory}: ${entry.name}`);
    files.push(path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  }
  return files;
}

function checkFiles(files, expected, label) {
  const missing = expected.filter(file => !files.includes(file));
  const extra = files.filter(file => !expected.includes(file));
  if (missing.length || extra.length) {
    throw Error(`${label} mismatch. Missing: ${missing.join(', ')}. Unexpected: ${extra.join(', ')}`);
  }
}

export async function componentPaths(directory) {
  const helpers = await windowsHelpers(directory, 'x64');
  const binaries = (await filesIn(directory)).filter(file => /\.(exe|dll)$/i.test(file));
  checkFiles(binaries, [...Object.values(helpers), onnx], 'Windows executable inventory');
  return helpers;
}

export async function checkComponents(directory, helpers) {
  checkFiles(await filesIn(directory), [
    'gsm-desktop.exe', 'gsm-handoff.exe', 'gsm-agent-host.exe', 'uninstall.exe', ...Object.keys(helpers),
  ], 'SignPath components');
}

function checkWindowsFiles(operation, directory, version) {
  execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(root, 'scripts/windows-signing.ps1'),
    operation, directory, version], {stdio: 'inherit', windowsHide: true});
}

// Only the temporary nsisconf.nsh receives this directive. NSIS generates a
// complete uninstaller during the first pass, then embeds the returned file
// during the second. An unsuccessful copy must fail makensis.
export function uninstallerHook(capture) {
  return capture
    ? `!uninstfinalize 'copy /Y "%1" "$%GSM_UNINSTALLER%"' = 0`
    : `!uninstfinalize 'copy /Y "$%GSM_UNINSTALLER%" "%1"' = 0`;
}

export async function prepareComponents(release, version) {
  // Never stamp a Cargo hard link or a file in a shared helper cache.
  const helpers = await componentPaths(app);
  await fs.mkdir(signing, {recursive: true});
  await fs.mkdir(unsigned);
  const sources = {
    'gsm-desktop.exe': path.join(release, 'gsm-desktop.exe'),
    'gsm-handoff.exe': path.join(release, 'gsm-handoff.exe'),
    'gsm-agent-host.exe': process.env.GSM_PREBUILT_AGENT_HOST || path.join(release, 'gsm-agent-host.exe'),
  };
  const manifest = JSON.parse(await fs.readFile(path.join(app, 'native/agent-runtime.json')));
  await assertHash(sources['gsm-agent-host.exe'], manifest.files.find(file => file.path === 'gsm-agent-host.exe')?.sha256);
  for (const [name, relative] of Object.entries(helpers)) sources[name] = path.join(app, relative);
  for (const [name, source] of Object.entries(sources)) {
    const destination = path.join(unsigned, name);
    await fs.mkdir(path.dirname(destination), {recursive: true});
    await fs.copyFile(source, destination);
  }
  checkWindowsFiles('Prepare', unsigned, version);
  return path.join(unsigned, 'uninstall.exe');
}

export async function checkPreparedComponents(version) {
  await checkComponents(unsigned, await componentPaths(app));
  checkWindowsFiles('Metadata', path.join(unsigned, 'uninstall.exe'), version);
}

export async function restoreComponents(version, sample) {
  const source = sample ? unsigned : signed;
  const helpers = await componentPaths(app);
  await checkComponents(source, helpers);
  checkWindowsFiles(sample ? 'Metadata' : 'Verify', source, version);
  // Use a separate Tauri output directory so Cargo cannot rebuild or cache a
  // signed executable and a failed bundle cannot collect the first installer.
  const release = path.join(signPathTarget, 'release');
  await fs.mkdir(release, {recursive: true});
  await fs.copyFile(path.join(source, 'gsm-desktop.exe'), path.join(release, 'gsm-desktop.exe'));
  for (const [name, relative] of Object.entries(helpers)) {
    await fs.copyFile(path.join(source, name), path.join(app, relative));
  }
  const {manifest} = await packageAgentRuntime({
    executable: path.join(source, 'gsm-agent-host.exe'), output: path.join(stage, 'agent-runtime'), version,
  });
  await fs.writeFile(path.join(app, 'native/agent-runtime.json'), JSON.stringify(manifest, null, 2));
  return {
    CARGO_TARGET_DIR: signPathTarget,
    GSM_HANDOFF_HELPER: path.join(source, 'gsm-handoff.exe'),
    GSM_UNINSTALLER: path.join(source, 'uninstall.exe'),
  };
}

async function assertHash(filename, expected) {
  if (hash('sha256', await fs.readFile(filename)) !== expected) throw Error(`Unexpected bytes in ${filename}`);
}

export async function compareFiles(directory, sources) {
  for (const [relative, source] of Object.entries(sources)) {
    const file = path.join(directory, relative);
    if (!(await fs.readFile(source)).equals(await fs.readFile(file))) {
      throw Error(`Packaged file differs from its verified input: ${file}`);
    }
  }
}

async function checkArchive(archive, sources) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-release-check-'));
  try {
    execFileSync('7z', ['x', '-y', `-o${temp}`, archive, ...Object.keys(sources).map(file => path.normalize(file))],
      {windowsHide: true, stdio: 'inherit'});
    await compareFiles(temp, sources);
  } finally {
    await fs.rm(temp, {recursive: true, force: true});
  }
}

async function verifyDistribution(version, mode) {
  const source = mode === 'sample' ? unsigned : signed;
  const helpers = await componentPaths(app);
  await checkComponents(source, helpers);
  const common = {
    [`app/${onnx}`]: path.join(app, onnx),
    'app/native/agent-runtime.json': path.join(app, 'native/agent-runtime.json'),
  };
  for (const [name, relative] of Object.entries(helpers)) common[`app/${relative}`] = path.join(source, name);
  const desktop = path.join(source, 'gsm-desktop.exe');
  const installer = {...common, 'gsm-desktop.exe': desktop, 'uninstall.exe': path.join(source, 'uninstall.exe')};
  if (mode === 'installed') {
    await compareFiles(path.join(process.env.LOCALAPPDATA, 'GameSentenceMiner'), installer);
    console.log('Verified installed Windows application and uninstaller against SignPath output.');
    return;
  }
  const name = `GameSentenceMiner-Setup-${version}.exe`;
  const destination = path.join(output, name);
  const final = mode === 'verify';
  const setup = final ? path.join(signing, 'installer', name) : destination;
  checkWindowsFiles(final ? 'Verify' : 'Metadata', setup, version);
  await checkArchive(setup, {...installer, '$PLUGINSDIR/gsm-handoff.exe': path.join(source, 'gsm-handoff.exe')});
  if (final) {
    await fs.copyFile(setup, destination);
    console.log('Verified signed setup and its embedded Windows components.');
    return;
  }
  await checkArchive(path.join(output, `GameSentenceMiner-${version}-win-unpacked.zip`),
    {...common, 'GameSentenceMiner.exe': desktop});
  const manifest = JSON.parse(await fs.readFile(common['app/native/agent-runtime.json']));
  const archive = path.join(output, path.basename(new URL(manifest.archive.url).pathname));
  await verifyAgentRuntimeArchive(manifest, archive);
  await assertHash(path.join(source, 'gsm-agent-host.exe'), manifest.files.find(file => file.path === 'gsm-agent-host.exe')?.sha256);
  await checkArchive(archive, {'gsm-agent-host.exe': path.join(source, 'gsm-agent-host.exe')});
  console.log('Verified NSIS, portable ZIP and Agent archive against the Windows components.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['preflight', 'verify', 'installed', 'sample'].includes(mode)) throw Error('Expected preflight, verify, installed or sample');
  if (mode === 'sample' && process.env.SIGN_WINDOWS === 'true') throw Error('Refusing unsigned verification for a signed build');
  const {version} = JSON.parse(await fs.readFile(path.join(root, 'package.json')));
  await verifyDistribution(version, mode);
}
