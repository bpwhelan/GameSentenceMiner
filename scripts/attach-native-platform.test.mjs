import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {mergeNativeUpdates} from './merge-native-updates.mjs';
import {
  mergeElectronMacMetadata,
  mergeTauriManifest,
  validatePlatformArtifacts,
} from './attach-native-platform.mjs';

const REPO = 'bpwhelan/GameSentenceMiner';

function makeMinisignKeypair() {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({type: 'spki', format: 'der'}).subarray(-32);
  const keyId = crypto.randomBytes(8);
  const pubPayload = Buffer.concat([Buffer.from('ED'), keyId, rawPub]);
  const encodedPublicKey = Buffer.from(
    `untrusted comment: minisign public key test\n${pubPayload.toString('base64')}\n`,
    'utf8',
  ).toString('base64');

  function signBuffer(bytes, version) {
    const digest = crypto.createHash('blake2b512').update(bytes).digest();
    const rawSig = crypto.sign(null, digest, privateKey);
    const sigPayload = Buffer.concat([Buffer.from('ED'), keyId, rawSig]);
    const comment = `timestamp:1\tfile:test\tversion:${version}`;
    const globalSig = crypto.sign(null, Buffer.concat([rawSig, Buffer.from(comment)]), privateKey);
    const lines = [
      'untrusted comment: signature from test key',
      sigPayload.toString('base64'),
      `trusted comment: ${comment}`,
      globalSig.toString('base64'),
    ].join('\n');
    return Buffer.from(lines, 'utf8').toString('base64');
  }

  return {encodedPublicKey, signBuffer};
}

async function writePlatformFixture(rootDir, {platform, version, signBuffer}) {
  const dir = path.join(rootDir, `native-release-${platform}`);
  await fs.mkdir(dir, {recursive: true});
  const baseUrl = `https://github.com/${REPO}/releases/download/v${version}`;
  const platforms = {};

  async function addSigned(target, filename, content) {
    const bytes = Buffer.from(content, 'utf8');
    await fs.writeFile(path.join(dir, filename), bytes);
    const sig = signBuffer(bytes, version);
    await fs.writeFile(path.join(dir, `${filename}.sig`), sig);
    platforms[target] = {url: `${baseUrl}/${encodeURIComponent(filename)}`, signature: sig};
  }

  if (platform === 'win32-x64') {
    await addSigned('windows-x86_64', `GameSentenceMiner-Setup-${version}.exe`, 'win-installer');
  } else if (platform === 'linux-x64') {
    await addSigned('linux-x86_64', `GameSentenceMiner-${version}.AppImage`, 'linux-appimage');
    await addSigned('linux-x86_64-deb', `GameSentenceMiner_${version}_amd64.deb`, 'linux-deb');
  } else if (platform === 'darwin-arm64') {
    await addSigned('darwin-aarch64', `GameSentenceMiner-${version}-arm64.app.tar.gz`, 'mac-arm64-tar');
    await fs.writeFile(path.join(dir, `GameSentenceMiner-${version}-arm64.dmg`), 'mac-arm64-dmg');
    await fs.writeFile(path.join(dir, `GameSentenceMiner-${version}-arm64.zip`), 'mac-arm64-zip');
  } else if (platform === 'darwin-x64') {
    await addSigned('darwin-x86_64', `GameSentenceMiner-${version}-x64.app.tar.gz`, 'mac-x64-tar');
    await fs.writeFile(path.join(dir, `GameSentenceMiner-${version}-x64.dmg`), 'mac-x64-dmg');
    await fs.writeFile(path.join(dir, `GameSentenceMiner-${version}-x64.zip`), 'mac-x64-zip');
  }

  const runtimeBytes = Buffer.from(`agent-runtime-${platform}-${version}`, 'utf8');
  const runtimeSha = crypto.createHash('sha256').update(runtimeBytes).digest('hex');
  const runtimeFile = `gsm-agent-runtime-${platform}-${runtimeSha}.zip`;
  await fs.writeFile(path.join(dir, runtimeFile), runtimeBytes);
  await fs.writeFile(
    path.join(dir, `agent-runtime-${platform}.json`),
    JSON.stringify({
      schemaVersion: 1,
      platform,
      archive: {url: `${baseUrl}/${runtimeFile}`, sha256: runtimeSha},
      files: [],
    }),
  );
  await fs.writeFile(path.join(dir, 'tauri-platform.json'), JSON.stringify({version, platforms}, null, 2));
}

test('prereleases require the three supported platforms and retain legacy attachment compatibility', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-merge-attach-'));
  try {
    const version = '2026.11.2-beta.13';
    const {encodedPublicKey, signBuffer} = makeMinisignKeypair();
    const fastDir = path.join(tmp, 'fast');
    for (const platform of ['win32-x64', 'linux-x64', 'darwin-arm64']) {
      await writePlatformFixture(fastDir, {platform, version, signBuffer});
    }

    const fastManifest = await mergeNativeUpdates({
      directory: fastDir,
      publicKey: encodedPublicKey,
    });
    assert.deepEqual(Object.keys(fastManifest.platforms).sort(), [
      'darwin-aarch64',
      'linux-x86_64',
      'linux-x86_64-deb',
      'windows-x86_64',
    ]);
    const initialMacYml = JSON.parse(await fs.readFile(path.join(fastDir, 'latest-mac.yml'), 'utf8'));
    assert.equal(initialMacYml.files.length, 1);
    assert.equal(initialMacYml.files[0].url, `GameSentenceMiner-${version}-arm64.zip`);

    // The archived Intel workflow has a separate attachment helper.
    const intelDir = path.join(tmp, 'intel');
    await writePlatformFixture(intelDir, {platform: 'darwin-x64', version, signBuffer});
    const validated = await validatePlatformArtifacts({
      directory: intelDir,
      platform: 'darwin-x64',
      version,
      publicKey: encodedPublicKey,
    });
    assert.ok(validated.macZipPath.endsWith(`GameSentenceMiner-${version}-x64.zip`));
    assert.ok(validated.uploadFiles.some(file => path.basename(file) === `GameSentenceMiner-${version}-x64.dmg`));

    const mergedTauri = mergeTauriManifest(fastManifest, validated.incomingManifest, version);
    assert.deepEqual(Object.keys(mergedTauri.platforms).sort(), [
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-x86_64',
      'linux-x86_64-deb',
      'windows-x86_64',
    ]);

    const mergedMac = mergeElectronMacMetadata(
      initialMacYml,
      {
        version,
        files: [{url: `GameSentenceMiner-${version}-x64.zip`, sha512: 'abc', size: 12}],
        path: `GameSentenceMiner-${version}-x64.zip`,
        sha512: 'abc',
        releaseDate: '2026-12-16T00:00:00.000Z',
      },
      version,
    );
    assert.deepEqual(
      mergedMac.files.map(file => file.url),
      [`GameSentenceMiner-${version}-arm64.zip`, `GameSentenceMiner-${version}-x64.zip`],
    );
    // Re-attaching the same x64 entry deduplicates cleanly.
    const dedupedMac = mergeElectronMacMetadata(
      mergedMac,
      {
        version,
        files: [{url: `GameSentenceMiner-${version}-x64.zip`, sha512: 'xyz', size: 15}],
        path: `GameSentenceMiner-${version}-x64.zip`,
        sha512: 'xyz',
        releaseDate: '2026-12-16T00:01:00.000Z',
      },
      version,
    );
    assert.equal(dedupedMac.files.length, 2);
    assert.equal(dedupedMac.files[1].sha512, 'xyz');
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
});

test('stable updates require Apple silicon and reject unexpected Intel Mac builds', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-stable-guard-'));
  try {
    const version = '2026.11.2';
    const {encodedPublicKey, signBuffer} = makeMinisignKeypair();
    for (const platform of ['win32-x64', 'linux-x64']) {
      await writePlatformFixture(tmp, {platform, version, signBuffer});
    }
    await assert.rejects(
      mergeNativeUpdates({directory: tmp, publicKey: encodedPublicKey}),
      /Missing native release platform: darwin-aarch64/,
    );
    await writePlatformFixture(tmp, {platform: 'darwin-arm64', version, signBuffer});
    const manifest = await mergeNativeUpdates({directory: tmp, publicKey: encodedPublicKey});
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      'darwin-aarch64', 'linux-x86_64', 'linux-x86_64-deb', 'windows-x86_64',
    ]);
    const mac = JSON.parse(await fs.readFile(path.join(tmp, 'latest-mac.yml'), 'utf8'));
    assert.deepEqual(mac.files.map(file => file.url), [`GameSentenceMiner-${version}-arm64.zip`]);
    await writePlatformFixture(tmp, {platform: 'darwin-x64', version, signBuffer});
    await assert.rejects(
      mergeNativeUpdates({directory: tmp, publicKey: encodedPublicKey}),
      /Unexpected native release platform: darwin-x86_64/,
    );
    await assert.rejects(
      validatePlatformArtifacts({
        directory: tmp,
        platform: 'darwin-x64',
        version,
        publicKey: encodedPublicKey,
      }),
      /restricted to prerelease versions/,
    );
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
});
