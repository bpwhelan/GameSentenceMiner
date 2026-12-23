import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {describe, expect, it} from 'vitest';
import {
  ALLOWED_UNPINNED_HOSTS,
  ASSETS_RELEASE_TAG,
  loadAllManifestEntries,
  mirrorObjectKey,
  sha256Hex,
} from '../../scripts/download-mirror.mjs';

const {load} = createRequire(import.meta.url)('js-yaml');
const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

function stripRustCfgTest(source: string): string {
  const marker = source.indexOf('#[cfg(test)]');
  return marker === -1 ? source : source.slice(0, marker);
}

function walkRustFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
    if (entry.name === 'target' || entry.name === 'vendor') continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkRustFiles(rel, out);
    } else if (entry.name.endsWith('.rs')) {
      out.push(rel);
    }
  }
  return out;
}

describe('download mirror manifest and drift contract', () => {
  it('keeps JS mirror host allowlist and key rules 100% in sync with native/gsm-downloads/src/lib.rs', () => {
    const libRs = read('native/gsm-downloads/src/lib.rs');
    const hostBlock = libRs.match(/url\.host_str\(\),\s*Some\(([\s\S]*?)\)\s*\)/);
    expect(hostBlock).not.toBeNull();
    const rustHosts = [...hostBlock![1].matchAll(/"([^"]+)"/g)].map(m => m[1]).sort();
    expect([...ALLOWED_UNPINNED_HOSTS].sort()).toEqual(rustHosts);

    const origin = 'https://github.com/bpwhelan/GameSentenceMiner/releases/download/v1.2.3/model.onnx';
    const digest = sha256Hex('model');
    expect(mirrorObjectKey(origin, digest)).toBe(`${digest}-model.onnx`);
    expect(mirrorObjectKey(origin, null)).toBe(`origin-${sha256Hex(origin)}-model.onnx`);
  });

  it('registers every external runtime and build download URL + pinned SHA-256 without drift', async () => {
    const entries = await loadAllManifestEntries(root);
    const external = entries.filter(e => e.kind === 'external');
    const byOrigin = new Map(external.map(e => [e.origin, e]));

    // Every sourceFile referenced in external-assets.json must exist.
    for (const entry of external) {
      expect(fs.existsSync(path.join(root, entry.sourceFile)), `Missing sourceFile ${entry.sourceFile}`).toBe(true);
    }

    // 1. MeikiOCR recognition models (unpinned)
    const meikiRs = stripRustCfgTest(read('native/gsm-overlay/src/engines/meiki.rs'));
    for (const constName of ['REC', 'VREC']) {
      const m = meikiRs.match(new RegExp(`const ${constName}:\\s*&str\\s*=\\s*"([^"]+)"`));
      expect(m, `Missing ${constName} in meiki.rs`).not.toBeNull();
      const url = `https://huggingface.co/rtr46/meiki.txt.recognition.v0/resolve/main/${m![1]}`;
      expect(byOrigin.get(url)?.sha256 ?? byOrigin.get(url)?.expectedSha256).toBeNull();
    }

    // 2. MeikiOCR detector models (pinned)
    const meikiSelRs = stripRustCfgTest(read('native/gsm-overlay/src/engines/meiki/selection.rs'));
    const meikiRev = meikiSelRs.match(/pub const REVISION:\s*&str\s*=\s*"([a-f0-9]+)"/)?.[1];
    expect(meikiRev).toBeTruthy();
    const meikiSmallSha = meikiSelRs.match(/Self::Small\s*=>\s*"([a-f0-9]{64})"/)?.[1];
    const meikiLargeSha = meikiSelRs.match(/Self::Large\s*=>\s*"([a-f0-9]{64})"/)?.[1];
    expect(byOrigin.get(`https://huggingface.co/rtr46/meiki.text.detect.v0/resolve/${meikiRev}/meiki.text.detect.v0.1.320x192.onnx`)?.expectedSha256).toBe(meikiSmallSha);
    expect(byOrigin.get(`https://huggingface.co/rtr46/meiki.text.detect.v0/resolve/${meikiRev}/meiki.text.detect.v0.1.960x544.onnx`)?.expectedSha256).toBe(meikiLargeSha);

    // 3. MIDA-S detector model (pinned)
    const midaRs = stripRustCfgTest(read('native/gsm-overlay/src/engines/mida.rs'));
    const midaCheckpoint = midaRs.match(/const CHECKPOINT:\s*&str\s*=\s*"([^"]+)"/)?.[1];
    const midaCall = midaRs.match(/pinned_model\(\s*root,\s*"([^"]+)",\s*"([a-f0-9]+)",\s*CHECKPOINT,\s*"([a-f0-9]{64})"/);
    expect(midaCall).not.toBeNull();
    expect(
      byOrigin.get(`https://huggingface.co/${midaCall![1]}/resolve/${midaCall![2]}/${midaCheckpoint}`)?.expectedSha256,
    ).toBe(midaCall![3]);

    // 4. ScreenAI platform archives (unpinned)
    const modelsRs = stripRustCfgTest(read('native/gsm-overlay/src/models.rs'));
    for (const platform of ['windows-amd64', 'mac-arm64', 'mac-amd64', 'linux']) {
      expect(modelsRs).toContain(`"${platform}"`);
      const url = `https://r2.gamesentenceminer.com/screenai/screen-ai-${platform}.zip`;
      expect(byOrigin.has(url), `Missing ScreenAI archive ${url}`).toBe(true);
      expect(byOrigin.get(url)?.expectedSha256).toBeNull();
    }

    // 5. OneOCR fallback (pinned)
    const oneocrRs = stripRustCfgTest(read('native/gsm-overlay/src/models/oneocr.rs'));
    const oneocrUrl = oneocrRs.match(/const FALLBACK:\s*&str\s*=\s*"([^"]+)"/)?.[1];
    const oneocrSha = oneocrRs.match(/const FALLBACK_SHA:\s*&str\s*=\s*"([a-f0-9]{64})"/)?.[1];
    expect(byOrigin.get(oneocrUrl!)?.expectedSha256).toBe(oneocrSha);

    // 6. FFmpeg bundles (pinned)
    const ffmpegRs = stripRustCfgTest(read('native/gsm-packages/src/ffmpeg.rs'));
    const ffmpegBundles = [...ffmpegRs.matchAll(/url:\s*"(https:\/\/[^"]+)",\s*digest:\s*"([a-f0-9]{64})"/g)];
    expect(ffmpegBundles.length).toBeGreaterThanOrEqual(2);
    for (const [, url, sha] of ffmpegBundles) {
      expect(byOrigin.get(url)?.expectedSha256, `FFmpeg drift for ${url}`).toBe(sha);
    }

    // 7. DirectLiveCaptions speech bundle (unpinned)
    const speechRs = stripRustCfgTest(read('native/gsm-packages/src/speech.rs'));
    const speechUrl = speechRs.match(/const DEFAULT_URL:\s*&str\s*=\s*"([^"]+)"/)?.[1];
    expect(byOrigin.has(speechUrl!), `Missing speech bundle ${speechUrl}`).toBe(true);

    // 8. Texthook engine archives (every release in texthook_manifest_v2.json!)
    const texthookCatalog = JSON.parse(read('texthook_manifest_v2.json'));
    for (const release of texthookCatalog.releases) {
      const url = `https://r2.gamesentenceminer.com/texthook/zip/${release.archive.path}`;
      expect(byOrigin.get(url)?.expectedSha256, `Texthook drift for ${release.version}`).toBe(release.archive.sha256);
    }

    // 9. Sudachi dictionaries (pinned)
    const sudachiRs = stripRustCfgTest(read('GSM_Overlay/input_server/language/src/sudachi.rs'));
    const sudachiRel = sudachiRs.match(/const SUDACHI_DICT_RELEASE:\s*&str\s*=\s*"([^"]+)"/)?.[1];
    expect(sudachiRel).toBeTruthy();
    for (const [variant, name] of [['Small', 'small'], ['Core', 'core'], ['Full', 'full']]) {
      const sha = sudachiRs.match(new RegExp(`Self::${variant}\\s*=>\\s*"([a-f0-9]{64})"`))?.[1];
      const url = `https://github.com/WorksApplications/SudachiDict/releases/download/v${sudachiRel}/sudachi-dictionary-${sudachiRel}-${name}.zip`;
      expect(byOrigin.get(url)?.expectedSha256, `Sudachi drift for ${name}`).toBe(sha);
    }

    // 10. Frida Wine servers & build-time devkits (pinned)
    const agentRuntimeRs = stripRustCfgTest(read('native/gsm-packages/src/agent_runtime.rs'));
    const fridaVer = agentRuntimeRs.match(/pub const FRIDA_VERSION:\s*&str\s*=\s*"([^"]+)"/)?.[1];
    expect(fridaVer).toBeTruthy();
    const wineRs = stripRustCfgTest(read('native/gsm-agent/src/wine.rs'));
    const wineHashes = [...wineRs.matchAll(/"([a-f0-9]{64})"/g)].map(m => m[1]);
    expect(wineHashes).toHaveLength(2);
    expect(
      byOrigin.get(`https://github.com/frida/frida/releases/download/${fridaVer}/frida-server-${fridaVer}-windows-x86.exe.xz`)?.expectedSha256,
    ).toBe(wineHashes[0]);
    expect(
      byOrigin.get(`https://github.com/frida/frida/releases/download/${fridaVer}/frida-server-${fridaVer}-windows-x86_64.exe.xz`)?.expectedSha256,
    ).toBe(wineHashes[1]);

    const agentBuildRs = read('native/gsm-agent/build.rs');
    const devkits = [...agentBuildRs.matchAll(/"((?:windows|linux|macos)-[a-z0-9_]+)"\s*=>\s*"([a-f0-9]{64})"/g)];
    expect(devkits.length).toBeGreaterThanOrEqual(6);
    for (const [, targetKey, sha] of devkits) {
      const url = `https://github.com/frida/frida/releases/download/${fridaVer}/frida-core-devkit-${fridaVer}-${targetKey}.tar.xz`;
      expect(byOrigin.get(url)?.expectedSha256, `Frida devkit drift for ${targetKey}`).toBe(sha);
    }

    // 11. Build-time ONNX Runtime & ScreenAI macOS TensorFlow Lite (pinned)
    const ortScript = read('scripts/prepare-onnxruntime.mjs');
    const ortVer = ortScript.match(/ONNXRUNTIME_VERSION\s*=\s*'([^']+)'/)?.[1];
    const nugetSha = ortScript.match(/NUGET_SHA256\s*=\s*'([a-f0-9]{64})'/)?.[1];
    const macTgzSha = ortScript.match(/MAC_X64_TGZ_SHA256\s*=\s*'([a-f0-9]{64})'/)?.[1];
    expect(
      byOrigin.get(`https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/${ortVer}/microsoft.ml.onnxruntime.${ortVer}.nupkg`)?.expectedSha256,
    ).toBe(nugetSha);
    expect(
      byOrigin.get(`https://blob.handy.computer/onnxruntime-osx-x86_64-${ortVer}.tgz`)?.expectedSha256,
    ).toBe(macTgzSha);

    const screenAiScript = read('scripts/build-screenai.mjs');
    const tfBase = screenAiScript.match(/const tensorflow\s*=\s*'([^']+)'/)?.[1];
    const tfAssets = [...screenAiScript.matchAll(/\['([^']+)',\s*(?:library|'[^']+'),\s*'([a-f0-9]{64})'\]/g)];
    expect(tfAssets.length).toBe(2);
    for (const [, remote, sha] of tfAssets) {
      expect(byOrigin.get(`${tfBase}${remote}`)?.expectedSha256, `ScreenAI macOS dep drift for ${remote}`).toBe(sha);
    }

    // 12. Texthooker R2 fonts
    const texthookerCss = read('texthooker/src/app.css');
    const r2Fonts = [...texthookerCss.matchAll(/url\('(https:\/\/r2\.gamesentenceminer\.com\/[^']+)'\)/g)].map(m => m[1]);
    expect(r2Fonts.length).toBeGreaterThanOrEqual(2);
    for (const fontUrl of r2Fonts) {
      expect(byOrigin.has(fontUrl), `Missing texthooker font ${fontUrl}`).toBe(true);
    }
  });

  it('prevents any new Rust gsm_downloads::download caller from drifting out of the mirror manifest unnoticed', async () => {
    const entries = await loadAllManifestEntries(root);
    const registeredSources = new Set(entries.map(e => e.sourceFile));
    // Files that either implement the download helper itself or download dynamic/per-release URLs
    // (where per-release artifacts are mirrored by --release-dir / --sync-release and /latest/ or API zipballs are dynamic).
    const accountedDynamicOrWrapperFiles = new Set([
      'native/gsm-downloads/src/lib.rs',
      'native/gsm-packages/src/lib.rs',
      'native/gsm-packages/src/agent_runtime.rs',
      'native/gsm-packages/src/engines.rs',
      'native/gsm-packages/src/scripts.rs',
      'native/gsm-overlay/src/models.rs',
      'src-tauri/src/desktop_services.rs',
      'src-tauri/src/settings_tools.rs',
    ]);

    const downloadCallPattern =
      /\b(?:gsm_downloads::download|downloads::download(?:_with_timeout)?|gsm_packages::download|crate::download|models::download|models::model|models::pinned_model)\s*\(/;

    const unaccounted: string[] = [];
    for (const file of [...walkRustFiles('native'), ...walkRustFiles('src-tauri')]) {
      if (file.includes('/tests/') || file.endsWith('_tests.rs') || file.endsWith('tests.rs')) continue;
      const body = stripRustCfgTest(read(file));
      if (!downloadCallPattern.test(body)) continue;
      if (!registeredSources.has(file) && !accountedDynamicOrWrapperFiles.has(file)) {
        unaccounted.push(file);
      }
    }
    expect(
      unaccounted,
      `Found Rust files calling gsm_downloads/models downloaders that are not registered in native/gsm-downloads/external-assets.json: ${unaccounted.join(', ')}`,
    ).toEqual([]);
  });

  it('automates full GitHub + R2 mirroring in mirror_artifacts.yml and native_desktop.yml', () => {
    const mirrorWf = load(read('.github/workflows/mirror_artifacts.yml'));
    expect(Object.keys(mirrorWf.on).sort()).toEqual([
      'push',
      'release',
      'schedule',
      'workflow_dispatch',
    ]);
    expect(mirrorWf.on.push.branches).toEqual(['main']);
    expect(mirrorWf.on.push.paths).toContain('native/gsm-downloads/**');
    expect(mirrorWf.on.push.paths).toContain('resources/assets/obs-release-policy.json');
    expect(mirrorWf.on.push.paths).toContain('scripts/publish-download-assets.mjs');
    expect(mirrorWf.on.push.paths).toContain('scripts/download-mirror.mjs');
    expect(mirrorWf.on.release.types).toEqual(['published']);
    expect(Array.isArray(mirrorWf.on.schedule)).toBe(true);
    expect(mirrorWf.on.schedule[0].cron).toBeTruthy();

    const inputs = mirrorWf.on.workflow_dispatch.inputs;
    expect(inputs.sync_release_tag).toBeDefined();
    expect(inputs.sync_external_assets.default).toBe(true);
    expect(inputs.reconcile_mirrors.default).toBe(true);
    expect(inputs.dry_run.default).toBe(false);

    expect(mirrorWf.permissions.contents).toBe('write');
    expect(mirrorWf.concurrency['cancel-in-progress']).toBe(false);
    expect(mirrorWf.jobs.mirror.if).toContain(ASSETS_RELEASE_TAG);

    const mirrorRun = mirrorWf.jobs.mirror.steps.map((s: {run?: string}) => s.run || '').join('\n');
    expect(mirrorWf.jobs.mirror.steps).toContainEqual({uses: './.github/actions/setup-rclone'});
    expect(read('.github/actions/setup-rclone/action.yml')).toContain('sha256sum -c -');
    expect(mirrorRun).toContain('--require-both');
    expect(mirrorRun).toContain('scripts/publish-download-assets.mjs');
    expect(mirrorRun).toContain('--verify-hashes');
    expect(mirrorRun).toContain('--sync-release');
    expect(mirrorRun).toContain('--sync-obs');

    const nativeWf = load(read('.github/workflows/native_desktop.yml'));
    for (const job of [nativeWf.jobs.publish, nativeWf.jobs.attach]) {
      expect(job.concurrency).toEqual({group: mirrorWf.concurrency.group, queue: 'max'});
      for (const step of job.steps) {
        if (step.run?.includes('publish-download-assets.mjs')) expect(step.run).toContain('--require-both');
      }
    }
    const publishSteps = nativeWf.jobs.publish.steps as Array<{run?: string}>;
    const changelogIdx = publishSteps.findIndex(s => s.run?.includes('export-changelog-release-asset.mjs'));
    const mirrorIdx = publishSteps.findIndex(s => s.run?.includes('publish-download-assets.mjs'));
    const publishIdx = publishSteps.findIndex(s => s.run?.includes('publish-native-assets.mjs'));
    expect(changelogIdx).toBeGreaterThan(-1);
    expect(mirrorIdx).toBeGreaterThan(changelogIdx);
    expect(publishIdx).toBeGreaterThan(mirrorIdx);
    expect(publishSteps[mirrorIdx].run).toContain('--release-tag');
    expect(publishSteps[mirrorIdx].run).toContain('--reconcile');
    expect(publishSteps[mirrorIdx].run).toContain('--downloads-only');
    const promoteIdx = publishSteps.findIndex(s => s.run?.includes('releases/latest'));
    expect(promoteIdx).toBeGreaterThan(publishIdx);
    expect(publishSteps[promoteIdx].run).toContain('--stable');
    expect(publishSteps[promoteIdx].run).not.toContain('--downloads-only');

    const attachSteps = nativeWf.jobs.attach.steps as Array<{run?: string}>;
    const preMirrorIdx = attachSteps.findIndex(s => s.run?.includes('publish-download-assets.mjs'));
    const attachIdx = attachSteps.findIndex(s => s.run?.includes('attach-native-platform.mjs'));
    const postMirrorIdx = attachSteps.findLastIndex(s => s.run?.includes('publish-download-assets.mjs'));
    expect(preMirrorIdx).toBeGreaterThan(-1);
    expect(attachIdx).toBeGreaterThan(preMirrorIdx);
    expect(postMirrorIdx).toBeGreaterThan(attachIdx);
    expect(attachSteps[postMirrorIdx].run).toContain('--sync-release');
  });
});
