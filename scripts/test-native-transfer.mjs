import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {nativeExecutable} from './native-paths.mjs';
import {assertInteractiveSmokeAllowed, parseNativeSmokeArgs} from './native-smoke-guard.mjs';

const {allowInteractive} = parseNativeSmokeArgs(process.argv.slice(2));
assertInteractiveSmokeAllowed(['transfer'], {allowInteractive, source: 'test-native-transfer.mjs'});

const root=path.resolve(import.meta.dirname,'..');
const appRoot = process.env.GSM_SMOKE_APP_DIR || root;
const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-native-transfer-'));
const longPath = process.argv.includes('--long-path');
const overlayMove = process.argv.includes('--overlay-move');
// Many short components keep the Windows 8.3 name above MAX_PATH too.
// Keep tar and the app's cache outside the deep overlay directory.
const fixture = longPath ? path.join(sandbox, '日本語 reader', ...Array(27).fill('subdir01')) : sandbox;
const quota = process.argv.includes('--quota');
const environment={...process.env,GSM_LEGACY_FIXTURE:fixture,GSM_APP_ROOT:appRoot,GSM_PROFILE_DIR:path.join(sandbox,'profile'),GSM_SMOKE_TEST:'1'};
delete environment.GSM_NODE_EXECUTABLE;delete environment.GSM_TEST_SERVICE;delete environment.ELECTRON_RUN_AS_NODE;

async function run(executable,args,env) {
  await new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{cwd:appRoot,env,windowsHide:true,stdio:'inherit'});
    const timer=setTimeout(()=>{child.kill();reject(Error('Dictionary transfer verification timed out'));},quota ? 600000 : 180000);
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('exit',code=>{clearTimeout(timer);code===0?resolve():reject(Error(`Transfer fixture failed (${code})`));});
  });
}

// These snapshots contain the synthetic extension and its original Chromium
// LevelDB, blob and OPFS records from the legacy transfer fixture.
const kind = process.env.GSM_LEGACY_KIND || 'yomitan';
if (!['yomitan', 'hachidori'].includes(kind)) throw Error('Unknown transfer fixture');
const archive = path.join(root, 'scripts', 'fixtures', `transfer-${kind}.tar.gz`);
// Git Bash tar interprets an absolute Windows drive letter as a remote host.
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
await run(tar, ['-xzf', archive, '-C', sandbox], environment);
const profile = path.join(fixture, 'legacy-overlay');
if (longPath) {
  assert.equal(process.platform, 'win32');
  assert.ok(fixture.length > 260);
  await fs.cp(path.join(sandbox, 'legacy-overlay'), profile, {recursive: true});
}
const [id] = await fs.readdir(path.join(profile, 'Local Extension Settings'));
const source = {kind, id, profile, extensionPath: path.join(sandbox, 'extension')};
if (longPath && overlayMove) source.unregisteredCopy = true;
// An installed upgrade moves extension resources. Discovery must recover the
// old Chromium identity from its saved settings, not the new installation path.
const upgraded=path.join(fixture,'upgraded-extension');
await fs.cp(source.extensionPath,upgraded,{recursive:true});
source.extensionPath=upgraded;
await fs.writeFile(path.join(fixture,'fixture.json'),JSON.stringify(source));

async function fingerprints() {
  const records={};
  for(const directory of ['IndexedDB','Local Extension Settings','File System']) {
    const base=path.join(source.profile,directory);
    if(!await fs.stat(base).catch(()=>null))continue;
    for(const relative of await fs.readdir(base,{recursive:true})) {
      const filename=path.join(base,relative);if(!(await fs.stat(filename)).isFile())continue;
      records[directory+'/'+relative]=crypto.createHash('sha256').update(await fs.readFile(filename)).digest('hex');
    }
  }
  return JSON.stringify(records);
}

const browserImport = process.argv.includes('--browser');
if (browserImport) {
  await fs.cp(upgraded, path.join(source.profile, 'Extensions', source.id, '1.0'), {recursive: true});
}
const before=await fingerprints();
const executable=nativeExecutable();
const resume = quota || process.argv.includes('--resume');
if (resume) environment.GSM_PORTABLE_DICTIONARIES = '1';
if (quota) {
  assert.equal(kind, 'yomitan');
  environment.GSM_SMOKE_QUOTA_RECORDS = '1280';
}

// Exercise WebKitGTK's per-origin limit without checking in a large
// dictionary. Reuse a single 1 MiB media file in small transactions.
async function addQuotaDatabase() {
  const transfers = path.join(profile, 'portable-dictionaries', 'transfers');
  const {directory} = JSON.parse(await fs.readFile(path.join(transfers, 'gsm-yomitan.json'), 'utf8'));
  assert.equal(path.dirname(await fs.realpath(directory)), await fs.realpath(transfers));
  const manifestPath = path.join(directory, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const media = crypto.randomBytes(1024 * 1024);
  media[0] = 91;
  const file = 'blobs/' + crypto.createHash('sha256').update(media).digest('hex') + '.bin';
  await fs.writeFile(path.join(directory, file), media);
  const database = 'gsm-quota-fixture', store = 'items';
  const count = Number(environment.GSM_SMOKE_QUOTA_RECORDS);
  manifest.databases.push({name:database, version:1, stores:[
    {name:store, keyPath:null, autoIncrement:false, indexes:[], count},
  ]});
  for (let start=0; start<count; start+=8) {
    const batch = 'batch-' + String(manifest.batches.length).padStart(6, '0') + '.json';
    const entries = Array.from({length:8}, (_, i) => ({key:start+i, value:{$gsm:'binary', kind:'ArrayBuffer', file}}));
    await fs.writeFile(path.join(directory, batch), JSON.stringify(entries), {flag:'wx'});
    manifest.batches.push({database, store, file:batch, count:entries.length});
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
}
const phases = resume ? ['interrupt', 'resume', 'reopen']
  : browserImport ? ['browser-import', 'browser-reopen']
  : overlayMove ? ['overlay-move-import', 'overlay-move-reopen'] : ['import', 'reopen'];
let portableId;
let longPathId;
for(const phase of phases) {
  if (phase === 'reopen') {
    if (longPath && kind === 'yomitan') {
      // Simulate a cleared code cache. The reader must reopen the original
      // IndexedDB and storage.local after rebuilding its extension files.
      const cache = path.join(environment.GSM_PROFILE_DIR, 'WebViewReaders');
      assert.equal(path.dirname(await fs.realpath(cache)), await fs.realpath(environment.GSM_PROFILE_DIR));
      await fs.rename(cache, path.join(environment.GSM_PROFILE_DIR, 'previous-readers'));
    }
    const moved = path.join(fixture, 'moved-extension');
    await fs.cp(source.extensionPath, moved, {recursive: true});
    source.extensionPath = moved;
    await fs.writeFile(path.join(fixture, 'fixture.json'), JSON.stringify(source));
  }
  const resultFile=path.join(fixture,`result-${phase}.json`);
  const phaseEnvironment = {...environment, GSM_SMOKE_PHASE: phase, GSM_TEST_RESULT: resultFile};
  try {
    await run(executable, [], phaseEnvironment);
  } catch (error) {
    const result = await fs.readFile(resultFile, 'utf8').then(JSON.parse).catch(() => null);
    const droppedProbe = 'Timed out waiting for window gsm-transfer-portable-smoke to become ready (WebKit dropped the document probe during navigation)';
    if (process.platform !== 'darwin' || !['import', 'resume', 'reopen'].includes(phase) || result?.error !== droppedProbe) {
      throw error;
    }
    // Migration has finished, but the verifier never reached its first IndexedDB read.
    // Check the same data in a new process without reseeding the import fixture.
    await fs.rename(resultFile, path.join(fixture, 'navigation-failure-' + phase + '.json'));
    console.warn('WebKit dropped the transfer verifier. Reopening the same fixture:', fixture);
    await run(executable, [], {...phaseEnvironment, GSM_SMOKE_PHASE: phase === 'reopen' ? phase : 'verify-import'});
  }
  const result=JSON.parse(await fs.readFile(resultFile,'utf8'));
  if(result.code!==0)throw Error(`Native transfer verification failed: ${result.error||''}`);
  if (longPath) {
    const destination = browserImport ? path.join(fixture, 'browser-import-destination')
      : phase === 'overlay-move-reopen' ? path.join(fixture, 'GameSentenceMiner', 'Overlay') : profile;
    const activeId = result.detail.id;
    longPathId ??= activeId;
    assert.equal(activeId, longPathId, 'The WebView2 dictionary ID changed on restart');
    const database = path.join(destination, 'tauri-webview', 'EBWebView', 'Default', 'IndexedDB',
      `chrome-extension_${activeId}_0.indexeddb.leveldb`);
    assert.ok((await fs.readdir(database)).some(name => name.startsWith('MANIFEST-')),
      'WebView2 did not use the original long profile directory');
  }
  if (quota && phase === 'interrupt') await addQuotaDatabase();
  if (result.detail?.mode === 'portable' && kind === 'yomitan') {
    const id = result.detail.id;
    const local = path.join(profile, 'portable-dictionaries', `${id}-local.json`);
    const settings = JSON.parse(await fs.readFile(local, 'utf8'));
    if (phase === 'reopen') {
      assert.equal(id, portableId, 'Moving a keyless reader changed its storage ID');
      assert.equal(settings.options.enabled, false, 'A repeated transfer replaced new settings');
    } else {
      portableId = id;
      assert.equal(settings.options.language, 'ja');
      assert.equal(settings.options.enabled, true);
      settings.options.enabled = false;
      await fs.writeFile(local, JSON.stringify(settings));
    }
  }
  if (phase === 'import' && kind === 'yomitan' && result.detail?.mode === 'windows-native' && result.detail.id !== id) {
    const nativeProfile = path.join(profile, 'tauri-webview', 'EBWebView', 'Default');
    const oldStore = path.join(nativeProfile, 'IndexedDB', `chrome-extension_${id}_0.indexeddb`);
    for (const directory of [oldStore + '.leveldb', oldStore + '.blob', path.join(nativeProfile, 'Local Extension Settings', id)]) {
      await assert.rejects(fs.stat(directory), {code: 'ENOENT'}, `Unused Electron storage copy at ${directory}`);
    }
  }
}
if(await fingerprints()!==before)throw Error('The legacy source profile changed during transfer');
if (quota) {
  // This test owns its mkdtemp fixture, including the 1.25 GiB IndexedDB.
  assert.equal(path.dirname(await fs.realpath(fixture)), await fs.realpath(os.tmpdir()));
  await fs.rm(fixture, {recursive:true});
  console.log('PASS transfer and reopen above the default WebKitGTK storage quota.');
} else {
  console.log('PASS automatic legacy transfer, settings, native restart persistence, and unchanged source files. Fixture:',fixture);
}
