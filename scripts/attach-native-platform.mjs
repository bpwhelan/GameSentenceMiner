import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {electronUpdateMetadata} from './electron-update-metadata.mjs';
import {verifyNativeFile} from './verify-native-signature.mjs';
import {verifyAgentRuntimeArchive} from './package-agent-runtime.mjs';
import {renderPrereleaseBody} from './render-release-body.mjs';

const REPOSITORY = 'bpwhelan/GameSentenceMiner';
const ATTACHABLE_PLATFORMS = {
  'darwin-x64': {
    tauriTargets: ['darwin-x86_64'],
    macMigrationSuffix: '-x64.zip',
  },
};

export function mergeTauriManifest(existing, incoming, version) {
  if (!existing || existing.version !== version) {
    throw Error('Existing tauri-latest.json version does not match the release tag');
  }
  if (!incoming || incoming.version !== version) {
    throw Error('Incoming platform manifest version does not match the release tag');
  }
  return {
    ...existing,
    platforms: {
      ...existing.platforms,
      ...incoming.platforms,
    },
  };
}

export function mergeElectronMacMetadata(existing, incoming, version) {
  if (!existing || existing.version !== version) {
    throw Error('Existing macOS migration metadata version does not match the release tag');
  }
  if (!incoming || incoming.version !== version) {
    throw Error('Incoming macOS migration metadata version does not match the release tag');
  }
  const incomingUrls = new Set((incoming.files || []).map(file => file.url));
  const mergedFiles = [
    ...(existing.files || []).filter(file => !incomingUrls.has(file.url)),
    ...(incoming.files || []),
  ];
  if (!mergedFiles.length) throw Error('Merged macOS migration metadata has no files');
  return {
    ...existing,
    version,
    files: mergedFiles,
    path: existing.path || mergedFiles[0].url,
    sha512: existing.sha512 || mergedFiles[0].sha512,
    releaseDate: existing.releaseDate || incoming.releaseDate,
  };
}

export async function validatePlatformArtifacts({directory, platform, version, publicKey}) {
  const spec = ATTACHABLE_PLATFORMS[platform];
  if (!spec) throw Error(`Unsupported async attach platform: ${platform}`);
  if (!/^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/.test(version || '')) {
    throw Error('Async platform attachment is restricted to prerelease versions');
  }
  const entries = await fs.readdir(directory, {recursive: true});
  const manifestEntries = entries.filter(name => path.basename(name) === 'tauri-platform.json');
  if (manifestEntries.length !== 1) throw Error(`Expected one tauri-platform.json in ${directory}`);
  const incomingManifest = JSON.parse(await fs.readFile(path.join(directory, manifestEntries[0]), 'utf8'));
  if (incomingManifest.version !== version) throw Error('Platform manifest version does not match release version');
  for (const target of spec.tauriTargets) {
    const asset = incomingManifest.platforms?.[target];
    if (
      !asset?.signature ||
      !asset?.url?.startsWith(`https://github.com/${REPOSITORY}/releases/download/v${version}/`)
    ) {
      throw Error(`Missing signature or invalid update URL for ${target}`);
    }
    const filename = decodeURIComponent(new URL(asset.url).pathname.split('/').at(-1));
    const matches = entries.filter(entry => path.basename(entry) === filename);
    if (matches.length !== 1) throw Error(`Missing or duplicate update artifact for ${target}`);
    await verifyNativeFile(path.join(directory, matches[0]), asset.signature, publicKey, version);
  }
  const runtimeRecords = entries.filter(entry => path.basename(entry) === `agent-runtime-${platform}.json`);
  if (runtimeRecords.length !== 1) throw Error(`Missing or duplicate Agent runtime metadata for ${platform}`);
  const runtime = JSON.parse(await fs.readFile(path.join(directory, runtimeRecords[0]), 'utf8'));
  if (
    runtime.platform !== platform ||
    !runtime.archive?.url?.startsWith(`https://github.com/${REPOSITORY}/releases/download/v${version}/`)
  ) {
    throw Error(`Agent runtime version/platform mismatch: ${platform}`);
  }
  const runtimeArchiveName = new URL(runtime.archive.url).pathname.split('/').at(-1);
  const runtimeArchives = entries.filter(entry => path.basename(entry) === runtimeArchiveName);
  if (runtimeArchives.length !== 1) throw Error(`Missing or duplicate Agent runtime archive for ${platform}`);
  await verifyAgentRuntimeArchive(runtime, path.join(directory, runtimeArchives[0]));

  let macZipPath = null;
  if (spec.macMigrationSuffix && !version.includes('-preview.')) {
    const expectedZip = `GameSentenceMiner-${version}${spec.macMigrationSuffix}`;
    const zips = entries.filter(entry => path.basename(entry) === expectedZip);
    if (zips.length !== 1) throw Error(`Missing macOS migration archive: ${expectedZip}`);
    macZipPath = path.join(directory, zips[0]);
  }
  const uploadFiles = [];
  const seen = new Set();
  for (const name of entries) {
    const base = path.basename(name);
    if (['tauri-platform.json', 'release-notes.md'].includes(base)) continue;
    const full = path.join(directory, name);
    if (!(await fs.stat(full)).isFile()) continue;
    if (seen.has(base)) throw Error(`Duplicate attach asset: ${base}`);
    seen.add(base);
    uploadFiles.push(full);
  }
  return {incomingManifest, macZipPath, uploadFiles};
}

async function runGh(args) {
  const code = await new Promise((resolve, reject) => {
    const child = spawn('gh', args, {stdio: 'inherit', windowsHide: true});
    child.on('error', reject);
    child.on('exit', resolve);
  });
  if (code !== 0) throw Error(`Release attach operation failed (${code})`);
}

function ghJson(args) {
  const result = spawnSync('gh', args, {encoding: 'utf8', windowsHide: true});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stderr?.trim() || `gh exited with ${result.status}`);
  return JSON.parse(result.stdout);
}

function gitRevParse(ref) {
  const result = spawnSync('git', ['rev-parse', ref], {encoding: 'utf8', windowsHide: true});
  return result.status === 0 ? result.stdout.trim() : null;
}

async function main() {
  const directory = path.resolve(process.argv[2] || 'dist/native-release');
  const platform = process.env.GSM_ATTACH_PLATFORM || 'darwin-x64';
  const version = process.env.GSM_RELEASE_VERSION;
  const repository = process.env.GITHUB_REPOSITORY;
  if (repository !== REPOSITORY) {
    throw Error('Release attachment is restricted to the GSM repository');
  }
  const config = JSON.parse(
    await fs.readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
  );
  const {incomingManifest, macZipPath, uploadFiles} = await validatePlatformArtifacts({
    directory,
    platform,
    version,
    publicKey: config.plugins.updater.pubkey,
  });

  const tag = `v${version}`;
  const release = ghJson([
    'release',
    'view',
    tag,
    '--repo',
    repository,
    '--json',
    'isDraft,isPrerelease,targetCommitish,assets',
  ]);
  if (release.isDraft || !release.isPrerelease) {
    throw Error(`Release ${tag} must already be a published prerelease before attaching ${platform}`);
  }
  const headCommit = gitRevParse('HEAD');
  const tagCommit = gitRevParse(`${tag}^{commit}`);
  if (headCommit && tagCommit && headCommit !== tagCommit) {
    throw Error(`Checked-out commit ${headCommit} does not match release tag ${tag} (${tagCommit})`);
  }
  if (
    headCommit &&
    typeof release.targetCommitish === 'string' &&
    /^[0-9a-f]{40}$/i.test(release.targetCommitish) &&
    headCommit.toLowerCase() !== release.targetCommitish.toLowerCase()
  ) {
    throw Error(`Checked-out commit ${headCommit} does not match release targetCommitish (${release.targetCommitish})`);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-attach-platform-'));
  try {
    const assetNames = new Set((release.assets || []).map(asset => asset.name));
    if (!assetNames.has('tauri-latest.json')) {
      throw Error(`Release ${tag} is missing tauri-latest.json`);
    }
    await runGh([
      'release',
      'download',
      tag,
      '--repo',
      repository,
      '--pattern',
      'tauri-latest.json',
      '--dir',
      tmpDir,
    ]);
    const existingManifest = JSON.parse(await fs.readFile(path.join(tmpDir, 'tauri-latest.json'), 'utf8'));
    const mergedManifest = mergeTauriManifest(existingManifest, incomingManifest, version);
    const updatedManifestPath = path.join(tmpDir, 'tauri-latest.json');
    await fs.writeFile(updatedManifestPath, JSON.stringify(mergedManifest, null, 2));

    const manifestUploads = [updatedManifestPath];
    if (macZipPath) {
      const incomingMacMeta = await electronUpdateMetadata(version, [macZipPath]);
      const channels = ['latest', version.split('-')[1].split('.')[0]];
      for (const channel of new Set(channels)) {
        const ymlName = `${channel}-mac.yml`;
        if (!assetNames.has(ymlName)) continue;
        await runGh([
          'release',
          'download',
          tag,
          '--repo',
          repository,
          '--pattern',
          ymlName,
          '--dir',
          tmpDir,
        ]);
        const existingMac = JSON.parse(await fs.readFile(path.join(tmpDir, ymlName), 'utf8'));
        const mergedMac = mergeElectronMacMetadata(existingMac, incomingMacMeta, version);
        const outPath = path.join(tmpDir, ymlName);
        await fs.writeFile(outPath, JSON.stringify(mergedMac, null, 2));
        manifestUploads.push(outPath);
      }
    }

    const notesPath = path.join(tmpDir, 'release-notes.md');
    const body = renderPrereleaseBody({repo: repository, version, pendingIntelMac: false});
    await fs.writeFile(notesPath, `${body}\n`);

    // Upload binary artifacts BEFORE updating manifests so clients never fetch
    // a manifest referencing an asset that is not yet available.
    await runGh(['release', 'upload', tag, '--repo', repository, '--clobber', ...uploadFiles]);
    await runGh(['release', 'upload', tag, '--repo', repository, '--clobber', ...manifestUploads]);
    await runGh(['release', 'edit', tag, '--repo', repository, '--notes-file', notesPath]);
    console.log(`Attached ${platform} assets and updated manifests for ${tag}.`);
  } finally {
    await fs.rm(tmpDir, {recursive: true, force: true});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
