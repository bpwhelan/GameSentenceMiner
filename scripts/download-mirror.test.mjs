import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {
  ASSETS_RELEASE_TAG,
  GITHUB_UPLOAD_CHUNK_SIZE,
  R2_DOWNLOADS_SUBPATH,
  R2_RELEASES_SUBPATH,
  catalogObjectKey,
  collectReleaseDirPlan,
  createR2Backend,
  fetchToFile,
  loadAllManifestEntries,
  mirrorObjectKey,
  mirrorSources,
  obsMirrorEntries,
  r2OriginObjectPath,
  resolveR2Credentials,
  runMirrorSync,
  sha256Hex,
} from './download-mirror.mjs';
import {parseCliArgs} from './publish-download-assets.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function createInMemoryR2(initial = {}) {
  // Map<fullPath, Buffer> where fullPath is e.g. 'downloads/v1/<key>' or 'releases/v1.0.0/<name>'
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'));
  }
  const uploads = [];
  const downloads = [];
  return {
    name: 'r2',
    store,
    uploads,
    downloads,
    async listObjects(subpath) {
      const prefix = subpath ? `${subpath.replace(/\/+$/, '')}/` : '';
      const result = new Map();
      for (const [fullPath, buf] of store.entries()) {
        if (!fullPath.startsWith(prefix)) continue;
        const rest = fullPath.slice(prefix.length);
        if (rest.includes('/')) continue;
        result.set(rest, {name: rest, size: buf.length});
      }
      return result;
    },
    async downloadObject(remotePath, destFile) {
      const buf = store.get(remotePath);
      if (!buf) throw Error(`R2 object not found: ${remotePath}`);
      downloads.push(remotePath);
      await fs.mkdir(path.dirname(destFile), {recursive: true});
      await fs.writeFile(destFile, buf);
    },
    async uploadObject(localFile, remotePath, {immutable = true} = {}) {
      const buf = await fs.readFile(localFile);
      if (immutable && store.has(remotePath) && !store.get(remotePath).equals(buf)) {
        throw Error(`Immutable R2 object collision: ${remotePath}`);
      }
      store.set(remotePath, buf);
      uploads.push({remotePath, immutable, size: buf.length});
    },
  };
}

function createInMemoryGitHub({releases = {}, latestStableTag = null, includeDigest = true} = {}) {
  // releases: Record<tag, { isDraft?, isPrerelease?, assets: Record<name, Buffer|string|{bytes, state?, digest?}> }>
  const state = new Map();
  let nextId = 1;
  for (const [tag, spec] of Object.entries(releases)) {
    const assets = new Map();
    const brokenAssets = new Map();
    for (const [name, raw] of Object.entries(spec.assets || {})) {
      const entry =
        raw && typeof raw === 'object' && !Buffer.isBuffer(raw)
          ? raw
          : {bytes: Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')};
      const bytes = Buffer.isBuffer(entry.bytes) ? entry.bytes : Buffer.from(entry.bytes, 'utf8');
      const asset = {
        id: nextId++,
        name,
        size: bytes.length,
        bytes,
        url: `https://github.com/bpwhelan/GameSentenceMiner/releases/download/${tag}/${name}`,
        digest: entry.digest !== undefined ? entry.digest : includeDigest ? sha256Hex(bytes) : null,
        state: entry.state || 'uploaded',
      };
      if (asset.state !== 'uploaded') {
        brokenAssets.set(name, asset);
      } else {
        assets.set(name, asset);
      }
    }
    state.set(tag, {
      id: nextId++,
      tagName: tag,
      isDraft: Boolean(spec.isDraft),
      isPrerelease: Boolean(spec.isPrerelease),
      assets,
      brokenAssets,
    });
  }

  const uploadBatches = [];
  const deletedAssetIds = [];
  let finalized = 0;

  return {
    name: 'github',
    assetsTag: ASSETS_RELEASE_TAG,
    state,
    uploadBatches,
    deletedAssetIds,
    get finalized() {
      return finalized;
    },
    async checkAuth() {
      return true;
    },
    async ensureAssetsRelease({dryRun = false} = {}) {
      if (!state.has(ASSETS_RELEASE_TAG)) {
        if (dryRun) {
          return {
            id: null,
            tagName: ASSETS_RELEASE_TAG,
            isDraft: true,
            isPrerelease: true,
            assets: new Map(),
            brokenAssets: new Map(),
          };
        }
        state.set(ASSETS_RELEASE_TAG, {
          id: nextId++,
          tagName: ASSETS_RELEASE_TAG,
          isDraft: true,
          isPrerelease: true,
          assets: new Map(),
          brokenAssets: new Map(),
        });
      }
      return state.get(ASSETS_RELEASE_TAG);
    },
    async finalizeAssetsRelease() {
      const rel = state.get(ASSETS_RELEASE_TAG);
      if (rel) rel.isDraft = false;
      finalized += 1;
    },
    async getRelease(tag) {
      return state.get(tag) || null;
    },
    async getLatestStableTag() {
      return latestStableTag;
    },
    async listReleases({limit = 10, includePrereleases = true} = {}) {
      return [...state.values()]
        .filter(
          rel =>
            !rel.isDraft &&
            rel.tagName !== ASSETS_RELEASE_TAG &&
            (includePrereleases || !rel.isPrerelease),
        )
        .slice(0, limit)
        .map(rel => ({tagName: rel.tagName, isDraft: false, isPrerelease: rel.isPrerelease}));
    },
    async downloadAsset(tag, name, destFile) {
      const asset = state.get(tag)?.assets.get(name);
      if (!asset) throw Error(`GitHub asset not found: ${tag}/${name}`);
      await fs.mkdir(path.dirname(destFile), {recursive: true});
      await fs.writeFile(destFile, asset.bytes);
    },
    async deleteAsset(assetId) {
      deletedAssetIds.push(assetId);
      for (const rel of state.values()) {
        for (const [name, asset] of rel.brokenAssets.entries()) {
          if (asset.id === assetId) rel.brokenAssets.delete(name);
        }
        for (const [name, asset] of rel.assets.entries()) {
          if (asset.id === assetId) rel.assets.delete(name);
        }
      }
    },
    async uploadAssets(tag, filePaths) {
      const rel = state.get(tag);
      if (!rel) throw Error(`GitHub release does not exist: ${tag}`);
      uploadBatches.push(filePaths.map(file => path.basename(file)));
      for (const filePath of filePaths) {
        const name = path.basename(filePath);
        if (rel.assets.has(name) || rel.brokenAssets.has(name)) {
          throw Error(`GitHub asset already exists: ${tag}/${name}`);
        }
        const bytes = await fs.readFile(filePath);
        rel.assets.set(name, {
          id: nextId++,
          name,
          size: bytes.length,
          bytes,
          url: `https://github.com/bpwhelan/GameSentenceMiner/releases/download/${tag}/${name}`,
          digest: includeDigest ? sha256Hex(bytes) : null,
          state: 'uploaded',
        });
      }
    },
  };
}

function createFakeFetch(urlMap) {
  const calls = [];
  const fn = async url => {
    calls.push(url);
    const entry = urlMap[url];
    if (!entry) {
      return {ok: false, status: 404, headers: new Headers(), body: null};
    }
    const bytes = Buffer.isBuffer(entry) ? entry : Buffer.from(entry, 'utf8');
    return {
      ok: true,
      status: 200,
      headers: new Headers({'content-length': String(bytes.length)}),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    };
  };
  fn.calls = calls;
  return fn;
}

async function createMiniRepo(t, {catalog = {}, externalAssets = [], files = {}} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-mirror-repo-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  await fs.mkdir(path.join(dir, 'native/gsm-downloads'), {recursive: true});
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    await fs.mkdir(path.dirname(full), {recursive: true});
    await fs.writeFile(full, content);
  }
  await fs.writeFile(
    path.join(dir, 'native/gsm-downloads/assets.json'),
    JSON.stringify(catalog, null, 2),
  );
  await fs.writeFile(
    path.join(dir, 'native/gsm-downloads/external-assets.json'),
    JSON.stringify({schemaVersion: 1, assets: externalAssets}, null, 2),
  );
  return dir;
}

test('fetchToFile verifies decoded bytes when a server returns gzip despite requesting identity', async t => {
  const dir = await createMiniRepo(t);
  const dest = path.join(dir, 'LICENSE');
  const payload = Buffer.from('license text\n'.repeat(100));
  const encoded = gzipSync(payload);
  let acceptEncoding;
  const server = createServer((request, response) => {
    acceptEncoding = request.headers['accept-encoding'];
    response.writeHead(200, {'Content-Encoding': 'gzip', 'Content-Length': encoded.length});
    response.end(encoded);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/LICENSE`;
  const stats = await fetchToFile(url, dest, {retries: 1});
  assert.equal(acceptEncoding, 'identity');
  assert.deepEqual(stats, {bytes: payload.length, sha256: sha256Hex(payload)});
  assert.deepEqual(await fs.readFile(dest), payload);

  const oversized = path.join(dir, 'oversized');
  await assert.rejects(fetchToFile(url, oversized, {maxBytes: payload.length - 1, retries: 1}), /exceeds/);
  await assert.rejects(fs.stat(oversized), {code: 'ENOENT'});
});

test('fetchToFile still rejects an incomplete unencoded body', async t => {
  const dir = await createMiniRepo(t);
  const dest = path.join(dir, 'LICENSE');
  const fetchFn = async () => new Response('short', {headers: {'Content-Length': '10'}});
  await assert.rejects(
    fetchToFile('https://example.com/LICENSE', dest, {fetchFn, retries: 1}),
    /Incomplete download .* got 5 of 10 bytes/,
  );
  await assert.rejects(fs.stat(dest), {code: 'ENOENT'});
});

test('mirrorObjectKey matches native/gsm-downloads/src/lib.rs rules exactly', () => {
  const digest = sha256Hex('model');
  const ghOrigin = 'https://github.com/bpwhelan/GameSentenceMiner/releases/download/v1.2.3/model.onnx';
  assert.equal(mirrorObjectKey(ghOrigin, digest), `${digest}-model.onnx`);
  assert.deepEqual(mirrorSources(ghOrigin, digest), [
    `https://r2.gamesentenceminer.com/downloads/v1/${digest}-model.onnx`,
    `https://github.com/bpwhelan/GameSentenceMiner/releases/download/gsm-assets-v1/${digest}-model.onnx`,
    ghOrigin,
  ]);

  // Pinned hashes allow any HTTPS host (e.g. NuGet, handy.computer).
  const nuget = 'https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.24.2/microsoft.ml.onnxruntime.1.24.2.nupkg';
  assert.equal(
    mirrorObjectKey(nuget, digest),
    `${digest}-microsoft.ml.onnxruntime.1.24.2.nupkg`,
  );

  // Unpinned origins on allowed hosts derive origin-<sha256(origin)>-<name>.
  const hfOrigin = 'https://huggingface.co/rtr46/meiki.txt.recognition.v0/resolve/main/meiki.text.rec.v0.960x32.onnx';
  assert.equal(
    mirrorObjectKey(hfOrigin, null),
    `origin-${sha256Hex(hfOrigin)}-meiki.text.rec.v0.960x32.onnx`,
  );

  // Rejects disallowed unpinned hosts, /latest/, queries, http, credentials, unsafe names, bad digests.
  assert.throws(() => mirrorObjectKey('https://example.com/file.bin', null), /Unpinned origin/);
  assert.throws(() => mirrorObjectKey('https://api.nuget.org/pkg.nupkg', null), /Unpinned origin/);
  assert.throws(
    () => mirrorObjectKey('https://github.com/owner/repo/releases/latest/download/model.onnx', null),
    /Unpinned origin/,
  );
  assert.throws(
    () => mirrorObjectKey('https://github.com/owner/repo/releases/download/v1/model.onnx?sig=1', null),
    /Unpinned origin/,
  );
  assert.throws(() => mirrorObjectKey('http://github.com/owner/repo/file.bin', digest), /Invalid mirror source/);
  assert.throws(() => mirrorObjectKey('https://user:pass@github.com/owner/repo/file.bin', digest), /Invalid mirror source/);
  assert.throws(() => mirrorObjectKey('https://github.com/owner/repo/bad.', digest), /Invalid mirror source/);
  assert.throws(() => mirrorObjectKey(ghOrigin, 'not-a-sha'), /Invalid SHA-256/);
  assert.throws(() => mirrorObjectKey(ghOrigin, digest.toUpperCase()), /Invalid SHA-256/);
});

test('loads real repository manifests cleanly with zero collisions', async () => {
  const entries = await loadAllManifestEntries(REPO_ROOT);
  const catalogCount = entries.filter(e => e.kind === 'catalog').length;
  const externalCount = entries.filter(e => e.kind === 'external').length;
  assert.equal(catalogCount, 37);
  assert.ok(externalCount >= 30, `Expected at least 30 external entries, got ${externalCount}`);
  assert.equal(new Set(entries.map(e => e.key)).size, entries.length);
});

test('OBS mirrors only official, digest-verified Windows archives and follows the release policy', async t => {
  const tag = '33.0.3';
  const files = {};
  const assets = ['x64', 'arm64'].map(arch => {
    const name = `OBS-Studio-${tag}-Windows-${arch}.zip`;
    const url = `https://github.com/obsproject/obs-studio/releases/download/${tag}/${name}`;
    const bytes = Buffer.from(arch);
    files[url] = bytes;
    return {name, browser_download_url: url, size: bytes.length, state: 'uploaded', digest: 'sha256:' + sha256Hex(bytes)};
  });
  const release = {tag_name: tag, draft: false, prerelease: false, assets};
  const entries = obsMirrorEntries(release, null);
  assert.deepEqual(entries.map(x => x.key), assets.map(a => mirrorObjectKey(a.browser_download_url, a.digest.slice(7))));
  assert.throws(() => obsMirrorEntries(release, '33.0.2'), /Unexpected OBS/);
  for (const field of ['draft', 'prerelease']) {
    assert.throws(() => obsMirrorEntries({...release, [field]: true}, null), /Unexpected OBS/);
  }
  for (const change of [{browser_download_url: 'https://example.org/obs.zip'}, {digest: null}, {size: 0}, {state: 'starter'}]) {
    assert.throws(() => obsMirrorEntries({...release, assets: [{...assets[0], ...change}, assets[1]]}, null), /invalid official OBS/);
  }
  const repoRoot = await createMiniRepo(t, {files: {
    'resources/assets/obs-release-policy.json': JSON.stringify({version: tag}),
  }});
  const github = createInMemoryGitHub();
  github.getObsRelease = async pin => {
    assert.equal(pin, tag);
    return release;
  };
  const options = {repoRoot, github, r2: createInMemoryR2(), syncObs: true, publish: true, fetchFn: createFakeFetch(files)};
  const {contentAddressed} = await runMirrorSync(options);
  assert.deepEqual(contentAddressed.uploadedR2, entries.map(x => x.key));
  assert.deepEqual(contentAddressed.uploadedGitHub, entries.map(x => x.key));
  assert.equal((await runMirrorSync(options)).contentAddressed.alreadySynced.length, 2);
});

test('parseCliArgs parses all mirroring options and rejects invalid arguments', () => {
  const opts = parseCliArgs([
    '--publish',
    '--require-both',
    '--categories',
    'runtime,build',
    '--release-dir',
    'dist/native-release',
    '--release-tag',
    'v2026.12.0',
    '--stable',
    '--downloads-only',
    '--sync-obs',
    '--sync-release',
    'v2026.11.0',
    '--sync-releases',
    '5',
    '--verify-hashes',
    '--force-release-overwrite',
    '--json',
  ]);
  assert.equal(opts.publish, true);
  assert.equal(opts.requireBoth, true);
  assert.deepEqual(opts.categories, ['runtime', 'build']);
  assert.equal(opts.releaseDirs.length, 1);
  assert.equal(opts.releaseDirs[0].releaseTag, 'v2026.12.0');
  assert.equal(opts.releaseDirs[0].isStable, true);
  assert.equal(opts.downloadsOnly, true);
  assert.equal(opts.syncObs, true);
  assert.deepEqual(opts.syncReleaseTags, ['v2026.11.0']);
  assert.equal(opts.syncRecentReleases, 5);
  assert.equal(opts.verifyHashes, true);
  assert.equal(opts.forceReleaseOverwrite, true);
  assert.equal(opts.json, true);

  assert.throws(() => parseCliArgs(['--bogus']), /Unknown argument/);
  assert.throws(() => parseCliArgs(['--release-tag', 'v1.0.0']), /requires exactly one --release-dir/);
});

test('populates catalog + external assets to BOTH R2 and GitHub idempotently and supports dry-run', async t => {
  const localBytes = Buffer.from('vocr-graph-bytes');
  const pinnedExtBytes = Buffer.from('pinned-external-bytes');
  const unpinnedExtBytes = Buffer.from('unpinned-external-bytes');
  const pinnedOrigin = 'https://huggingface.co/rtr46/mida/resolve/rev1/mida.onnx';
  const unpinnedOrigin = 'https://r2.gamesentenceminer.com/DirectLiveCaptions.zip';

  const repoRoot = await createMiniRepo(t, {
    files: {'resources/vocr/model.onnx': localBytes},
    catalog: {
      'vocr/model.onnx': {
        source: 'resources/vocr/model.onnx',
        bytes: localBytes.length,
        sha256: sha256Hex(localBytes),
      },
    },
    externalAssets: [
      {
        id: 'ocr/mida',
        category: 'runtime',
        origin: pinnedOrigin,
        sha256: sha256Hex(pinnedExtBytes),
        sourceFile: 'native/gsm-overlay/src/engines/mida.rs',
      },
      {
        id: 'speech/dlc',
        category: 'runtime',
        origin: unpinnedOrigin,
        sha256: null,
        sourceFile: 'native/gsm-packages/src/speech.rs',
      },
    ],
  });

  const r2 = createInMemoryR2();
  const github = createInMemoryGitHub();
  const fetchFn = createFakeFetch({
    [pinnedOrigin]: pinnedExtBytes,
    [unpinnedOrigin]: unpinnedExtBytes,
  });

  // Dry-run plans all 3 assets without uploading or fetching upstream.
  const dryReport = await runMirrorSync({
    repoRoot,
    dryRun: true,
    requireBoth: true,
    r2,
    github,
    fetchFn,
  });
  assert.equal(dryReport.mode, 'dry-run');
  assert.equal(dryReport.contentAddressed.plannedR2.length, 3);
  assert.equal(dryReport.contentAddressed.plannedGitHub.length, 3);
  assert.equal(r2.uploads.length, 0);
  assert.equal(github.uploadBatches.length, 0);
  assert.equal(fetchFn.calls.length, 0);

  const trial = {repoRoot, dryRun: true, requireBoth: true, verifyHashes: true, r2, github, fetchFn};
  const checked = await runMirrorSync(trial);
  assert.equal(checked.contentAddressed.verifiedHashes.length, 3);
  assert.equal(fetchFn.calls.length, 2);
  await assert.rejects(runMirrorSync({...trial, maxGithubAssets: 2}), /safety cap/);
  await assert.rejects(runMirrorSync({
    ...trial,
    fetchFn: createFakeFetch({[pinnedOrigin]: Buffer.alloc(pinnedExtBytes.length), [unpinnedOrigin]: unpinnedExtBytes}),
  }), /SHA-256 mismatch/);
  assert.equal(r2.uploads.length, 0);
  assert.equal(github.uploadBatches.length, 0);
  assert.equal(github.finalized, 0);

  // Publish populates BOTH R2 and GitHub.
  const pubReport = await runMirrorSync({
    repoRoot,
    publish: true,
    requireBoth: true,
    r2,
    github,
    fetchFn,
  });
  assert.equal(pubReport.contentAddressed.uploadedR2.length, 3);
  assert.equal(pubReport.contentAddressed.uploadedGitHub.length, 3);
  assert.equal(github.finalized, 1);

  const expectedKeys = [
    catalogObjectKey('vocr/model.onnx', sha256Hex(localBytes)),
    mirrorObjectKey(pinnedOrigin, sha256Hex(pinnedExtBytes)),
    mirrorObjectKey(unpinnedOrigin, null),
  ];
  for (const key of expectedKeys) {
    assert.ok(r2.store.has(`${R2_DOWNLOADS_SUBPATH}/${key}`), `R2 missing ${key}`);
    assert.ok(github.state.get(ASSETS_RELEASE_TAG).assets.has(key), `GitHub missing ${key}`);
    assert.deepEqual(
      r2.store.get(`${R2_DOWNLOADS_SUBPATH}/${key}`),
      github.state.get(ASSETS_RELEASE_TAG).assets.get(key).bytes,
    );
  }

  // Second run is 100% idempotent with ZERO uploads and ZERO upstream fetches.
  fetchFn.calls.length = 0;
  r2.uploads.length = 0;
  github.uploadBatches.length = 0;
  const secondReport = await runMirrorSync({
    repoRoot,
    publish: true,
    requireBoth: true,
    r2,
    github,
    fetchFn,
  });
  assert.equal(secondReport.contentAddressed.alreadySynced.length, 3);
  assert.equal(secondReport.contentAddressed.uploadedR2.length, 0);
  assert.equal(secondReport.contentAddressed.uploadedGitHub.length, 0);
  assert.equal(fetchFn.calls.length, 0);

  const verified = await runMirrorSync({repoRoot, r2, github, dryRun: true, verifyHashes: true});
  assert.equal(verified.contentAddressed.verifiedHashes.length, 3);
  assert.equal(r2.uploads.length, 0);
  assert.equal(github.uploadBatches.length, 0);
});

test('reconciles bidirectional drift (R2-only -> GitHub and GitHub-only -> R2) and fails loudly on mismatches', async t => {
  const extBytes = Buffer.from('shared-ext-bytes');
  const extOrigin = 'https://huggingface.co/rtr46/mida/resolve/rev1/mida.onnx';
  const extKey = mirrorObjectKey(extOrigin, sha256Hex(extBytes));
  const extraR2Key = `${sha256Hex('r2-only')}-r2-only.bin`;
  const extraGhKey = `${sha256Hex('gh-only')}-gh-only.bin`;

  const repoRoot = await createMiniRepo(t, {
    externalAssets: [
      {
        id: 'ocr/mida',
        category: 'runtime',
        origin: extOrigin,
        sha256: sha256Hex(extBytes),
        sourceFile: 'native/gsm-overlay/src/engines/mida.rs',
      },
    ],
  });

  const r2 = createInMemoryR2({
    [`${R2_DOWNLOADS_SUBPATH}/${extKey}`]: extBytes,
    [`${R2_DOWNLOADS_SUBPATH}/${extraR2Key}`]: Buffer.from('r2-only'),
  });
  const github = createInMemoryGitHub({
    releases: {
      [ASSETS_RELEASE_TAG]: {
        isPrerelease: true,
        assets: {
          [extraGhKey]: Buffer.from('gh-only'),
        },
      },
    },
  });
  const fetchFn = createFakeFetch({}); // Upstream intentionally empty: must sync mirror-to-mirror!

  const report = await runMirrorSync({
    repoRoot,
    publish: true,
    requireBoth: true,
    reconcile: true,
    r2,
    github,
    fetchFn,
  });

  assert.deepEqual(report.contentAddressed.uploadedGitHub, [extKey]);
  assert.deepEqual(report.reconciled.r2ToGitHub, [extraR2Key]);
  assert.deepEqual(report.reconciled.gitHubToR2, [extraGhKey]);
  assert.equal(fetchFn.calls.length, 0, 'Mirror-to-mirror sync should not hit upstream');
  assert.deepEqual(
    r2.store.get(`${R2_DOWNLOADS_SUBPATH}/${extraGhKey}`),
    Buffer.from('gh-only'),
  );
  assert.deepEqual(
    github.state.get(ASSETS_RELEASE_TAG).assets.get(extraR2Key).bytes,
    Buffer.from('r2-only'),
  );

  // Silent byte corruption with equal size fails loudly under --verify-hashes!
  r2.store.set(`${R2_DOWNLOADS_SUBPATH}/${extraGhKey}`, Buffer.from('CORRUPT'));
  await assert.rejects(
    runMirrorSync({
      repoRoot,
      publish: true,
      requireBoth: true,
      reconcile: true,
      verifyHashes: true,
      r2,
      github,
      fetchFn,
    }),
    /Drift SHA-256 mismatch/,
  );

  // Size drift fails loudly even without --verify-hashes!
  r2.store.set(`${R2_DOWNLOADS_SUBPATH}/${extraGhKey}`, Buffer.from('different-length'));
  await assert.rejects(
    runMirrorSync({
      repoRoot,
      publish: true,
      requireBoth: true,
      reconcile: true,
      r2,
      github,
      fetchFn,
    }),
    /Drift mismatch/,
  );
});

test('fails loudly on --require-both missing targets and upstream/local/mirror hash mismatches', async t => {
  const bytes = Buffer.from('expected-bytes');
  const origin = 'https://huggingface.co/rtr46/mida/resolve/rev1/mida.onnx';
  const repoRoot = await createMiniRepo(t, {
    files: {'resources/a.bin': bytes},
    catalog: {
      'vocr/a.bin': {
        source: 'resources/a.bin',
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
      },
    },
    externalAssets: [
      {
        id: 'ocr/mida',
        category: 'runtime',
        origin,
        sha256: sha256Hex(bytes),
        sourceFile: 'native/gsm-overlay/src/engines/mida.rs',
      },
    ],
  });

  await assert.rejects(
    runMirrorSync({repoRoot, publish: true, requireBoth: true, r2: null, github: createInMemoryGitHub()}),
    /--require-both failed: missing Cloudflare R2/,
  );
  await assert.rejects(
    runMirrorSync({repoRoot, publish: true, requireBoth: true, r2: createInMemoryR2(), github: null}),
    /--require-both failed: missing GitHub/,
  );

  // Upstream returns wrong bytes for pinned asset.
  const badFetch = createFakeFetch({[origin]: Buffer.from('tampered-bytes')});
  await assert.rejects(
    runMirrorSync({
      repoRoot,
      publish: true,
      r2: createInMemoryR2(),
      github: createInMemoryGitHub(),
      fetchFn: badFetch,
    }),
    /SHA-256 mismatch/,
  );

  // Existing GitHub mirror has tampered bytes for local catalog asset.
  const catKey = catalogObjectKey('vocr/a.bin', sha256Hex(bytes));
  const tamperedGh = createInMemoryGitHub({
    includeDigest: false,
    releases: {
      [ASSETS_RELEASE_TAG]: {
        isPrerelease: true,
        assets: {[catKey]: Buffer.from('tampered-byte!')}, // same length (14 bytes)
      },
    },
  });
  await assert.rejects(
    runMirrorSync({
      repoRoot,
      publish: true,
      includeExternal: false,
      r2: createInMemoryR2(),
      github: tamperedGh,
      fetchFn: createFakeFetch({}),
    }),
    /GitHub already has different bytes/,
  );
});

test('mirrors EVERY release asset from --release-dir to R2 releases/v<ver>/, releases/latest/, and dual downloads/v1 mirrors', async t => {
  const repoRoot = await createMiniRepo(t);
  const releaseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-rel-dir-'));
  t.after(() => fs.rm(releaseDir, {recursive: true, force: true}));

  const version = '2026.12.0';
  const baseUrl = `https://github.com/bpwhelan/GameSentenceMiner/releases/download/v${version}`;
  const winDir = path.join(releaseDir, 'native-release-win32-x64');
  await fs.mkdir(winDir, {recursive: true});

  const installerName = `GameSentenceMiner-Setup-${version}.exe`;
  const installerBytes = Buffer.from('signed-nsis-installer');
  const installerSig = 'fake-minisign-signature-payload';
  const portableName = `GameSentenceMiner-${version}-win-unpacked.zip`;
  const portableBytes = Buffer.from('portable-zip-bytes');
  const runtimeBytes = Buffer.from('agent-runtime-zip-bytes');
  const runtimeSha = sha256Hex(runtimeBytes);
  const runtimeName = `gsm-agent-runtime-win32-x64-${runtimeSha}.zip`;

  await fs.writeFile(path.join(winDir, installerName), installerBytes);
  await fs.writeFile(path.join(winDir, `${installerName}.sig`), installerSig);
  await fs.writeFile(path.join(winDir, portableName), portableBytes);
  await fs.writeFile(path.join(winDir, runtimeName), runtimeBytes);
  await fs.writeFile(
    path.join(winDir, 'agent-runtime-win32-x64.json'),
    JSON.stringify({
      schemaVersion: 1,
      platform: 'win32-x64',
      archive: {url: `${baseUrl}/${runtimeName}`, sha256: runtimeSha},
      files: [],
    }),
  );
  await fs.writeFile(
    path.join(winDir, 'tauri-platform.json'),
    JSON.stringify({
      version,
      platforms: {'windows-x86_64': {url: `${baseUrl}/${installerName}`, signature: installerSig}},
    }),
  );
  await fs.writeFile(
    path.join(releaseDir, 'tauri-latest.json'),
    JSON.stringify({
      version,
      platforms: {'windows-x86_64': {url: `${baseUrl}/${installerName}`, signature: installerSig}},
    }),
  );
  await fs.writeFile(path.join(releaseDir, 'latest.yml'), '{"version":"2026.12.0"}');
  await fs.writeFile(path.join(releaseDir, `changelog-v${version}.json`), '{"version":"2026.12.0"}');
  await fs.writeFile(path.join(releaseDir, 'release-notes.md'), '# Notes');

  const plan = await collectReleaseDirPlan(releaseDir);
  assert.equal(plan.tag, `v${version}`);
  assert.equal(plan.isStable, true);
  assert.ok(!plan.releaseFiles.some(f => f.name === 'tauri-platform.json'));
  assert.ok(!plan.releaseFiles.some(f => f.name === 'release-notes.md'));
  assert.ok(plan.releaseFiles.some(f => f.name === portableName));
  assert.ok(plan.releaseFiles.some(f => f.name === `changelog-v${version}.json`));

  const r2 = createInMemoryR2();
  const github = createInMemoryGitHub();
  const stagedRelease = {
    repoRoot,
    publish: true,
    requireBoth: true,
    includeShared: false,
    includeExternal: false,
    releaseDirs: [{directory: releaseDir}],
    r2,
    github,
  };

  const draft = await runMirrorSync({...stagedRelease, downloadsOnly: true});
  assert.equal(draft.contentAddressed.uploadedR2.length, 2);
  assert.equal(draft.contentAddressed.uploadedGitHub.length, 2);
  assert.deepEqual(draft.releases, []);
  assert.equal((await r2.listObjects(`releases/v${version}`)).size, 0);
  assert.equal((await r2.listObjects('releases/latest')).size, 0);

  const report = await runMirrorSync(stagedRelease);
  assert.equal(report.releases.length, 1);
  assert.equal(report.releases[0].uploadedVersioned.length, 8);
  assert.equal(report.releases[0].uploadedLatest.length, 8);
  for (const feed of ['tauri-latest.json', 'latest.yml']) {
    const uploads = report.releases[0].uploadedLatest;
    assert.ok(uploads.indexOf(feed) > uploads.indexOf(installerName));
    assert.ok(uploads.indexOf(feed) > uploads.indexOf(runtimeName));
  }

  // Versioned & latest R2 release paths contain EVERY release file (including portable ZIP, .sig, changelog, latest.yml).
  for (const name of [
    installerName,
    `${installerName}.sig`,
    portableName,
    runtimeName,
    'agent-runtime-win32-x64.json',
    'tauri-latest.json',
    'latest.yml',
    `changelog-v${version}.json`,
  ]) {
    assert.ok(r2.store.has(`${R2_RELEASES_SUBPATH}/v${version}/${name}`), `Missing versioned ${name}`);
    assert.ok(r2.store.has(`${R2_RELEASES_SUBPATH}/latest/${name}`), `Missing latest ${name}`);
  }

  // Content-addressed updater & Agent runtime keys are mirrored in BOTH R2 downloads/v1 AND GitHub gsm-assets-v1!
  const updaterKey = `${sha256Hex(installerSig)}-${installerName}`;
  const runtimeKey = `${runtimeSha}-${runtimeName}`;
  for (const key of [updaterKey, runtimeKey]) {
    assert.ok(r2.store.has(`${R2_DOWNLOADS_SUBPATH}/${key}`), `R2 downloads/v1 missing ${key}`);
    assert.ok(github.state.get(ASSETS_RELEASE_TAG).assets.has(key), `GitHub gsm-assets-v1 missing ${key}`);
  }
});

test('syncs existing GitHub releases (--sync-release / --sync-releases) and handles updated manifests + safety caps + broken assets', async t => {
  const repoRoot = await createMiniRepo(t);
  const version = '2026.12.1-beta.1';
  const tag = `v${version}`;
  const baseUrl = `https://github.com/bpwhelan/GameSentenceMiner/releases/download/${tag}`;
  const dmgName = `GameSentenceMiner-${version}-arm64.dmg`;
  const tarName = `GameSentenceMiner-${version}-arm64.app.tar.gz`;
  const tarSig = 'beta-arm64-sig';
  const runtimeBytes = Buffer.from('beta-runtime-bytes');
  const runtimeSha = sha256Hex(runtimeBytes);
  const runtimeName = `gsm-agent-runtime-darwin-arm64-${runtimeSha}.zip`;

  const initialManifest = JSON.stringify({
    version,
    platforms: {'darwin-aarch64': {url: `${baseUrl}/${tarName}`, signature: tarSig}},
  });

  const brokenKey = `${runtimeSha}-${runtimeName}`;
  const github = createInMemoryGitHub({
    latestStableTag: 'v2026.12.0',
    releases: {
      [ASSETS_RELEASE_TAG]: {
        isPrerelease: true,
        assets: {
          [brokenKey]: {bytes: Buffer.from('half-uploaded'), state: 'starter'},
        },
      },
      [tag]: {
        isPrerelease: true,
        assets: {
          [dmgName]: Buffer.from('dmg-bytes'),
          [tarName]: Buffer.from('tar-bytes'),
          [`${tarName}.sig`]: tarSig,
          [runtimeName]: runtimeBytes,
          'agent-runtime-darwin-arm64.json': JSON.stringify({
            schemaVersion: 1,
            platform: 'darwin-arm64',
            archive: {url: `${baseUrl}/${runtimeName}`, sha256: runtimeSha},
            files: [],
          }),
          'tauri-latest.json': initialManifest,
          'latest-mac.yml': '{"version":"2026.12.1-beta.1","files":["arm64"]}',
        },
      },
      'v2026.12.2-draft': {
        isDraft: true,
        assets: {'tauri-latest.json': '{}'},
      },
    },
  });
  const r2 = createInMemoryR2();

  const report = await runMirrorSync({
    repoRoot,
    publish: true,
    requireBoth: true,
    includeShared: false,
    includeExternal: false,
    syncRecentReleases: 5,
    includePrereleases: true,
    r2,
    github,
  });

  // Draft release is skipped; prerelease is mirrored to releases/<tag>/ (not releases/latest/).
  assert.equal(report.releases.length, 1);
  assert.equal(report.releases[0].tag, tag);
  assert.equal(report.releases[0].isStable, false);
  assert.equal(report.releases[0].uploadedVersioned.length, 7);
  assert.equal(report.releases[0].uploadedLatest.length, 0);
  assert.ok(!r2.store.has(`${R2_RELEASES_SUBPATH}/latest/tauri-latest.json`));
  // Broken 'starter' asset on gsm-assets-v1 was deleted before uploading cleanly!
  assert.equal(github.deletedAssetIds.length, 1);
  assert.ok(github.state.get(ASSETS_RELEASE_TAG).assets.has(brokenKey));

  // Simulate async Intel Mac attach updating tauri-latest.json and adding x64 dmg.
  const updatedManifest = JSON.stringify({
    version,
    platforms: {
      'darwin-aarch64': {url: `${baseUrl}/${tarName}`, signature: tarSig},
      'darwin-x86_64': {url: `${baseUrl}/GameSentenceMiner-${version}-x64.app.tar.gz`, signature: 'x64-sig'},
    },
  });
  const ghRel = github.state.get(tag);
  ghRel.assets.get('tauri-latest.json').bytes = Buffer.from(updatedManifest);
  ghRel.assets.get('tauri-latest.json').size = updatedManifest.length;
  ghRel.assets.set(`GameSentenceMiner-${version}-x64.app.tar.gz`, {
    id: 999,
    name: `GameSentenceMiner-${version}-x64.app.tar.gz`,
    size: 9,
    bytes: Buffer.from('x64-bytes'),
    url: `${baseUrl}/GameSentenceMiner-${version}-x64.app.tar.gz`,
    digest: sha256Hex('x64-bytes'),
    state: 'uploaded',
  });

  const attachSync = await runMirrorSync({
    repoRoot,
    publish: true,
    includeShared: false,
    includeExternal: false,
    syncReleaseTags: [tag],
    reconcile: false,
    r2,
    github,
  });
  // Only the updated mutable tauri-latest.json and newly added x64 tarball are uploaded!
  assert.deepEqual(
    attachSync.releases[0].uploadedVersioned.sort(),
    [`GameSentenceMiner-${version}-x64.app.tar.gz`, 'tauri-latest.json'],
  );
  assert.equal(
    r2.store.get(`${R2_RELEASES_SUBPATH}/${tag}/tauri-latest.json`).toString('utf8'),
    updatedManifest,
  );

  // Verify GitHub safety cap degrades gracefully for non-required release-updater entries while still uploading to R2!
  const cappedR2 = createInMemoryR2();
  const cappedGh = createInMemoryGitHub({
    releases: {
      [ASSETS_RELEASE_TAG]: {
        isPrerelease: true,
        assets: {'existing-1.bin': 'a', 'existing-2.bin': 'b'},
      },
      [tag]: {
        isPrerelease: true,
        assets: {
          [tarName]: Buffer.from('tar-bytes'),
          'tauri-latest.json': initialManifest,
        },
      },
    },
  });
  const cappedSync = {
    repoRoot,
    publish: true,
    includeShared: false,
    includeExternal: false,
    syncReleaseTags: [tag],
    reconcile: false,
    maxGithubAssets: 2,
    r2: cappedR2,
    github: cappedGh,
  };
  const cappedReport = await runMirrorSync(cappedSync);
  assert.equal(cappedReport.contentAddressed.skippedGitHubCap.length, 1);
  assert.equal(cappedReport.contentAddressed.uploadedR2.length, 1);
  assert.ok(cappedReport.warnings.some(w => w.includes('safety cap')));
  const prepublish = {...cappedSync, downloadsOnly: true, requireBoth: true};
  await assert.rejects(runMirrorSync(prepublish), /safety cap/);

  const [updaterKey] = cappedReport.contentAddressed.uploadedR2;
  cappedR2.store.set(`${R2_DOWNLOADS_SUBPATH}/${updaterKey}`, Buffer.from('bad-bytes'));
  await assert.rejects(runMirrorSync(prepublish), /SHA-256 mismatch/);
});

test('chunks large GitHub upload batches cleanly according to GITHUB_UPLOAD_CHUNK_SIZE', async t => {
  const externalAssets = [];
  const urls = {};
  for (let i = 0; i < GITHUB_UPLOAD_CHUNK_SIZE + 3; i += 1) {
    const content = Buffer.from(`chunk-payload-${i}`);
    const origin = `https://huggingface.co/test/repo/resolve/rev1/file-${i}.bin`;
    urls[origin] = content;
    externalAssets.push({
      id: `test/file-${i}`,
      category: 'runtime',
      origin,
      sha256: sha256Hex(content),
      sourceFile: 'native/gsm-downloads/src/lib.rs',
    });
  }
  const repoRoot = await createMiniRepo(t, {externalAssets});
  const r2 = createInMemoryR2();
  const github = createInMemoryGitHub();
  const report = await runMirrorSync({
    repoRoot,
    publish: true,
    r2,
    github,
    fetchFn: createFakeFetch(urls),
  });
  assert.equal(report.contentAddressed.uploadedGitHub.length, GITHUB_UPLOAD_CHUNK_SIZE + 3);
  assert.deepEqual(
    github.uploadBatches.map(batch => batch.length),
    [GITHUB_UPLOAD_CHUNK_SIZE, 3],
  );
});

test('reads r2.gamesentenceminer.com origins via authenticated R2 API instead of public HTTP', async t => {
  assert.equal(
    r2OriginObjectPath('https://r2.gamesentenceminer.com/screenai/screen-ai-windows-amd64.zip'),
    'screenai/screen-ai-windows-amd64.zip',
  );
  assert.equal(r2OriginObjectPath('https://r2.gamesentenceminer.com/oneocr.zip'), 'oneocr.zip');
  assert.equal(r2OriginObjectPath('https://github.com/org/repo/releases/download/v1/a.zip'), null);
  assert.equal(r2OriginObjectPath('https://r2.gamesentenceminer.com/../secret'), null);

  const screenAiBytes = Buffer.from('authenticated-r2-screenai-zip');
  const origin = 'https://r2.gamesentenceminer.com/screenai/screen-ai-windows-amd64.zip';
  const key = mirrorObjectKey(origin);
  const repoRoot = await createMiniRepo(t, {
    externalAssets: [
      {
        id: 'ocr/screenai-windows-amd64',
        category: 'runtime',
        origin,
        sha256: null,
        sourceFile: 'native/gsm-overlay/src/models.rs',
      },
    ],
  });

  const r2 = createInMemoryR2({'screenai/screen-ai-windows-amd64.zip': screenAiBytes});
  const github = createInMemoryGitHub();
  let publicFetchCalls = 0;
  const blockingFetch = async url => {
    publicFetchCalls += 1;
    return {ok: false, status: 403, headers: new Map(), body: null, url};
  };

  const report = await runMirrorSync({
    repoRoot,
    publish: true,
    r2,
    github,
    fetchFn: blockingFetch,
  });

  assert.equal(publicFetchCalls, 0);
  assert.deepEqual(report.contentAddressed.uploadedR2, [key]);
  assert.deepEqual(report.contentAddressed.uploadedGitHub, [key]);
  assert.deepEqual(r2.store.get(`${R2_DOWNLOADS_SUBPATH}/${key}`), screenAiBytes);
  assert.deepEqual(github.state.get(ASSETS_RELEASE_TAG).assets.get(key).bytes, screenAiBytes);
});

test('createR2Backend passes --s3-no-head and RCLONE_CONFIG_GSMR2_NO_CHECK_BUCKET for R2 compatibility', async () => {
  const token = 'test-r2-token-value';
  const fakeFetch = async () => ({
    json: async () => ({result: {status: 'active', id: '0123456789abcdef0123456789abcdef'}}),
  });
  const env = await resolveR2Credentials(token, {fetchFn: fakeFetch});
  assert.equal(env.RCLONE_CONFIG_GSMR2_NO_CHECK_BUCKET, 'true');
  assert.equal(env.R2_STORAGE, undefined);

  const calls = [];
  const backend = await createR2Backend({
    token,
    fetchFn: fakeFetch,
    execFileSyncFn: (cmd, args) => {
      calls.push({cmd, args});
      return '';
    },
  });
  await backend.uploadObject('/tmp/test.bin', 'downloads/v1/test.bin', {immutable: true});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'rclone');
  assert.ok(calls[0].args.includes('--s3-no-head'));
  assert.ok(calls[0].args.includes('--s3-no-check-bucket'));
  assert.ok(calls[0].args.includes('--immutable'));
});
