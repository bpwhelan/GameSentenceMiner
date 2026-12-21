import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ONNXRUNTIME_VERSION,
  TARGETS,
  onnxRuntimeFilename,
  onnxRuntimeTarget,
  verifyOnnxRuntime,
} from './prepare-onnxruntime.mjs';

test('maps every shipping desktop platform to a pinned dynamic ONNX Runtime target', () => {
  for (const [platform, arch, expectedFilename] of [
    ['win32', 'x64', 'gsm_onnxruntime.dll'],
    ['win32', 'arm64', 'gsm_onnxruntime.dll'],
    ['linux', 'x64', 'libonnxruntime.so'],
    ['linux', 'arm64', 'libonnxruntime.so'],
    ['darwin', 'arm64', `libonnxruntime.${ONNXRUNTIME_VERSION}.dylib`],
    ['darwin', 'x64', `libonnxruntime.${ONNXRUNTIME_VERSION}.dylib`],
  ]) {
    const target = onnxRuntimeTarget(platform, arch);
    assert.equal(onnxRuntimeFilename(platform, arch), expectedFilename);
    assert.match(target.sha256, /^[a-f0-9]{64}$/);
  }
  assert.throws(() => onnxRuntimeTarget('freebsd', 'x64'), /Unsupported ONNX Runtime platform/);
});

test('Windows library name stays distinct from Snipping Tool OneOCR onnxruntime.dll', () => {
  assert.notEqual(TARGETS['win32-x64'].filename.toLowerCase(), 'onnxruntime.dll');
  assert.notEqual(TARGETS['win32-arm64'].filename.toLowerCase(), 'onnxruntime.dll');
});

test('verifyOnnxRuntime rejects missing or tampered runtime files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-ort-test-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  await assert.rejects(
    verifyOnnxRuntime(dir, {platform: 'win32', arch: 'x64'}),
    /Invalid or missing ONNX Runtime/,
  );
  await fs.writeFile(path.join(dir, 'LICENSE'), 'tampered');
  await fs.writeFile(path.join(dir, 'ThirdPartyNotices.txt'), 'tampered');
  await fs.writeFile(path.join(dir, 'gsm_onnxruntime.dll'), 'tampered');
  await assert.rejects(
    verifyOnnxRuntime(dir, {platform: 'win32', arch: 'x64'}),
    /Invalid or missing ONNX Runtime/,
  );
});
