import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {electronUpdateMetadata} from './electron-update-metadata.mjs';
import {verifyNativeFile} from './verify-native-signature.mjs';
import {verifyAgentRuntimeArchive} from './package-agent-runtime.mjs';

const OPTIONAL_ASYNC_PLATFORMS = new Set(['darwin-x64']);
const PLATFORM_TAURI_TARGETS = {
  'win32-x64': ['windows-x86_64'],
  'linux-x64': ['linux-x86_64', 'linux-x86_64-deb'],
  'darwin-arm64': ['darwin-aarch64'],
  'darwin-x64': ['darwin-x86_64'],
};
const ALL_PLATFORMS = Object.keys(PLATFORM_TAURI_TARGETS);

function parseArgs(argv) {
  let directory = 'dist/native-release';
  const allowMissing = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-missing') {
      const value = argv[++i];
      if (!value) throw Error('Missing platform value after --allow-missing');
      for (const item of value.split(',').map(v => v.trim()).filter(Boolean)) {
        if (!OPTIONAL_ASYNC_PLATFORMS.has(item)) {
          throw Error(`Platform cannot be skipped during release merge: ${item}`);
        }
        allowMissing.add(item);
      }
    } else if (arg.startsWith('--')) {
      throw Error(`Unknown argument: ${arg}`);
    } else {
      directory = arg;
    }
  }
  return {directory: path.resolve(directory), allowMissing};
}

export async function mergeNativeUpdates({
  directory = path.resolve('dist/native-release'),
  allowMissing = new Set(),
  publicKey,
} = {}) {
  const skipped = new Set(allowMissing);
  for (const platform of skipped) {
    if (!OPTIONAL_ASYNC_PLATFORMS.has(platform)) {
      throw Error(`Platform cannot be skipped during release merge: ${platform}`);
    }
  }
  const entries = await fs.readdir(directory, {recursive: true});
  const manifests = await Promise.all(
    entries
      .filter(name => path.basename(name) === 'tauri-platform.json')
      .map(async name => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'))),
  );
  if (!manifests.length) throw Error('No native update manifests were found');
  const version = manifests[0].version;
  if (skipped.size > 0 && !version.includes('-')) {
    throw Error('Stable releases must include every supported platform');
  }
  const platforms = {};
  for (const manifest of manifests) {
    if (manifest.version !== version) throw Error('Native release versions do not match');
    for (const [name, platform] of Object.entries(manifest.platforms)) {
      if (platforms[name]) throw Error(`Duplicate native release platform: ${name}`);
      platforms[name] = platform;
    }
  }
  for (const [name, platform] of Object.entries(platforms)) {
    if (
      !platform.signature ||
      !platform.url.startsWith(`https://github.com/bpwhelan/GameSentenceMiner/releases/download/v${version}/`)
    ) {
      throw Error(`Missing signature or invalid update URL for ${name}`);
    }
  }
  const requiredPlatforms = ALL_PLATFORMS.filter(platform => !skipped.has(platform));
  const requiredTargets = requiredPlatforms.flatMap(platform => PLATFORM_TAURI_TARGETS[platform]);
  for (const target of requiredTargets) {
    if (!platforms[target]) throw Error(`Missing native release platform: ${target}`);
  }
  // Every included installer must have its pinned first-use runtime in the same release.
  const presentPlatforms = ALL_PLATFORMS.filter(
    platform => !skipped.has(platform) || PLATFORM_TAURI_TARGETS[platform].some(target => Boolean(platforms[target])),
  );
  for (const platform of presentPlatforms) {
    const records = entries.filter(entry => path.basename(entry) === `agent-runtime-${platform}.json`);
    if (records.length !== 1) throw Error(`Missing or duplicate Agent runtime metadata for ${platform}`);
    const runtime = JSON.parse(await fs.readFile(path.join(directory, records[0]), 'utf8'));
    if (
      runtime.platform !== platform ||
      !runtime.archive?.url?.startsWith(`https://github.com/bpwhelan/GameSentenceMiner/releases/download/v${version}/`)
    ) {
      throw Error(`Agent runtime version/platform mismatch: ${platform}`);
    }
    const name = new URL(runtime.archive.url).pathname.split('/').at(-1);
    const archives = entries.filter(entry => path.basename(entry) === name);
    if (archives.length !== 1) throw Error(`Missing or duplicate Agent runtime archive for ${platform}`);
    await verifyAgentRuntimeArchive(runtime, path.join(directory, archives[0]));
  }
  const pubkey =
    publicKey ??
    JSON.parse(await fs.readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).plugins.updater.pubkey;
  for (const [name, platform] of Object.entries(platforms)) {
    const filename = decodeURIComponent(new URL(platform.url).pathname.split('/').at(-1));
    const candidates = entries.filter(entry => path.basename(entry) === filename);
    if (candidates.length !== 1) throw Error(`Missing or duplicate update artifact for ${name}`);
    await verifyNativeFile(path.join(directory, candidates[0]), platform.signature, pubkey, version);
  }
  const merged = {
    version,
    notes: 'See the in-app changelog for this release.',
    pub_date: new Date().toISOString(),
    platforms,
  };
  await fs.writeFile(path.join(directory, 'tauri-latest.json'), JSON.stringify(merged, null, 2));
  const includedIntelMac = Boolean(platforms['darwin-x86_64']);
  console.log(
    includedIntelMac
      ? 'Validated update manifest for Windows, Linux, Apple silicon and Intel macOS.'
      : 'Validated update manifest for Windows, Linux and Apple silicon (Intel macOS pending async attach).',
  );
  if (version.includes('-preview.')) {
    console.log('Publishing this preview to Tauri clients only.');
    return merged;
  }
  // Electron's installed updater can deliver the first native release. JSON is
  // valid YAML and avoids introducing a second metadata serialization library.
  const expectedMacZips = includedIntelMac ? 2 : 1;
  for (const [suffix, filter, expectedCount] of [
    ['', name => name === `GameSentenceMiner-Setup-${version}.exe`, 1],
    ['-linux', name => name === `GameSentenceMiner-${version}.AppImage`, 1],
    [
      '-mac',
      name =>
        name === `GameSentenceMiner-${version}-arm64.zip` ||
        (includedIntelMac && name === `GameSentenceMiner-${version}-x64.zip`),
      expectedMacZips,
    ],
  ]) {
    const artifacts = entries.filter(name => filter(path.basename(name))).map(name => path.join(directory, name));
    if (artifacts.length !== expectedCount) {
      throw Error(`Missing legacy migration update assets for ${suffix || 'Windows'}`);
    }
    const metadata = await electronUpdateMetadata(version, artifacts);
    const channels = version.includes('-') ? ['latest', version.split('-')[1].split('.')[0]] : ['latest'];
    for (const channel of channels) {
      await fs.writeFile(path.join(directory, `${channel}${suffix}.yml`), JSON.stringify(metadata, null, 2));
    }
  }
  return merged;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await mergeNativeUpdates(parseArgs(process.argv.slice(2)));
}
