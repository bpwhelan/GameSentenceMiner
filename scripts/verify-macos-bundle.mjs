import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {macSidecars} from './native-paths.mjs';

const bundle = path.resolve(process.argv[2]);
const contents = path.join(bundle, 'Contents');
const plist = path.join(contents, 'Info.plist');
const bin = path.join(contents, 'MacOS');
const env = {...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin'};
for (const key of Object.keys(env)) if (key.startsWith('DYLD_')) delete env[key];
const run = (program, args, options = {}) =>
  execFileSync(program, args, {env, encoding: 'utf8', timeout: 60_000, ...options}).trim();
const property = key => run('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', plist]);
const desktop = path.join(bin, property('CFBundleExecutable'));
const arch = {arm64: 'arm64', x64: 'x86_64'}[process.arch];
assert.ok(arch, `Unsupported runner architecture ${process.arch}`);
const minimum = property('LSMinimumSystemVersion');
assert.equal(minimum, '14.0');
assert.ok(property('NSScreenCaptureUsageDescription'));
run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundle]);
const binaries = [desktop, ...macSidecars.map(name => path.join(bin, name))];
const screenAI = path.join(bin, 'gsm-screenai');
binaries.push(path.join(contents, 'Frameworks/libtensorflowlite_c.dylib'));
assert.ok(run('/usr/bin/otool', ['-L', screenAI]).includes('@rpath/libtensorflowlite_c.dylib'));
assert.ok(run('/usr/bin/otool', ['-l', screenAI]).includes('path @executable_path/../Frameworks (offset'));
fs.accessSync(path.join(contents, 'Resources/app/native/screenai/LICENSE.TensorFlowLite'));
if (arch === 'x86_64') {
  const library = 'libonnxruntime.1.24.2.dylib';
  binaries.push(path.join(contents, 'Frameworks', library));
  fs.accessSync(path.join(contents, 'Resources/onnxruntime/ThirdPartyNotices.txt'));
  assert.ok(run('/usr/bin/otool', ['-L', desktop]).includes(`@rpath/${library}`));
  assert.ok(run('/usr/bin/otool', ['-l', desktop]).includes('path @executable_path/../Frameworks (offset'));
}
for (const binary of binaries) {
  fs.accessSync(binary, binary.endsWith('.dylib') ? fs.constants.R_OK : fs.constants.X_OK);
  run('/usr/bin/lipo', [binary, '-verify_arch', arch]);
  run('/usr/bin/codesign', ['--verify', '--strict', binary]);
  const commands = run('/usr/bin/otool', ['-arch', arch, '-l', binary]);
  const target = commands.match(/cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform \S+\s+minos ([\d.]+)/)
    ?? commands.match(/cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([\d.]+)/);
  assert.ok(target, `Missing macOS deployment target in ${binary}`);
  const parts = target[1].split('.').map(Number);
  assert.ok(parts[0] < 14 || (parts[0] === 14 && parts.slice(1).every(n => n === 0)),
    `${binary} requires macOS ${target[1]} but the app advertises ${minimum}`);
  // Homebrew or build-tree install names can work on CI and fail on a clean Mac.
  for (const line of run('/usr/bin/otool', ['-arch', arch, '-L', binary]).split('\n').slice(1)) {
    assert.match(line.trim(), /^(?:@(?:rpath|executable_path|loader_path)\/|\/System\/Library\/|\/usr\/lib\/)/, binary);
  }
}
run(path.join(bin, 'gsm_overlay_server'), ['--version']);
const reply = JSON.parse(run(path.join(bin, 'gsm-replay'), [], {input: '{"id":1,"method":"version"}\n'}));
assert.equal(reply.id, 1);
assert.equal(reply.result?.protocol, 1);
if (process.env.EXPECT_NOTARIZATION === 'true') {
  run('/usr/bin/xcrun', ['stapler', 'validate', bundle]);
  run('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=2', bundle]);
}
console.log(`Verified ${path.basename(bundle)} (${arch}) and its native helpers.`);
