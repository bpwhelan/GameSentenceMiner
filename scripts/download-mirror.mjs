import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';

export const REPOSITORY = 'bpwhelan/GameSentenceMiner';
export const ASSETS_RELEASE_TAG = 'gsm-assets-v1';
export const R2_BUCKET_REMOTE = 'GSMR2:gamesentenceminer';
export const R2_DOWNLOADS_SUBPATH = 'downloads/v1';
export const R2_RELEASES_SUBPATH = 'releases';
export const R2_PUBLIC_BASE = 'https://r2.gamesentenceminer.com';
export const GITHUB_PUBLIC_BASE = `https://github.com/${REPOSITORY}/releases/download`;
export const CLOUDFLARE_ACCOUNT_ID = 'eb6f3aaa8492feed2490ff04c24c21a1';

export const MAX_GITHUB_ASSET_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_GITHUB_RELEASE_ASSETS = 950;
export const GITHUB_UPLOAD_CHUNK_SIZE = 10;
export const MAX_PENDING_STAGE_BYTES = 512 * 1024 * 1024;

export const ALLOWED_UNPINNED_HOSTS = new Set([
  'r2.gamesentenceminer.com',
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'huggingface.co',
  'www.ocenaudio.com',
]);

export const EXTERNAL_ASSET_CATEGORIES = new Set(['runtime', 'runtime-direct', 'build']);

const SHA256_RE = /^[a-f0-9]{64}$/;
const SAFE_NAME_RE = /^(?!.*\.$)[a-zA-Z0-9_.+-]+$/;
const IGNORED_RELEASE_DIR_FILES = new Set(['tauri-platform.json', 'release-notes.md']);

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function isValidSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

export function isSafeAssetName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && SAFE_NAME_RE.test(name);
}

export function isMutableReleaseAsset(name) {
  return (
    name === 'tauri-latest.json' ||
    /^(?:latest|beta|alpha|rc)(?:-[a-z0-9]+)?\.yml$/i.test(name) ||
    /^changelog-v.+\.json$/i.test(name)
  );
}

export async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function fileSha256(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function fileStatsAndHash(filePath) {
  const [stat, sha256] = await Promise.all([fs.stat(filePath), fileSha256(filePath)]);
  return {bytes: stat.size, sha256};
}

/**
 * Computes the mirror object key matching `native/gsm-downloads/src/lib.rs::sources`.
 * Pinned hashes use `<sha256>-<name>`; unpinned allowed HTTPS origins use
 * `origin-<sha256(origin)>-<name>`.
 */
export function mirrorObjectKey(origin, expected) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw Error(`Invalid mirror source URL: ${origin}`);
  }
  const name = url.pathname.split('/').at(-1);
  if (url.protocol !== 'https:' || url.username || url.password || !isSafeAssetName(name)) {
    throw Error(`Invalid mirror source: ${origin}`);
  }
  if (expected !== undefined && expected !== null) {
    if (!isValidSha256(expected)) {
      throw Error(`Invalid SHA-256 digest for mirror source ${origin}: ${expected}`);
    }
    return `${expected}-${name}`;
  }
  if (
    !ALLOWED_UNPINNED_HOSTS.has(url.hostname) ||
    url.search ||
    url.pathname.includes('/latest/')
  ) {
    throw Error(`Unpinned origin cannot be mirrored safely: ${origin}`);
  }
  return `origin-${sha256Hex(origin)}-${name}`;
}

export function catalogObjectKey(id, sha256) {
  const name = String(id).split('/').at(-1);
  if (!isSafeAssetName(name) || !isValidSha256(sha256)) {
    throw Error(`Invalid catalog entry key inputs: ${id}`);
  }
  return `${sha256}-${name}`;
}

export function mirrorUrlsForKey(key) {
  return {
    r2: `${R2_PUBLIC_BASE}/${R2_DOWNLOADS_SUBPATH}/${key}`,
    github: `${GITHUB_PUBLIC_BASE}/${ASSETS_RELEASE_TAG}/${key}`,
  };
}

export function mirrorSources(origin, expected) {
  const key = mirrorObjectKey(origin, expected);
  const {r2, github} = mirrorUrlsForKey(key);
  return [r2, github, origin];
}

/**
 * If `origin` points to GSM's own public Cloudflare R2 domain, returns the
 * bucket-relative object key so CI can fetch it via authenticated S3 API
 * (avoiding public WAF/bot 403s on datacenter runner IPs).
 */
export function r2OriginObjectPath(origin) {
  if (!origin) return null;
  let url;
  let base;
  try {
    url = new URL(origin);
    base = new URL(R2_PUBLIC_BASE);
  } catch {
    return null;
  }
  if (url.protocol !== base.protocol || url.hostname !== base.hostname || url.search) {
    return null;
  }
  if (/(?:^|\/)\.\.(?:\/|$)|\\/.test(origin.slice(R2_PUBLIC_BASE.length))) {
    return null;
  }
  let objectPath;
  try {
    objectPath = decodeURIComponent(url.pathname).replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (
    !objectPath ||
    objectPath.endsWith('/') ||
    objectPath.includes('\\') ||
    objectPath.split('/').some(seg => !seg || seg === '.' || seg === '..')
  ) {
    return null;
  }
  return objectPath;
}

export function escapeGhGlob(name) {
  return String(name).replace(/[\\*?[\]]/g, '\\$&');
}

export function normalizeGitHubDigest(digest) {
  if (typeof digest !== 'string') return null;
  const match = /^sha256:([a-f0-9]{64})$/i.exec(digest.trim());
  return match ? match[1].toLowerCase() : null;
}

export function chunkArray(items, chunkSize = GITHUB_UPLOAD_CHUNK_SIZE) {
  const size = Math.max(1, chunkSize);
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function loadCatalogEntries(repoRoot) {
  const catalogPath = path.join(repoRoot, 'native/gsm-downloads/assets.json');
  const raw = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
  const entries = [];
  const seenKeys = new Set();
  for (const [id, asset] of Object.entries(raw)) {
    if (
      !asset ||
      typeof asset.source !== 'string' ||
      !isValidSha256(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      asset.bytes < 1
    ) {
      throw Error(`Invalid catalog entry: ${id}`);
    }
    const key = catalogObjectKey(id, asset.sha256);
    if (seenKeys.has(key)) {
      throw Error(`Duplicate catalog mirror key: ${key} (${id})`);
    }
    seenKeys.add(key);
    entries.push({
      id,
      key,
      kind: 'catalog',
      category: 'catalog',
      priority: 'required',
      localFile: path.join(repoRoot, asset.source),
      origin: asset.origin ?? null,
      expectedSha256: asset.sha256,
      expectedBytes: asset.bytes,
      sourceFile: 'native/gsm-downloads/assets.json',
    });
  }
  return entries;
}

export async function loadExternalAssetEntries(repoRoot, {categories} = {}) {
  const manifestPath = path.join(repoRoot, 'native/gsm-downloads/external-assets.json');
  const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (raw?.schemaVersion !== 1 || !Array.isArray(raw.assets)) {
    throw Error('Invalid external-assets.json schema');
  }
  const categoryFilter =
    categories && categories.length
      ? new Set(categories.map(value => String(value).trim()).filter(Boolean))
      : null;
  if (categoryFilter) {
    for (const category of categoryFilter) {
      if (!EXTERNAL_ASSET_CATEGORIES.has(category)) {
        throw Error(`Unsupported external asset category: ${category}`);
      }
    }
  }
  const entries = [];
  const seenIds = new Set();
  const seenKeys = new Set();
  for (const asset of raw.assets) {
    if (!asset || typeof asset.id !== 'string' || !asset.id.trim()) {
      throw Error('External asset entry is missing id');
    }
    if (seenIds.has(asset.id)) {
      throw Error(`Duplicate external asset id: ${asset.id}`);
    }
    seenIds.add(asset.id);
    if (!EXTERNAL_ASSET_CATEGORIES.has(asset.category)) {
      throw Error(`Invalid category "${asset.category}" for external asset ${asset.id}`);
    }
    if (typeof asset.origin !== 'string' || !asset.origin.startsWith('https://')) {
      throw Error(`Invalid origin URL for external asset ${asset.id}`);
    }
    if (asset.sha256 !== null && asset.sha256 !== undefined && !isValidSha256(asset.sha256)) {
      throw Error(`Invalid sha256 for external asset ${asset.id}`);
    }
    if (typeof asset.sourceFile !== 'string' || !asset.sourceFile.trim()) {
      throw Error(`Missing sourceFile for external asset ${asset.id}`);
    }
    const key = mirrorObjectKey(asset.origin, asset.sha256 ?? undefined);
    if (seenKeys.has(key)) {
      throw Error(`Duplicate external mirror key: ${key} (${asset.id})`);
    }
    seenKeys.add(key);
    if (categoryFilter && !categoryFilter.has(asset.category)) {
      continue;
    }
    entries.push({
      id: asset.id,
      key,
      kind: 'external',
      category: asset.category,
      priority: 'required',
      localFile: null,
      origin: asset.origin,
      expectedSha256: asset.sha256 ?? null,
      expectedBytes: Number.isSafeInteger(asset.bytes) && asset.bytes > 0 ? asset.bytes : null,
      sourceFile: asset.sourceFile,
    });
  }
  return entries;
}

// OBS follows its own release schedule. Mirror the policy-selected ZIPs in
// addition to the pinned first-install copies in external-assets.json.
export function obsMirrorEntries(release, pin) {
  const tag = release?.tag_name;
  if (!/^\d+\.\d+\.\d+$/.test(tag) || release.draft !== false || release.prerelease !== false ||
      (pin !== null && tag !== pin)) {
    throw Error('Unexpected OBS Studio release');
  }
  return ['x64', 'arm64'].map(arch => {
    const name = `OBS-Studio-${tag}-Windows-${arch}.zip`;
    const origin = `https://github.com/obsproject/obs-studio/releases/download/${tag}/${name}`;
    const asset = release.assets.find(item => item.name === name);
    if (asset?.state !== 'uploaded' || asset.browser_download_url !== origin ||
        !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 1024 ** 3) {
      throw Error(`Missing or invalid official OBS archive: ${name}`);
    }
    const expectedSha256 = asset.digest.slice(7);
    return {
      id: `obs/${tag}/windows-${arch}`, key: mirrorObjectKey(origin, expectedSha256),
      kind: 'external', category: 'runtime', priority: 'required', origin,
      localFile: null, expectedSha256, expectedBytes: asset.size,
      sourceFile: 'src-tauri/src/obs/runtime.rs',
    };
  });
}

export async function loadAllManifestEntries(
  repoRoot,
  {includeShared = true, includeExternal = true, categories} = {},
) {
  const entries = [];
  const seenKeys = new Map();
  if (includeShared) {
    for (const entry of await loadCatalogEntries(repoRoot)) {
      seenKeys.set(entry.key, entry.id);
      entries.push(entry);
    }
  }
  if (includeExternal) {
    for (const entry of await loadExternalAssetEntries(repoRoot, {categories})) {
      if (seenKeys.has(entry.key)) {
        throw Error(
          `Mirror key collision between ${seenKeys.get(entry.key)} and ${entry.id}: ${entry.key}`,
        );
      }
      seenKeys.set(entry.key, entry.id);
      entries.push(entry);
    }
  }
  return entries;
}

async function listFilesRecursive(rootDir) {
  const results = [];
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }
  await walk(rootDir);
  results.sort();
  return results;
}

export async function collectReleaseDirPlan(
  releaseDir,
  {releaseTag, isStable, forceOverwrite = false} = {},
) {
  const resolvedDir = path.resolve(releaseDir);
  const allFiles = await listFilesRecursive(resolvedDir);
  const filesByName = new Map();
  const manifestPaths = [];
  const runtimeMetadataPaths = [];

  for (const fullPath of allFiles) {
    const base = path.basename(fullPath);
    if (base === 'tauri-platform.json') {
      manifestPaths.push(fullPath);
      continue;
    }
    if (base === 'release-notes.md') {
      continue;
    }
    if (filesByName.has(base)) {
      throw Error(`Duplicate release asset in ${resolvedDir}: ${base}`);
    }
    filesByName.set(base, fullPath);
    if (base === 'tauri-latest.json') {
      manifestPaths.push(fullPath);
    } else if (/^agent-runtime-[a-z0-9_-]+\.json$/i.test(base)) {
      runtimeMetadataPaths.push(fullPath);
    }
  }

  let detectedVersion = null;
  const platformAssets = new Map();
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (typeof manifest?.version !== 'string' || !manifest.version.trim()) {
      throw Error(`Invalid Tauri update manifest version in ${manifestPath}`);
    }
    if (detectedVersion && detectedVersion !== manifest.version) {
      throw Error(
        `Mismatched release versions in ${resolvedDir}: ${detectedVersion} vs ${manifest.version}`,
      );
    }
    detectedVersion = manifest.version;
    for (const [target, asset] of Object.entries(manifest.platforms || {})) {
      if (!asset?.url || !asset?.signature) {
        throw Error(`Missing url or signature for target ${target} in ${manifestPath}`);
      }
      const existing = platformAssets.get(target);
      if (existing && (existing.url !== asset.url || existing.signature !== asset.signature)) {
        throw Error(`Conflicting update manifest entries for target ${target} in ${resolvedDir}`);
      }
      platformAssets.set(target, asset);
    }
  }

  const version = releaseTag
    ? String(releaseTag).replace(/^v/i, '')
    : detectedVersion;
  if (!version) {
    throw Error(
      `Could not determine release version from ${resolvedDir}. Supply --release-tag or include tauri-latest.json/tauri-platform.json.`,
    );
  }
  const normalizedTag = releaseTag ? String(releaseTag) : `v${version}`;
  const resolvedStable =
    typeof isStable === 'boolean' ? isStable : !version.includes('-');

  const contentAddressed = [];
  const seenKeys = new Set();

  for (const [target, asset] of platformAssets.entries()) {
    const key = mirrorObjectKey(asset.url, sha256Hex(asset.signature));
    const filename = decodeURIComponent(new URL(asset.url).pathname.split('/').at(-1));
    const localFile = filesByName.get(filename);
    if (!localFile) {
      throw Error(`Missing release update file for ${target}: ${filename}`);
    }
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      contentAddressed.push({
        id: `release:${normalizedTag}:updater:${target}`,
        key,
        kind: 'desktop-updater',
        category: 'release',
        priority: 'release',
        localFile,
        origin: asset.url,
        expectedSha256: null,
        expectedBytes: null,
        releaseTag: normalizedTag,
        releaseAssetName: filename,
      });
    }
  }

  for (const runtimePath of runtimeMetadataPaths) {
    const runtime = JSON.parse(await fs.readFile(runtimePath, 'utf8'));
    if (!runtime?.archive?.url || !isValidSha256(runtime?.archive?.sha256)) {
      throw Error(`Invalid Agent runtime metadata in ${runtimePath}`);
    }
    const key = mirrorObjectKey(runtime.archive.url, runtime.archive.sha256);
    const filename = decodeURIComponent(new URL(runtime.archive.url).pathname.split('/').at(-1));
    const localFile = filesByName.get(filename);
    if (!localFile) {
      throw Error(`Missing Agent runtime archive in ${resolvedDir}: ${filename}`);
    }
    const actualHash = await fileSha256(localFile);
    if (actualHash !== runtime.archive.sha256) {
      throw Error(
        `SHA-256 mismatch for ${key}: expected ${runtime.archive.sha256}, got ${actualHash}`,
      );
    }
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      contentAddressed.push({
        id: `release:${normalizedTag}:agent-runtime:${runtime.platform || path.basename(runtimePath)}`,
        key,
        kind: 'agent-runtime',
        category: 'release',
        priority: 'required',
        localFile,
        origin: runtime.archive.url,
        expectedSha256: runtime.archive.sha256,
        expectedBytes: null,
        releaseTag: normalizedTag,
        releaseAssetName: filename,
      });
    }
  }

  const releaseFiles = [...filesByName.entries()]
    .filter(([name]) => !IGNORED_RELEASE_DIR_FILES.has(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, localFile]) => ({
      name,
      localFile,
      mutable: isMutableReleaseAsset(name),
    }));

  return {
    source: 'release-dir',
    tag: normalizedTag,
    version,
    isStable: resolvedStable,
    forceOverwrite,
    releaseFiles,
    contentAddressed,
  };
}

export async function collectGitHubReleasePlan({
  tag,
  github,
  tmpDir,
  latestStableTag = undefined,
  forceOverwrite = false,
}) {
  if (tag === ASSETS_RELEASE_TAG) {
    throw Error(`Cannot sync ${ASSETS_RELEASE_TAG} as a desktop release`);
  }
  const release = await github.getRelease(tag);
  if (!release) {
    throw Error(`GitHub release not found: ${tag}`);
  }
  if (release.isDraft) {
    throw Error(`Cannot mirror draft GitHub release: ${tag}`);
  }
  const effectiveLatest =
    latestStableTag !== undefined ? latestStableTag : await github.getLatestStableTag();
  const isStable = !release.isPrerelease && effectiveLatest === release.tagName;

  const releaseFiles = [];
  for (const asset of release.assets.values()) {
    if (asset.state && asset.state !== 'uploaded') continue;
    releaseFiles.push({
      name: asset.name,
      size: asset.size,
      url: asset.url,
      digest: asset.digest ?? null,
      mutable: isMutableReleaseAsset(asset.name),
      localFile: null,
    });
  }
  releaseFiles.sort((a, b) => a.name.localeCompare(b.name));

  const contentAddressed = [];
  const seenKeys = new Set();
  const metaDir = path.join(tmpDir, `gh-release-meta-${release.tagName.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
  await fs.mkdir(metaDir, {recursive: true});

  const tauriManifestAsset = release.assets.get('tauri-latest.json');
  if (tauriManifestAsset && (!tauriManifestAsset.state || tauriManifestAsset.state === 'uploaded')) {
    const manifestFile = path.join(metaDir, 'tauri-latest.json');
    await github.downloadAsset(release.tagName, 'tauri-latest.json', manifestFile);
    const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    for (const [target, asset] of Object.entries(manifest.platforms || {})) {
      if (!asset?.url || !asset?.signature) continue;
      const key = mirrorObjectKey(asset.url, sha256Hex(asset.signature));
      const filename = decodeURIComponent(new URL(asset.url).pathname.split('/').at(-1));
      const ghAsset = release.assets.get(filename);
      if (!ghAsset) continue;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        contentAddressed.push({
          id: `release:${release.tagName}:updater:${target}`,
          key,
          kind: 'desktop-updater',
          category: 'release',
          priority: 'release',
          localFile: null,
          origin: asset.url,
          expectedSha256: ghAsset.digest ?? null,
          expectedBytes: ghAsset.size ?? null,
          releaseTag: release.tagName,
          releaseAssetName: filename,
        });
      }
    }
  }

  for (const asset of release.assets.values()) {
    if (asset.state && asset.state !== 'uploaded') continue;
    if (!/^agent-runtime-[a-z0-9_-]+\.json$/i.test(asset.name)) continue;
    const runtimeFile = path.join(metaDir, asset.name);
    await github.downloadAsset(release.tagName, asset.name, runtimeFile);
    const runtime = JSON.parse(await fs.readFile(runtimeFile, 'utf8'));
    if (!runtime?.archive?.url || !isValidSha256(runtime?.archive?.sha256)) continue;
    const key = mirrorObjectKey(runtime.archive.url, runtime.archive.sha256);
    const filename = decodeURIComponent(new URL(runtime.archive.url).pathname.split('/').at(-1));
    const ghAsset = release.assets.get(filename);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      contentAddressed.push({
        id: `release:${release.tagName}:agent-runtime:${runtime.platform || asset.name}`,
        key,
        kind: 'agent-runtime',
        category: 'release',
        priority: 'required',
        localFile: null,
        origin: runtime.archive.url,
        expectedSha256: runtime.archive.sha256,
        expectedBytes: ghAsset?.size ?? null,
        releaseTag: release.tagName,
        releaseAssetName: filename,
      });
    }
  }

  return {
    source: 'github-release',
    tag: release.tagName,
    version: release.tagName.replace(/^v/i, ''),
    isStable,
    isPrerelease: Boolean(release.isPrerelease),
    forceOverwrite,
    releaseFiles,
    contentAddressed,
  };
}

export async function fetchToFile(
  url,
  destFile,
  {fetchFn = fetch, timeoutMs = 300_000, maxBytes = MAX_GITHUB_ASSET_BYTES, retries = 3} = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchFn(url, {
        headers: {'User-Agent': 'GameSentenceMiner-Mirror/1.0', 'Accept-Encoding': 'identity'},
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok || !response.body) {
        const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
        const err = Error(`HTTP ${response.status} fetching ${url}`);
        if (!retryable || attempt === retries) throw err;
        lastError = err;
        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
        continue;
      }
      // Fetch decodes compressed bodies but Content-Length still describes the wire bytes.
      const encoding = response.headers?.get?.('content-encoding')?.trim().toLowerCase();
      const headerLength = !encoding || encoding === 'identity'
        ? Number(response.headers?.get?.('content-length'))
        : NaN;
      if (Number.isFinite(headerLength) && headerLength > maxBytes) {
        throw Error(`Download exceeds ${maxBytes}-byte limit: ${url}`);
      }
      await fs.mkdir(path.dirname(destFile), {recursive: true});
      const hash = createHash('sha256');
      let bytes = 0;
      const bodyStream =
        typeof response.body.getReader === 'function'
          ? Readable.fromWeb(response.body)
          : response.body;
      const out = createWriteStream(destFile);
      try {
        await pipeline(
          bodyStream,
          async function* (source) {
            for await (const chunk of source) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              bytes += buf.length;
              if (bytes > maxBytes) {
                throw Error(`Download exceeds ${maxBytes}-byte limit: ${url}`);
              }
              hash.update(buf);
              yield buf;
            }
          },
          out,
        );
      } catch (streamError) {
        await fs.rm(destFile, {force: true}).catch(() => {});
        throw streamError;
      }
      if (bytes === 0) {
        await fs.rm(destFile, {force: true}).catch(() => {});
        throw Error(`Empty download response from ${url}`);
      }
      if (Number.isFinite(headerLength) && headerLength > 0 && bytes !== headerLength) {
        await fs.rm(destFile, {force: true}).catch(() => {});
        throw Error(`Incomplete download from ${url}: got ${bytes} of ${headerLength} bytes`);
      }
      return {bytes, sha256: hash.digest('hex')};
    } catch (error) {
      lastError = error;
      if (attempt < retries && !/exceeds .* limit|HTTP 4\d\d/.test(String(error?.message || ''))) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export async function resolveR2Credentials(
  token,
  {accountId = CLOUDFLARE_ACCOUNT_ID, fetchFn = fetch} = {},
) {
  for (const endpoint of ['user/tokens/verify', `accounts/${accountId}/tokens/verify`]) {
    try {
      const response = await fetchFn(`https://api.cloudflare.com/client/v4/${endpoint}`, {
        headers: {Authorization: `Bearer ${token}`},
        signal: AbortSignal.timeout(25_000),
      });
      const payload = await response.json();
      const result = payload?.result;
      if (result?.status === 'active' && /^[a-f0-9]{32}$/.test(result.id)) {
        const env = {
          ...process.env,
          RCLONE_CONFIG_GSMR2_TYPE: 's3',
          RCLONE_CONFIG_GSMR2_PROVIDER: 'Cloudflare',
          RCLONE_CONFIG_GSMR2_ACCESS_KEY_ID: result.id,
          RCLONE_CONFIG_GSMR2_SECRET_ACCESS_KEY: sha256Hex(token),
          RCLONE_CONFIG_GSMR2_ENDPOINT: `https://${accountId}.r2.cloudflarestorage.com`,
          RCLONE_CONFIG_GSMR2_REGION: 'auto',
          RCLONE_CONFIG_GSMR2_NO_CHECK_BUCKET: 'true',
        };
        delete env.R2_STORAGE;
        return env;
      }
    } catch {
      // Suppress diagnostics from credential-bearing requests.
    }
  }
  throw Error('R2_STORAGE did not verify as an active Cloudflare token');
}

export async function createR2Backend({
  token,
  accountId = CLOUDFLARE_ACCOUNT_ID,
  bucketRemote = R2_BUCKET_REMOTE,
  fetchFn = fetch,
  execFileSyncFn = execFileSync,
} = {}) {
  if (!token) {
    throw Error('R2_STORAGE token is required to create R2 backend');
  }
  const env = await resolveR2Credentials(token, {accountId, fetchFn});
  const nullConfig = process.platform === 'win32' ? 'NUL' : '/dev/null';

  function rclone(args, {capture = false} = {}) {
    return execFileSyncFn(
      'rclone',
      [
        ...args,
        '--config',
        nullConfig,
        '--s3-no-check-bucket',
        '--retries',
        '3',
        '--low-level-retries',
        '3',
        '--timeout',
        '120s',
      ],
      {
        env,
        encoding: 'utf8',
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  }

  return {
    name: 'r2',
    async listObjects(subpath) {
      const target = subpath ? `${bucketRemote}/${subpath}` : bucketRemote;
      let stdout;
      try {
        stdout = rclone(['lsjson', target, '--files-only', '--no-mimetype', '--no-modtime'], {
          capture: true,
        });
      } catch (error) {
        const stderr = String(error?.stderr || error?.message || '');
        if (error?.status === 3 || /directory not found|object not found|not found/i.test(stderr)) {
          return new Map();
        }
        throw Error(`Failed to list R2 prefix ${subpath}: ${stderr.trim()}`);
      }
      const items = JSON.parse(stdout || '[]');
      const map = new Map();
      for (const item of items) {
        if (item.IsDir) continue;
        map.set(item.Name, {name: item.Name, size: Number(item.Size)});
      }
      return map;
    },
    async downloadObject(remotePath, destFile) {
      await fs.mkdir(path.dirname(destFile), {recursive: true});
      rclone(['copyto', `${bucketRemote}/${remotePath}`, destFile]);
    },
    async uploadObject(localFile, remotePath, {immutable = true} = {}) {
      const target = `${bucketRemote}/${remotePath}`;
      const args = ['copyto', localFile, target, '--checksum', '--s3-no-head'];
      if (immutable) {
        args.push('--immutable');
      } else {
        args.push('--ignore-times');
      }
      rclone(args);
    },
  };
}

export function createGitHubBackend({
  repository = REPOSITORY,
  assetsTag = ASSETS_RELEASE_TAG,
  execFileSyncFn = execFileSync,
} = {}) {
  function gh(args, {capture = true, allowError = false} = {}) {
    try {
      return execFileSyncFn('gh', args, {
        encoding: 'utf8',
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (error) {
      if (allowError) return null;
      const stderr = String(error?.stderr || error?.message || '').trim();
      throw Error(`gh ${args.slice(0, 3).join(' ')} failed: ${stderr}`);
    }
  }

  function ghApiPaginated(endpoint) {
    const all = [];
    const sep = endpoint.includes('?') ? '&' : '?';
    for (let page = 1; page <= 50; page += 1) {
      const raw = gh(['api', `${endpoint}${sep}per_page=100&page=${page}`]);
      const items = JSON.parse(raw || '[]');
      if (!Array.isArray(items) || items.length === 0) break;
      all.push(...items);
      if (items.length < 100) break;
    }
    return all;
  }

  function fetchReleaseByTag(tag) {
    const raw = gh(['api', `repos/${repository}/releases/tags/${encodeURIComponent(tag)}`], {
      allowError: true,
    });
    if (!raw) return null;
    const rel = JSON.parse(raw);
    const apiAssets =
      Array.isArray(rel.assets) && rel.assets.length < 100
        ? rel.assets
        : ghApiPaginated(`repos/${repository}/releases/${rel.id}/assets`);
    const assets = new Map();
    const brokenAssets = new Map();
    for (const asset of apiAssets) {
      const normalized = {
        id: asset.id,
        name: asset.name,
        size: Number(asset.size),
        url: asset.browser_download_url,
        digest: normalizeGitHubDigest(asset.digest),
        state: asset.state || 'uploaded',
      };
      if (normalized.state !== 'uploaded') {
        brokenAssets.set(normalized.name, normalized);
      } else {
        assets.set(normalized.name, normalized);
      }
    }
    return {
      id: rel.id,
      tagName: rel.tag_name,
      isDraft: Boolean(rel.draft),
      isPrerelease: Boolean(rel.prerelease),
      assets,
      brokenAssets,
    };
  }

  return {
    name: 'github',
    repository,
    assetsTag,
    async checkAuth() {
      if (process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()) {
        return true;
      }
      const status = gh(['auth', 'status'], {allowError: true});
      return status !== null;
    },
    async ensureAssetsRelease({dryRun = false} = {}) {
      const existing = fetchReleaseByTag(assetsTag);
      if (existing) return existing;
      if (dryRun) {
        return {
          id: null,
          tagName: assetsTag,
          isDraft: true,
          isPrerelease: true,
          assets: new Map(),
          brokenAssets: new Map(),
        };
      }
      gh(
        [
          'release',
          'create',
          assetsTag,
          '--repo',
          repository,
          '--draft',
          '--prerelease',
          '--latest=false',
          '--title',
          'GSM download assets',
          '--notes',
          'Versioned download assets mirrored by GameSentenceMiner.',
        ],
        {capture: false},
      );
      return fetchReleaseByTag(assetsTag);
    },
    async finalizeAssetsRelease() {
      gh(
        [
          'release',
          'edit',
          assetsTag,
          '--repo',
          repository,
          '--draft=false',
          '--prerelease',
          '--latest=false',
        ],
        {capture: false},
      );
    },
    async getRelease(tag) {
      return fetchReleaseByTag(tag);
    },
    async getObsRelease(pin) {
      const endpoint = pin === null ? 'latest' : `tags/${pin}`;
      return JSON.parse(gh(['api', `repos/obsproject/obs-studio/releases/${endpoint}`]));
    },
    async getLatestStableTag() {
      const raw = gh(['api', `repos/${repository}/releases/latest`], {allowError: true});
      if (!raw) return null;
      return JSON.parse(raw)?.tag_name ?? null;
    },
    async listReleases({limit = 10, includePrereleases = true} = {}) {
      const releases = [];
      for (let page = 1; page <= 20 && releases.length < limit; page += 1) {
        const raw = gh(['api', `repos/${repository}/releases?per_page=100&page=${page}`]);
        const items = JSON.parse(raw || '[]');
        if (!Array.isArray(items) || items.length === 0) break;
        for (const item of items) {
          if (item.draft) continue;
          if (item.tag_name === assetsTag) continue;
          if (item.prerelease && !includePrereleases) continue;
          releases.push({
            tagName: item.tag_name,
            isDraft: false,
            isPrerelease: Boolean(item.prerelease),
          });
          if (releases.length >= limit) break;
        }
        if (items.length < 100) break;
      }
      return releases;
    },
    async downloadAsset(tag, name, destFile) {
      await fs.mkdir(path.dirname(destFile), {recursive: true});
      gh(
        [
          'release',
          'download',
          tag,
          '--repo',
          repository,
          '--pattern',
          escapeGhGlob(name),
          '--output',
          destFile,
          '--clobber',
        ],
        {capture: false},
      );
    },
    async deleteAsset(assetId) {
      gh(['api', '-X', 'DELETE', `repos/${repository}/releases/assets/${assetId}`]);
    },
    async uploadAssets(tag, filePaths) {
      for (const filePath of filePaths) {
        const stat = await fs.stat(filePath);
        if (stat.size > MAX_GITHUB_ASSET_BYTES) {
          throw Error(
            `Asset ${path.basename(filePath)} (${stat.size} bytes) exceeds GitHub 2 GiB release asset limit`,
          );
        }
      }
      for (const chunk of chunkArray(filePaths, GITHUB_UPLOAD_CHUNK_SIZE)) {
        gh(['release', 'upload', tag, '--repo', repository, ...chunk], {capture: false});
      }
    },
  };
}

function mergeDesiredItems(items) {
  const byKey = new Map();
  for (const item of items) {
    const existing = byKey.get(item.key);
    if (!existing) {
      byKey.set(item.key, {...item});
      continue;
    }
    if (
      existing.expectedSha256 &&
      item.expectedSha256 &&
      existing.expectedSha256 !== item.expectedSha256
    ) {
      throw Error(
        `Conflicting SHA-256 expectations for mirror key ${item.key}: ${existing.expectedSha256} vs ${item.expectedSha256}`,
      );
    }
    if (
      existing.expectedBytes &&
      item.expectedBytes &&
      existing.expectedBytes !== item.expectedBytes
    ) {
      throw Error(
        `Conflicting byte length expectations for mirror key ${item.key}: ${existing.expectedBytes} vs ${item.expectedBytes}`,
      );
    }
    byKey.set(item.key, {
      ...existing,
      priority: existing.priority === 'required' || item.priority === 'required' ? 'required' : existing.priority,
      localFile: existing.localFile || item.localFile,
      origin: existing.origin || item.origin,
      expectedSha256: existing.expectedSha256 || item.expectedSha256,
      expectedBytes: existing.expectedBytes || item.expectedBytes,
      releaseTag: existing.releaseTag || item.releaseTag,
      releaseAssetName: existing.releaseAssetName || item.releaseAssetName,
    });
  }
  return [...byKey.values()];
}

export async function runMirrorSync({
  repoRoot,
  publish = false,
  dryRun = !publish,
  requireBoth = false,
  includeShared = true,
  includeExternal = true,
  categories,
  explicitAssets = [],
  releaseDirs = [],
  syncReleaseTags = [],
  syncRecentReleases = 0,
  syncObs = false,
  includePrereleases = true,
  reconcile = true,
  verifyHashes = false,
  forceReleaseOverwrite = false,
  downloadsOnly = false,
  r2 = null,
  github = null,
  fetchFn = fetch,
  maxGithubAssets = MAX_GITHUB_RELEASE_ASSETS,
  maxGithubAssetBytes = MAX_GITHUB_ASSET_BYTES,
  logger = console,
} = {}) {
  const effectiveDryRun = Boolean(dryRun || !publish);

  if (requireBoth && (!r2 || !github)) {
    const missing = [!r2 && 'Cloudflare R2 (R2_STORAGE)', !github && 'GitHub (GH_TOKEN / gh auth)']
      .filter(Boolean)
      .join(' and ');
    throw Error(`--require-both failed: missing ${missing}`);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-mirror-sync-'));
  const report = {
    mode: effectiveDryRun ? 'dry-run' : 'publish',
    targets: {r2: Boolean(r2), github: Boolean(github)},
    contentAddressed: {
      total: 0,
      alreadySynced: [],
      validatedOffline: [],
      uploadedR2: [],
      uploadedGitHub: [],
      verifiedHashes: [],
      skippedGitHubCap: [],
      skippedGitHubOversized: [],
      plannedR2: [],
      plannedGitHub: [],
    },
    reconciled: {
      r2ToGitHub: [],
      gitHubToR2: [],
      verifiedPairs: [],
      skippedGitHubCap: [],
      skippedGitHubOversized: [],
    },
    releases: [],
    warnings: [],
  };

  try {
    // 1. Load manifest entries (catalog + external) + explicit --asset entries.
    const desired = await loadAllManifestEntries(repoRoot, {
      includeShared,
      includeExternal,
      categories,
    });
    if (syncObs) {
      if (!github) throw Error('--sync-obs requires GitHub access');
      const policy = path.join(repoRoot, 'resources/assets/obs-release-policy.json');
      const {version} = JSON.parse(await fs.readFile(policy, 'utf8'));
      if (version !== null && !/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid OBS release policy');
      desired.push(...obsMirrorEntries(await github.getObsRelease(version), version));
    }

    for (const explicit of explicitAssets) {
      const expected = explicit.sha256 === '-' ? null : explicit.sha256;
      const key = mirrorObjectKey(explicit.origin, expected ?? undefined);
      if (!(await fileExists(explicit.file))) {
        throw Error(`Missing explicit --asset file: ${explicit.file}`);
      }
      const stats = await fileStatsAndHash(explicit.file);
      if (expected && stats.sha256 !== expected) {
        throw Error(
          `SHA-256 mismatch for explicit --asset ${key}: expected ${expected}, got ${stats.sha256}`,
        );
      }
      desired.push({
        id: `explicit:${path.basename(explicit.file)}`,
        key,
        kind: 'explicit',
        category: 'explicit',
        priority: 'required',
        localFile: path.resolve(explicit.file),
        origin: explicit.origin,
        expectedSha256: expected,
        expectedBytes: stats.bytes,
        sourceFile: 'cli:--asset',
      });
    }

    // 2. Collect local --release-dir plans.
    const releasePlans = [];
    for (const dirSpec of releaseDirs) {
      const plan = await collectReleaseDirPlan(dirSpec.directory, {
        releaseTag: dirSpec.releaseTag,
        isStable: dirSpec.isStable,
        forceOverwrite: forceReleaseOverwrite || Boolean(dirSpec.forceOverwrite),
      });
      releasePlans.push(plan);
      desired.push(...plan.contentAddressed);
    }

    // 3. Collect existing GitHub releases to sync (--sync-release / --sync-releases).
    const requestedTags = new Set(syncReleaseTags.filter(Boolean));
    if (syncRecentReleases > 0) {
      if (!github) {
        throw Error('--sync-releases requires GitHub access');
      }
      const recent = await github.listReleases({
        limit: syncRecentReleases,
        includePrereleases,
      });
      for (const rel of recent) {
        requestedTags.add(rel.tagName);
      }
    }
    if (requestedTags.size > 0) {
      if (!github) {
        throw Error('--sync-release requires GitHub access');
      }
      const latestStableTag = await github.getLatestStableTag();
      for (const tag of requestedTags) {
        if (tag === ASSETS_RELEASE_TAG) continue;
        const plan = await collectGitHubReleasePlan({
          tag,
          github,
          tmpDir,
          latestStableTag,
          forceOverwrite: forceReleaseOverwrite,
        });
        releasePlans.push(plan);
        desired.push(...plan.contentAddressed);
      }
    }

    const mergedDesired = mergeDesiredItems(desired);
    report.contentAddressed.total = mergedDesired.length;

    // Validate all locally present files immediately (even in offline dry-run!).
    const localMetadata = new Map();
    for (const item of mergedDesired) {
      if (item.localFile && (await fileExists(item.localFile))) {
        const stats = await fileStatsAndHash(item.localFile);
        if (item.expectedBytes !== null && stats.bytes !== item.expectedBytes) {
          throw Error(
            `Size mismatch for ${item.id} (${item.localFile}): expected ${item.expectedBytes}, got ${stats.bytes}`,
          );
        }
        if (item.expectedSha256 && stats.sha256 !== item.expectedSha256) {
          throw Error(
            `SHA-256 mismatch for ${item.id} (${item.localFile}): expected ${item.expectedSha256}, got ${stats.sha256}`,
          );
        }
        localMetadata.set(item.key, stats);
      } else if (item.kind === 'catalog' && !item.origin && !r2 && !github) {
        throw Error(`Missing local publish source and origin for catalog entry: ${item.id}`);
      }
    }

    // 4. Query remote inventories.
    const r2Inventory = r2 ? await r2.listObjects(R2_DOWNLOADS_SUBPATH) : new Map();
    let ghRelease = null;
    let ghInventory = new Map();
    let ghBrokenAssets = new Map();
    if (github) {
      ghRelease = await github.ensureAssetsRelease({dryRun: effectiveDryRun});
      ghInventory = new Map(ghRelease.assets);
      ghBrokenAssets = new Map(ghRelease.brokenAssets || []);
    }

    const stageDir = path.join(tmpDir, 'stage');
    await fs.mkdir(stageDir, {recursive: true});

    const pendingGitHubUploads = [];
    let pendingGitHubBytes = 0;

    async function flushGitHubUploads() {
      if (!pendingGitHubUploads.length) return;
      const batch = pendingGitHubUploads.splice(0, pendingGitHubUploads.length);
      pendingGitHubBytes = 0;
      for (const entry of batch) {
        const broken = ghBrokenAssets.get(entry.key);
        if (broken?.id) {
          logger.warn(`Removing incomplete GitHub asset before upload: ${entry.key}`);
          await github.deleteAsset(broken.id);
          ghBrokenAssets.delete(entry.key);
        }
      }
      await github.uploadAssets(
        github.assetsTag || ASSETS_RELEASE_TAG,
        batch.map(entry => entry.filePath),
      );
      for (const entry of batch) {
        ghInventory.set(entry.key, {
          name: entry.key,
          size: entry.bytes,
          digest: entry.sha256,
          state: 'uploaded',
        });
        if (entry.isReconcile) {
          report.reconciled.r2ToGitHub.push(entry.key);
        } else {
          report.contentAddressed.uploadedGitHub.push(entry.key);
        }
        if (entry.cleanup) {
          await fs.rm(entry.filePath, {force: true}).catch(() => {});
        }
      }
    }

    async function queueGitHubUpload({key, filePath, bytes, sha256, priority, isReconcile = false}) {
      if (bytes > maxGithubAssetBytes) {
        const msg = `Skipping GitHub upload for ${key} (${bytes} bytes exceeds 2 GiB limit)`;
        if (priority === 'required') {
          throw Error(msg);
        }
        logger.warn(msg);
        report.warnings.push(msg);
        (isReconcile ? report.reconciled : report.contentAddressed).skippedGitHubOversized.push(key);
        return false;
      }
      if (ghInventory.size + pendingGitHubUploads.length >= maxGithubAssets) {
        const msg = `GitHub ${ASSETS_RELEASE_TAG} reached safety cap (${maxGithubAssets} assets); skipping ${key}`;
        if (priority === 'required') {
          throw Error(msg);
        }
        logger.warn(msg);
        report.warnings.push(msg);
        (isReconcile ? report.reconciled : report.contentAddressed).skippedGitHubCap.push(key);
        return false;
      }
      const uploadCopy = path.join(stageDir, key);
      if (path.resolve(filePath) !== path.resolve(uploadCopy)) {
        await fs.copyFile(filePath, uploadCopy);
      }
      pendingGitHubUploads.push({
        key,
        filePath: uploadCopy,
        bytes,
        sha256,
        isReconcile,
        cleanup: true,
      });
      pendingGitHubBytes += bytes;
      if (
        pendingGitHubUploads.length >= GITHUB_UPLOAD_CHUNK_SIZE ||
        pendingGitHubBytes >= MAX_PENDING_STAGE_BYTES
      ) {
        await flushGitHubUploads();
      }
      return true;
    }

    async function stageVerifiedBytes(item, {hasR2, hasGh}) {
      const stagedPath = path.join(stageDir, `fetch-${item.key}`);
      let sourcePath = null;
      let stats = null;
      let tempCreated = false;

      try {
        if (item.localFile && localMetadata.has(item.key)) {
          sourcePath = item.localFile;
          stats = localMetadata.get(item.key);
        } else if (hasGh && github) {
          await github.downloadAsset(github.assetsTag || ASSETS_RELEASE_TAG, item.key, stagedPath);
          tempCreated = true;
          sourcePath = stagedPath;
          stats = await fileStatsAndHash(stagedPath);
        } else if (hasR2 && r2) {
          await r2.downloadObject(`${R2_DOWNLOADS_SUBPATH}/${item.key}`, stagedPath);
          tempCreated = true;
          sourcePath = stagedPath;
          stats = await fileStatsAndHash(stagedPath);
        } else if (item.releaseTag && item.releaseAssetName && github) {
          await github.downloadAsset(item.releaseTag, item.releaseAssetName, stagedPath);
          tempCreated = true;
          sourcePath = stagedPath;
          stats = await fileStatsAndHash(stagedPath);
        } else if (item.origin) {
          const ownR2Path = r2 ? r2OriginObjectPath(item.origin) : null;
          if (ownR2Path) {
            try {
              await r2.downloadObject(ownR2Path, stagedPath);
              tempCreated = true;
              sourcePath = stagedPath;
              stats = await fileStatsAndHash(stagedPath);
            } catch {
              await fs.rm(stagedPath, {force: true}).catch(() => {});
              stats = await fetchToFile(item.origin, stagedPath, {
                fetchFn,
                maxBytes: maxGithubAssetBytes,
              });
              tempCreated = true;
              sourcePath = stagedPath;
            }
          } else {
            stats = await fetchToFile(item.origin, stagedPath, {
              fetchFn,
              maxBytes: maxGithubAssetBytes,
            });
            tempCreated = true;
            sourcePath = stagedPath;
          }
        } else {
          throw Error(`No available source to stage ${item.id} (${item.key})`);
        }

        if (stats.bytes <= 0) {
          throw Error(`Staged asset ${item.id} (${item.key}) is empty`);
        }
        if (item.expectedBytes !== null && stats.bytes !== item.expectedBytes) {
          throw Error(
            `Byte length mismatch for ${item.id} (${item.key}): expected ${item.expectedBytes}, got ${stats.bytes}`,
          );
        }
        if (item.expectedSha256 && stats.sha256 !== item.expectedSha256) {
          throw Error(
            `SHA-256 mismatch for ${item.id} (${item.key}): expected ${item.expectedSha256}, got ${stats.sha256}`,
          );
        }
        return {filePath: sourcePath, stats, tempCreated};
      } catch (error) {
        if (tempCreated) {
          await fs.rm(stagedPath, {force: true}).catch(() => {});
        }
        throw error;
      }
    }

    async function verifyExistingMirrorBytes(item, {r2Obj, ghObj, localStats}) {
      // Fast metadata checks first (always run, even in dry-run!).
      if (item.expectedBytes !== null) {
        if (r2Obj && r2Obj.size !== item.expectedBytes) {
          throw Error(
            `R2 size mismatch for ${item.key}: expected ${item.expectedBytes}, got ${r2Obj.size}`,
          );
        }
        if (ghObj && ghObj.size !== item.expectedBytes) {
          throw Error(
            `GitHub size mismatch for ${item.key}: expected ${item.expectedBytes}, got ${ghObj.size}`,
          );
        }
      }
      if (r2Obj && ghObj && r2Obj.size !== ghObj.size) {
        throw Error(
          `Mirror size drift for ${item.key}: R2 has ${r2Obj.size} bytes, GitHub has ${ghObj.size} bytes`,
        );
      }
      if (localStats) {
        if (r2Obj && r2Obj.size !== localStats.bytes) {
          throw Error(
            `R2 size mismatch against local source for ${item.key}: local ${localStats.bytes}, R2 ${r2Obj.size}`,
          );
        }
        if (ghObj && ghObj.size !== localStats.bytes) {
          throw Error(
            `GitHub size mismatch against local source for ${item.key}: local ${localStats.bytes}, GitHub ${ghObj.size}`,
          );
        }
      }
      const expectedHash = item.expectedSha256 || localStats?.sha256 || null;
      if (ghObj?.digest && expectedHash && ghObj.digest !== expectedHash) {
        throw Error(
          `GitHub SHA-256 mismatch for ${item.key}: expected ${expectedHash}, got ${ghObj.digest}`,
        );
      }

      if (!verifyHashes || (!r2Obj && !ghObj)) {
        return;
      }

      // Deep byte-level verification when --verify-hashes is requested.
      let r2Hash = null;
      let ghHash = null;
      if (r2Obj && r2) {
        const tmp = path.join(stageDir, `verify-r2-${item.key}`);
        try {
          await r2.downloadObject(`${R2_DOWNLOADS_SUBPATH}/${item.key}`, tmp);
          r2Hash = await fileSha256(tmp);
        } finally {
          await fs.rm(tmp, {force: true}).catch(() => {});
        }
      }
      if (ghObj && github) {
        const tmp = path.join(stageDir, `verify-gh-${item.key}`);
        try {
          await github.downloadAsset(github.assetsTag || ASSETS_RELEASE_TAG, item.key, tmp);
          ghHash = await fileSha256(tmp);
        } finally {
          await fs.rm(tmp, {force: true}).catch(() => {});
        }
      }
      if (expectedHash && r2Hash && r2Hash !== expectedHash) {
        throw Error(`R2 SHA-256 mismatch for ${item.key}: expected ${expectedHash}, got ${r2Hash}`);
      }
      if (expectedHash && ghHash && ghHash !== expectedHash) {
        throw Error(
          `GitHub SHA-256 mismatch for ${item.key}: expected ${expectedHash}, got ${ghHash}`,
        );
      }
      if (r2Hash && ghHash && r2Hash !== ghHash) {
        throw Error(`R2 vs GitHub SHA-256 drift for ${item.key}: R2=${r2Hash}, GitHub=${ghHash}`);
      }
      report.contentAddressed.verifiedHashes.push(item.key);
    }

    // 5. Phase 1: Sync every desired content-addressed item to BOTH R2 and GitHub.
    const desiredKeys = new Set(mergedDesired.map(item => item.key));
    for (const item of mergedDesired) {
      const r2Obj = r2 ? r2Inventory.get(item.key) : undefined;
      const ghObj = github ? ghInventory.get(item.key) : undefined;
      const localStats = localMetadata.get(item.key) ?? null;

      await verifyExistingMirrorBytes(item, {r2Obj, ghObj, localStats});

      const needsR2 = Boolean(r2 && !r2Obj);
      const needsGh = Boolean(github && !ghObj);

      if (!needsR2 && !needsGh) {
        if (!r2 && !github) {
          report.contentAddressed.validatedOffline.push(item.key);
        } else {
          report.contentAddressed.alreadySynced.push(item.key);
        }
        continue;
      }

      if (effectiveDryRun) {
        // Test the same source as publication before declaring an absent
        // object recoverable. An inventory-only dry run stays inexpensive.
        let bytes = localStats?.bytes ?? r2Obj?.size ?? item.expectedBytes;
        if (verifyHashes && !r2Obj && !ghObj) {
          const staged = await stageVerifiedBytes(item, {hasR2: false, hasGh: false});
          bytes = staged.stats.bytes;
          if (staged.tempCreated) await fs.rm(staged.filePath, {force: true});
          report.contentAddressed.verifiedHashes.push(item.key);
        }
        if (needsGh && requireBoth && (item.priority === 'required' || releaseDirs.length || downloadsOnly)) {
          if (ghInventory.size + report.contentAddressed.plannedGitHub.length >= maxGithubAssets) {
            throw Error(`GitHub ${ASSETS_RELEASE_TAG} would exceed its safety cap (${maxGithubAssets} assets) at ${item.key}`);
          }
          if (bytes > maxGithubAssetBytes) throw Error(`GitHub upload too large for ${item.key} (${bytes} bytes)`);
        }
        if (needsR2) report.contentAddressed.plannedR2.push(item.key);
        if (needsGh) report.contentAddressed.plannedGitHub.push(item.key);
        continue;
      }

      const staged = await stageVerifiedBytes(item, {
        hasR2: Boolean(r2Obj),
        hasGh: Boolean(ghObj),
      });
      try {
        // If one mirror already had the object AND we staged from local/origin, verify
        // the existing mirror's hash matches the staged bytes before uploading elsewhere.
        if (r2Obj && !staged.tempCreated && r2) {
          if (r2Obj.size !== staged.stats.bytes) {
            throw Error(`R2 already has different size for ${item.key}`);
          }
          const checkPath = path.join(stageDir, `check-r2-${item.key}`);
          try {
            await r2.downloadObject(`${R2_DOWNLOADS_SUBPATH}/${item.key}`, checkPath);
            if ((await fileSha256(checkPath)) !== staged.stats.sha256) {
              throw Error(`R2 already has different bytes for mirror object ${item.key}`);
            }
          } finally {
            await fs.rm(checkPath, {force: true}).catch(() => {});
          }
        }
        if (ghObj && !staged.tempCreated && github) {
          if (ghObj.size !== staged.stats.bytes) {
            throw Error(`GitHub already has different size for ${item.key}`);
          }
          if (ghObj.digest) {
            if (ghObj.digest !== staged.stats.sha256) {
              throw Error(`GitHub already has different bytes for mirror object ${item.key}`);
            }
          } else {
            const checkPath = path.join(stageDir, `check-gh-${item.key}`);
            try {
              await github.downloadAsset(github.assetsTag || ASSETS_RELEASE_TAG, item.key, checkPath);
              if ((await fileSha256(checkPath)) !== staged.stats.sha256) {
                throw Error(`GitHub already has different bytes for mirror object ${item.key}`);
              }
            } finally {
              await fs.rm(checkPath, {force: true}).catch(() => {});
            }
          }
        }

        if (needsR2) {
          await r2.uploadObject(staged.filePath, `${R2_DOWNLOADS_SUBPATH}/${item.key}`, {
            immutable: true,
          });
          r2Inventory.set(item.key, {name: item.key, size: staged.stats.bytes});
          report.contentAddressed.uploadedR2.push(item.key);
        }

        if (needsGh) {
          await queueGitHubUpload({
            key: item.key,
            filePath: staged.filePath,
            bytes: staged.stats.bytes,
            sha256: staged.stats.sha256,
            // A new release must have both download targets before going live.
            // Backfills can still skip optional copies when the catalog is full.
            priority: downloadsOnly && requireBoth ? 'required' : item.priority,
          });
        }
      } finally {
        if (staged.tempCreated) {
          await fs.rm(staged.filePath, {force: true}).catch(() => {});
        }
      }
    }

    // 6. Phase 2: Bidirectional drift reconciliation between R2 downloads/v1 and GitHub gsm-assets-v1.
    if (reconcile && r2 && github) {
      const allRemoteKeys = new Set([...r2Inventory.keys(), ...ghInventory.keys()]);
      for (const key of [...allRemoteKeys].sort()) {
        if (desiredKeys.has(key)) continue;
        const r2Obj = r2Inventory.get(key);
        const ghObj = ghInventory.get(key);

        if (r2Obj && ghObj) {
          if (r2Obj.size !== ghObj.size) {
            throw Error(
              `Drift mismatch for ${key}: R2 has ${r2Obj.size} bytes, GitHub has ${ghObj.size} bytes`,
            );
          }
          if (verifyHashes) {
            const r2Tmp = path.join(stageDir, `reconcile-r2-${key}`);
            const ghTmp = path.join(stageDir, `reconcile-gh-${key}`);
            try {
              await r2.downloadObject(`${R2_DOWNLOADS_SUBPATH}/${key}`, r2Tmp);
              await github.downloadAsset(github.assetsTag || ASSETS_RELEASE_TAG, key, ghTmp);
              const [r2Hash, ghHash] = await Promise.all([fileSha256(r2Tmp), fileSha256(ghTmp)]);
              if (r2Hash !== ghHash) {
                throw Error(
                  `Drift SHA-256 mismatch for ${key}: R2=${r2Hash}, GitHub=${ghHash}`,
                );
              }
              report.reconciled.verifiedPairs.push(key);
            } finally {
              await fs.rm(r2Tmp, {force: true}).catch(() => {});
              await fs.rm(ghTmp, {force: true}).catch(() => {});
            }
          }
          continue;
        }

        if (ghObj && !r2Obj) {
          if (effectiveDryRun) {
            report.reconciled.gitHubToR2.push(key);
            continue;
          }
          const tmp = path.join(stageDir, `reconcile-from-gh-${key}`);
          try {
            await github.downloadAsset(github.assetsTag || ASSETS_RELEASE_TAG, key, tmp);
            const stats = await fileStatsAndHash(tmp);
            if (ghObj.digest && stats.sha256 !== ghObj.digest) {
              throw Error(
                `GitHub asset ${key} failed SHA-256 check during reconciliation: expected ${ghObj.digest}, got ${stats.sha256}`,
              );
            }
            await r2.uploadObject(tmp, `${R2_DOWNLOADS_SUBPATH}/${key}`, {immutable: true});
            r2Inventory.set(key, {name: key, size: stats.bytes});
            report.reconciled.gitHubToR2.push(key);
          } finally {
            await fs.rm(tmp, {force: true}).catch(() => {});
          }
        } else if (r2Obj && !ghObj) {
          if (r2Obj.size > maxGithubAssetBytes) {
            const msg = `Skipping R2->GitHub reconcile for ${key} (${r2Obj.size} bytes exceeds 2 GiB limit)`;
            logger.warn(msg);
            report.warnings.push(msg);
            report.reconciled.skippedGitHubOversized.push(key);
            continue;
          }
          if (ghInventory.size + pendingGitHubUploads.length >= maxGithubAssets) {
            const msg = `GitHub ${ASSETS_RELEASE_TAG} reached safety cap (${maxGithubAssets} assets); skipping R2->GitHub reconcile for ${key}`;
            logger.warn(msg);
            report.warnings.push(msg);
            report.reconciled.skippedGitHubCap.push(key);
            continue;
          }
          if (effectiveDryRun) {
            report.reconciled.r2ToGitHub.push(key);
            continue;
          }
          const tmp = path.join(stageDir, `reconcile-from-r2-${key}`);
          try {
            await r2.downloadObject(`${R2_DOWNLOADS_SUBPATH}/${key}`, tmp);
            const stats = await fileStatsAndHash(tmp);
            await queueGitHubUpload({
              key,
              filePath: tmp,
              bytes: stats.bytes,
              sha256: stats.sha256,
              priority: 'release',
              isReconcile: true,
            });
          } finally {
            await fs.rm(tmp, {force: true}).catch(() => {});
          }
        }
      }
    }

    if (!effectiveDryRun && github) {
      await flushGitHubUploads();
      await github.finalizeAssetsRelease();
    }

    // A cancelled draft may reuse its version with different signed bytes. Only
    // the content-addressed objects can safely be staged before publication.
    if (downloadsOnly) return report;

    // 7. Phase 3: Mirror EVERY release artifact to R2 `releases/<tag>/` (+ `releases/latest/` for stable).
    for (const plan of releasePlans) {
      const releaseSummary = {
        tag: plan.tag,
        isStable: plan.isStable,
        totalFiles: plan.releaseFiles.length,
        uploadedVersioned: [],
        uploadedLatest: [],
        alreadySynced: [],
        plannedVersioned: [],
        plannedLatest: [],
      };

      const versionedPrefix = `${R2_RELEASES_SUBPATH}/${plan.tag}`;
      const existingVersioned = r2 ? await r2.listObjects(versionedPrefix) : new Map();
      const needsLatestUpload = Boolean(r2 && plan.isStable);
      const existingLatest =
        needsLatestUpload ? await r2.listObjects(`${R2_RELEASES_SUBPATH}/latest`) : new Map();

      // Publish the feeds only once all of their referenced files are available.
      for (const file of plan.releaseFiles.toSorted((a, b) => Number(a.mutable) - Number(b.mutable))) {
        const remoteVersioned = existingVersioned.get(file.name);
        const localSize =
          file.localFile && (await fileExists(file.localFile))
            ? (await fs.stat(file.localFile)).size
            : file.size ?? null;

        let needsVersionedUpload = false;
        if (r2) {
          if (!remoteVersioned) {
            needsVersionedUpload = true;
          } else if (file.mutable || plan.forceOverwrite) {
            needsVersionedUpload = true;
          } else if (localSize !== null && remoteVersioned.size !== localSize) {
            throw Error(
              `R2 release asset size mismatch for ${plan.tag}/${file.name}: R2 has ${remoteVersioned.size} bytes, source has ${localSize} bytes`,
            );
          }
        }

        if (!needsVersionedUpload && !needsLatestUpload) {
          releaseSummary.alreadySynced.push(file.name);
          continue;
        }

        if (effectiveDryRun) {
          if (needsVersionedUpload) releaseSummary.plannedVersioned.push(file.name);
          if (needsLatestUpload) releaseSummary.plannedLatest.push(file.name);
          continue;
        }

        // Stage release file if it isn't already on local disk.
        let filePath = file.localFile;
        let tempFile = null;
        try {
          if (!filePath) {
            tempFile = path.join(stageDir, `rel-${plan.tag}-${file.name}`);
            if (github) {
              await github.downloadAsset(plan.tag, file.name, tempFile);
            } else if (file.url) {
              await fetchToFile(file.url, tempFile, {fetchFn});
            } else {
              throw Error(`Cannot source release file ${plan.tag}/${file.name}`);
            }
            filePath = tempFile;
          }

          // For mutable release metadata already on R2, skip upload if bytes are identical!
          let shouldUploadVersioned = needsVersionedUpload;
          if (shouldUploadVersioned && remoteVersioned && file.mutable) {
            const existingTmp = path.join(stageDir, `rel-check-${plan.tag}-${file.name}`);
            try {
              await r2.downloadObject(`${versionedPrefix}/${file.name}`, existingTmp);
              const [existingHash, nextHash] = await Promise.all([
                fileSha256(existingTmp),
                fileSha256(filePath),
              ]);
              if (existingHash === nextHash) {
                shouldUploadVersioned = false;
              }
            } finally {
              await fs.rm(existingTmp, {force: true}).catch(() => {});
            }
          }

          if (shouldUploadVersioned) {
            await r2.uploadObject(filePath, `${versionedPrefix}/${file.name}`, {
              immutable: !file.mutable && !plan.forceOverwrite,
            });
            releaseSummary.uploadedVersioned.push(file.name);
          } else if (r2 && !needsLatestUpload) {
            releaseSummary.alreadySynced.push(file.name);
          }

          if (needsLatestUpload) {
            const remoteLatest = existingLatest.get(file.name);
            let shouldUploadLatest = true;
            if (remoteLatest && (await fs.stat(filePath)).size === remoteLatest.size) {
              const latestTmp = path.join(stageDir, `rel-latest-check-${file.name}`);
              try {
                await r2.downloadObject(`${R2_RELEASES_SUBPATH}/latest/${file.name}`, latestTmp);
                const [existingHash, nextHash] = await Promise.all([
                  fileSha256(latestTmp),
                  fileSha256(filePath),
                ]);
                if (existingHash === nextHash) {
                  shouldUploadLatest = false;
                }
              } finally {
                await fs.rm(latestTmp, {force: true}).catch(() => {});
              }
            }
            if (shouldUploadLatest) {
              await r2.uploadObject(filePath, `${R2_RELEASES_SUBPATH}/latest/${file.name}`, {
                immutable: false,
              });
              releaseSummary.uploadedLatest.push(file.name);
            } else if (!shouldUploadVersioned) {
              releaseSummary.alreadySynced.push(file.name);
            }
          }
        } finally {
          if (tempFile) {
            await fs.rm(tempFile, {force: true}).catch(() => {});
          }
        }
      }

      report.releases.push(releaseSummary);
    }

    return report;
  } finally {
    if (path.dirname(await fs.realpath(tmpDir)) === (await fs.realpath(os.tmpdir()))) {
      await fs.rm(tmpDir, {recursive: true, force: true});
    }
  }
}

export function formatSummaryMarkdown(report) {
  const lines = [
    `## Artifact Mirror Report (\`${report.mode}\`)`,
    '',
    `- **Targets**: R2=${report.targets.r2 ? 'enabled' : 'disabled'}, GitHub (\`${ASSETS_RELEASE_TAG}\`)=${report.targets.github ? 'enabled' : 'disabled'}`,
    `- **Content-addressed assets**: ${report.contentAddressed.total} total, ${report.contentAddressed.alreadySynced.length} already synced${report.contentAddressed.validatedOffline.length ? `, ${report.contentAddressed.validatedOffline.length} validated offline` : ''}`,
  ];
  if (report.mode === 'dry-run') {
    lines.push(
      `- **Planned uploads**: R2=${report.contentAddressed.plannedR2.length}, GitHub=${report.contentAddressed.plannedGitHub.length}`,
    );
  } else {
    lines.push(
      `- **Uploaded**: R2=${report.contentAddressed.uploadedR2.length}, GitHub=${report.contentAddressed.uploadedGitHub.length}`,
    );
  }
  if (report.contentAddressed.verifiedHashes.length) {
    lines.push(`- **Deep hash verifications**: ${report.contentAddressed.verifiedHashes.length}`);
  }
  lines.push(
    `- **Drift reconciliation**: GitHub->R2=${report.reconciled.gitHubToR2.length}, R2->GitHub=${report.reconciled.r2ToGitHub.length}, verified pairs=${report.reconciled.verifiedPairs.length}`,
  );
  if (report.releases.length) {
    lines.push('', '### Release Mirrors (R2 `releases/<tag>/`)');
    for (const rel of report.releases) {
      const detail =
        report.mode === 'dry-run'
          ? `planned versioned=${rel.plannedVersioned.length}, planned latest=${rel.plannedLatest.length}`
          : `uploaded versioned=${rel.uploadedVersioned.length}, uploaded latest=${rel.uploadedLatest.length}, unchanged=${rel.alreadySynced.length}`;
      lines.push(`- \`${rel.tag}\` (${rel.isStable ? 'stable' : 'prerelease'}, ${rel.totalFiles} assets): ${detail}`);
    }
  }
  if (report.warnings.length) {
    lines.push('', '### Warnings');
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
