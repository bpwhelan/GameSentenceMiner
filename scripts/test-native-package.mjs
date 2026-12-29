import {existsSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {nativeTargetDirectory} from './native-paths.mjs';
import {
  assertInteractiveSmokeAllowed,
  filterHeadlessScenarios,
  parseNativeSmokeArgs,
} from './native-smoke-guard.mjs';

const root = path.resolve(import.meta.dirname, '..');
const {allowInteractive, headlessOnly, rest: requested} = parseNativeSmokeArgs(process.argv.slice(2));
const installed = requested[0] === '--installed';
if (installed) requested.shift();
const rawScenarios = requested.includes('--all') ? [] : requested.length ? requested :
  ['windows', 'workspace', 'settings', 'yomitan', 'owotan', 'hachidori', 'overlay'];
const scenarios = headlessOnly ? filterHeadlessScenarios(rawScenarios) : rawScenarios;
if (rawScenarios.length > 0) {
  if (scenarios.length === 0) {
    throw new Error('No headless native desktop scenarios matched the requested arguments.');
  }
  assertInteractiveSmokeAllowed(scenarios, {allowInteractive, source: 'test-native-package.mjs'});
} else if (!headlessOnly) {
  // --all runs the complete suite in check-native-desktop.mjs, which includes interactive desktop checks.
  assertInteractiveSmokeAllowed(['windows', 'overlay'], {allowInteractive, source: 'test-native-package.mjs --all'});
}
const releaseDir = installed ? undefined : path.join(await nativeTargetDirectory(), 'release');

// Keep application resources outside the checkout so its dependencies cannot fill
// gaps in a package. macOS also needs the shipped Info.plist and Frameworks layout.
const fixture = installed ? undefined : await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-packaged-check-'));
let executable;
let app;
if (installed) {
  executable = process.env.GSM_NATIVE_TEST_EXECUTABLE;
  app = process.env.GSM_SMOKE_APP_DIR;
  if (!executable || !app) throw Error('Provide the extracted executable and resource directory for --installed.');
  await fs.access(executable);
} else if (process.platform === 'darwin') {
  const config = JSON.parse(await fs.readFile(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
  const name = `${config.productName}.app`;
  const bundle = path.join(fixture, name);
  execFileSync('/usr/bin/ditto', [path.join(releaseDir, 'bundle/macos', name), bundle]);
  const contents = path.join(bundle, 'Contents');
  const binary = execFileSync('/usr/bin/plutil', [
    '-extract', 'CFBundleExecutable', 'raw', '-o', '-', path.join(contents, 'Info.plist'),
  ], {encoding: 'utf8'}).trim();
  executable = path.join(contents, 'MacOS', binary);
  app = path.join(contents, 'Resources', 'app');
} else {
  const binary = process.platform === 'win32' ? 'gsm-desktop.exe' : 'gsm-desktop';
  executable = path.join(fixture, binary);
  await fs.copyFile(path.join(releaseDir, binary), executable);
  if (process.platform === 'win32') {
    for (const entry of await fs.readdir(releaseDir)) {
      if (entry.endsWith('.dll')) await fs.copyFile(path.join(releaseDir, entry), path.join(fixture, entry));
    }
  } else {
    await fs.chmod(executable, 0o755);
  }
  app = path.join(fixture, 'app');
  await fs.cp(path.join(root, 'build/native-desktop/app'), app, {recursive: true});
}
await fs.access(path.join(app, 'dist/renderer/index.html'));
for (const forbidden of ['runtime', 'node_modules', 'desktop-runtime', 'dist/main', 'dist/shared']) {
  if (existsSync(path.join(app, forbidden))) {
    throw Error(`Forbidden Node/JS runtime directory found in staged app: ${forbidden}`);
  }
}

const env = {
  ...process.env,
  ...(allowInteractive ? {GSM_ALLOW_INTERACTIVE_TESTS: '1'} : {}),
  GSM_NATIVE_TEST_EXECUTABLE: executable,
  GSM_SMOKE_APP_DIR: app,
  PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin',
};
for (const name of [
  'GSM_NODE_EXECUTABLE', 'GSM_NATIVE_DEPS', 'GSM_TEST_SERVICE', 'ELECTRON_RUN_AS_NODE', 'NODE_PATH',
  'GSM_SMOKE_RENDERER_DIR', 'VITE_DEV_SERVER_URL', 'GSM_INPUT_SERVER_URL',
]) {
  delete env[name];
}
if (process.platform === 'darwin') delete env.DYLD_LIBRARY_PATH;
console.log('Testing packaged application outside the checkout:', executable);
const testRoot = installed && process.env.GSM_SMOKE_TEST_ROOT || root;
const childArgs = [
  ...(headlessOnly ? ['--headless-only'] : []),
  ...scenarios,
];
execFileSync(process.execPath, [path.join(testRoot, 'scripts/check-native-desktop.mjs'), ...childArgs], {
  cwd: app, env, stdio: 'inherit', windowsHide: true,
});
