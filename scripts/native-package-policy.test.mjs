import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditNativePackage, includeSource, pruneDependencies, stageChangelog } from './native-package-policy.mjs';

test('includeSource excludes Node runtime, JS backend, build caches, sourcemaps, tests, and unrequested platform binaries', () => {
  assert.equal(includeSource('dist/renderer/index.html'), true);
  assert.equal(includeSource('assets/scripts/legacy_dictionary_export.py'), false);
  assert.equal(includeSource('GameSentenceMiner/gsm.py'), false);
  assert.equal(includeSource('resources/web/static/worker.py'), false);
  for (const name of ['pyproject.toml', 'uv.lock', '.python-version', 'assets/qt/qt-host.json', 'assets/qt/backend.whl', 'electron-src/assets/qt/qt-host.json']) {
    assert.equal(includeSource(name), false, name);
  }
  assert.equal(includeSource('resources/assets/vocr/small-faithful.onnx'), false);
  assert.equal(includeSource('resources/assets/vocr/manifest.json'), true);
  assert.equal(includeSource('assets/gsm_cute.ico'), false);
  assert.equal(includeSource('assets/gsm.ico'), true);
  assert.equal(includeSource('GSM_Overlay/yomitan/fonts/NotoSansJP-Regular.ttf'), false);
  assert.equal(includeSource('GSM_Overlay/hachidori/SOURCE.json'), true);
  assert.equal(includeSource('runtime/node.exe'), false);
  assert.equal(includeSource('runtime/node'), false);
  assert.equal(includeSource('node_modules/ws/index.js'), false);
  assert.equal(includeSource('desktop-runtime/service.mjs'), false);
  assert.equal(includeSource('desktop-runtime/tests/native-smoke.mjs'), false);
  assert.equal(includeSource('dist/main/main.js'), false);
  assert.equal(includeSource('dist/shared/constants.js'), false);
  assert.equal(includeSource('dist/main/main.js.map'), false);
  assert.equal(includeSource('dist/main/preload.d.ts'), false);
  assert.equal(includeSource('GameSentenceMiner/__pycache__/gsm.cpython-311.pyc'), false);
  assert.equal(includeSource('GSM_Overlay/input_server/target/release/gsm_overlay_server.exe'), false);
  assert.equal(includeSource('GSM_Overlay/integrations/yomitan/js/app/frontend.js'), false);
  assert.equal(includeSource('GSM_Overlay/integrations/jiten-reader/gsm-settings-bridge.js'), false);
  assert.equal(includeSource('GSM_Overlay/jiten.reader/js/gsm-settings-bridge.js'), true);
  assert.equal(includeSource('GSM_Overlay/yomitan/js/app/frontend.js'), true);
  assert.equal(includeSource('GSM_Overlay/yomitan/js/app/frontend.upstream.js'), true);
  assert.equal(includeSource('GSM_Overlay/yomitan/test/dictionary.test.js'), false);
  assert.equal(includeSource('GSM_Overlay/out/gsm_overlay-win32-x64/gsm_overlay.exe'), false);
});

test('excludes unused legacy resources, duplicate icon copies, and overlay developer docs while keeping runtime assets', () => {
  for (const excluded of [
    'resources/assets/old icon',
    'resources/assets/old icon/icon.png',
    'electron-src/assets/old icon/icon.png',
    'assets/old icon/icon.png',
    'resources/assets/qt_themes.json',
    'resources/assets/anki_confirmation_example.png',
    'resources/assets/pickaxe.png',
    'resources/assets/icon.png',
    'resources/assets/icon32.png',
    'resources/assets/icon64.png',
    'resources/assets/icon128.png',
    'resources/assets/icon256.png',
    'resources/assets/icon512.png',
    'electron-src/assets/icon.png',
    'electron-src/assets/icon512.png',
    'assets/icon.png',
    'assets/icon256.png',
    'assets/star-history.svg',
    'assets/original.ico',
    'electron-src/assets/original.ico',
    'assets/gsm-paused-test.ico',
    'electron-src/assets/gsm-paused-test.ico',
    'GSM_Overlay/README.md',
    'GSM_Overlay/HACHIDORI_BRIDGE.md',
    'GSM_Overlay/JITEN_REQUESTS.md',
    'GSM_Overlay/OWOTAN.md',
    'GSM_Overlay/yomitan_update_instructions.md',
    'GSM_Overlay/yomitan_update_prompt.md',
    'GSM_Overlay/Node.gitignore',
    'GSM_Overlay/.gitignore',
    'GSM_Overlay/.npmrc',
    'GSM_Overlay/integrations/hachidori',
    'GSM_Overlay/integrations/hachidori/bridge.js',
    'GSM_Overlay/locales/en.json',
    'GSM_Overlay/locales/ja.json',
  ]) {
    assert.equal(includeSource(excluded), false, excluded);
  }

  for (const included of [
    'assets/gsm.png',
    'assets/gsm.ico',
    'electron-src/assets/gsm.png',
    'electron-src/assets/gsm-loading.png',
    'electron-src/assets/gsm-ready.ico',
    'electron-src/assets/gsm-paused.ico',
    'electron-src/assets/gsm-recording.png',
    'resources/assets/obs-release-policy.json',
    'resources/assets/fireredvad/fireredvad_vad.onnx',
    'resources/assets/silero/silero_vad_v6.onnx',
    'GSM_Overlay/overlay.ico',
    'GSM_Overlay/overlay-24.png',
    'GSM_Overlay/locales/bundle.js',
    'GSM_Overlay/third_party/jiten-parser/README.md',
    'GSM_Overlay/hachidori/gsm/bridge.js',
    'GSM_Overlay/hachidori/assets/ATTRIBUTION.md',
    'GSM_Overlay/yomitan/images/icon32.png',
  ]) {
    assert.equal(includeSource(included), true, included);
  }
});

test('auditNativePackage rejects leaked legacy resources and duplicate icons in staged output', async t => {
  for (const leaked of [
    'resources/assets/old icon/icon.png',
    'resources/assets/qt_themes.json',
    'resources/assets/pickaxe.png',
    'assets/icon.png',
    'assets/star-history.svg',
    'assets/gsm-paused-test.ico',
    'assets/original.ico',
    'GSM_Overlay/README.md',
    'GSM_Overlay/locales/en.json',
  ]) {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-pkg-legacy-'));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const target = path.join(temp, leaked);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, 'leaked');
    await assert.rejects(
      () => auditNativePackage(temp, { platform: 'win32', arch: 'x64' }),
      /Forbidden artifact/,
      leaked,
    );
  }
});

test('excludes MeCab and runtime Sudachi dictionaries on every platform', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const file of ['sys.dic', 'user_dic.dic', 'matrix.bin', 'mecab.exe', 'libmecab.dll', 'mecab.lin', 'libmecab.so.1', 'mecab.mac', 'libmecab.2.dylib']) {
      assert.equal(includeSource('GameSentenceMiner/mecab/support/' + file, platform), false);
    }
    assert.equal(includeSource('GSM_Overlay/input_server/mecab_bridge.py', platform), false);
    assert.equal(includeSource('GameSentenceMiner/sudachi/system_small.dic', platform), false);
  }
});

test('Agent / Frida runtime is downloaded, while its pinned metadata is packaged', () => {
  assert.equal(includeSource('native/agent-runtime.json'), true);
  for (const name of ['native/gsm-agent/gsm-agent-host.exe', 'native/gsm-agent/gsm-agent-host', 'assets/gsm-agent-runtime-win32-x64.zip']) {
    assert.equal(includeSource(name), false, name);
  }
});

test('requires the offline runtime only for previews and limits Windows resources independently', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-resource-budget-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const preview = {platform: 'win32', portablePreview: true};
  const shipping = {platform: 'win32', portablePreview: false};
  await fs.mkdir(path.join(root, 'native'));
  await assert.rejects(auditNativePackage(root, preview), /Missing offline Agent/);
  await fs.writeFile(path.join(root, 'native/agent-runtime.zip'), 'preview payload');
  await assert.rejects(auditNativePackage(root, shipping), /shipping build/);
  await auditNativePackage(root, preview);
  const extra = path.join(root, 'extra.bin');
  await fs.writeFile(extra, '');
  await fs.truncate(extra, 112 * 1024 ** 2 + 1);
  await assert.rejects(auditNativePackage(root, preview), /112 MiB budget/);
});

test('pruneDependencies removes any lingering Node or JS runtime directories and auditNativePackage enforces pure-Rust packaging', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-pkg-policy-'));
  try {
    await fs.mkdir(path.join(temp, 'dist/renderer'), { recursive: true });
    await fs.writeFile(path.join(temp, 'dist/renderer/index.html'), '<html></html>');
    await fs.mkdir(path.join(temp, 'assets/scripts'), { recursive: true });
    await fs.writeFile(path.join(temp, 'assets/scripts/fixture.json'), '{}');
    await fs.mkdir(path.join(temp, 'runtime'), { recursive: true });
    await fs.writeFile(path.join(temp, 'runtime/node.exe'), 'binary');
    await fs.mkdir(path.join(temp, 'node_modules/ws'), { recursive: true });
    await fs.writeFile(path.join(temp, 'node_modules/ws/index.js'), 'module.exports={}');
    await fs.mkdir(path.join(temp, 'desktop-runtime'), { recursive: true });
    await fs.writeFile(path.join(temp, 'desktop-runtime/service.mjs'), 'export default {}');
    await fs.mkdir(path.join(temp, 'dist/main'), { recursive: true });
    await fs.writeFile(path.join(temp, 'dist/main/main.js'), 'console.log(1)');

    await assert.rejects(
      () => auditNativePackage(temp, { platform: 'win32', arch: 'x64' }),
      /Forbidden/
    );

    await pruneDependencies(temp);
    const report = await auditNativePackage(temp, { platform: 'win32', arch: 'x64' });
    assert.ok(report.totalMiB < 1);
    assert.equal(report.fileCount, 2);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});

test('packages only current release notes and referenced media, including for prerelease builds', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-package-policy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), target = path.join(root, 'target');
  await fs.mkdir(path.join(source, 'releases'), { recursive: true });
  await fs.mkdir(path.join(source, 'images', '1.0.0'), { recursive: true });
  await fs.mkdir(path.join(source, 'images', '2.0.0'), { recursive: true });
  await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({ releases: [{ version: '1.0.0', file: 'releases/1.0.0.md' }, { version: '2.0.0', file: 'releases/2.0.0.md' }] }));
  await fs.writeFile(path.join(source, 'releases/1.0.0.md'), '# Old notes\n![Old](1.0.0/movie.avif)');
  await fs.appendFile(path.join(source, 'releases/1.0.0.md'), '\n![Static](1.0.0/screenshot.png)');
  await fs.writeFile(path.join(source, 'releases/2.0.0.md'), '# Current notes\n![Current](2.0.0/image.png)');
  await fs.writeFile(path.join(source, 'images/1.0.0/movie.avif'), 'old media');
  await fs.writeFile(path.join(source, 'images/1.0.0/screenshot.png'), 'old screenshot');
  await fs.writeFile(path.join(source, 'images/2.0.0/image.png'), 'current media');
  await stageChangelog(source, target, '2.0.0-beta.1');
  assert.equal(await fs.readFile(path.join(target, 'releases/2.0.0.md'), 'utf8'), '# Current notes\n![Current](2.0.0/image.png)');
  assert.deepEqual(await fs.readdir(path.join(target, 'releases')), ['2.0.0.md']);
  assert.deepEqual(await fs.readdir(path.join(target, 'images')), ['2.0.0']);
  assert.equal(await fs.readFile(path.join(target, 'images/2.0.0/image.png'), 'utf8'), 'current media');
  await assert.rejects(fs.access(path.join(target, 'images/1.0.0/screenshot.png')));
  await assert.rejects(fs.access(path.join(target, 'images/1.0.0/movie.avif')));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(target, 'manifest.json'))).releases, [{ version: '2.0.0', file: 'releases/2.0.0.md' }]);
  assert.equal(JSON.parse(await fs.readFile(path.join(source, 'manifest.json'))).releases.length, 2);
});
