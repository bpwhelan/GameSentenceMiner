import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { extractFile } from '@electron/asar';

import { validateReleaseMetadata } from './sync-hachidori.mjs';

const repoRoot = process.cwd();
const packageJson = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
const productName = packageJson.productName || packageJson.name || 'GameSentenceMiner';
const platform = process.platform;
const arch = process.arch;
const overlayDirName = `gsm_overlay-${platform}-${arch}`;
const serverExecutableName = platform === 'win32' ? 'gsm_overlay_server.exe' : 'gsm_overlay_server';

function candidateResourceDirs() {
  if (platform === 'darwin') {
    return [
      path.join(repoRoot, 'dist', `mac-${arch}`, `${productName}.app`, 'Contents', 'Resources'),
      path.join(repoRoot, 'dist', 'mac', `${productName}.app`, 'Contents', 'Resources'),
      path.join(repoRoot, 'dist', `${productName}.app`, 'Contents', 'Resources'),
    ];
  }

  if (platform === 'win32') {
    return [
      path.join(repoRoot, 'dist', 'win-unpacked', 'resources'),
      path.join(repoRoot, 'dist', `${productName} win-unpacked`, 'resources'),
    ];
  }

  return [
    path.join(repoRoot, 'dist', 'linux-unpacked', 'resources'),
    path.join(repoRoot, 'dist', `${productName} linux-unpacked`, 'resources'),
  ];
}

async function exists(candidate) {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const resourcesDirCandidates = candidateResourceDirs();
  let overlayResourcesDir = null;

  for (const resourcesDir of resourcesDirCandidates) {
    const candidate = path.join(resourcesDir, 'GSM_Overlay', overlayDirName, 'resources');
    if (await exists(candidate)) {
      overlayResourcesDir = candidate;
      break;
    }
  }

  if (!overlayResourcesDir) {
    throw new Error(
      `Packaged overlay resources were not found for ${overlayDirName}.\nSearched:\n${resourcesDirCandidates
        .map((resourcesDir) => `  - ${path.join(resourcesDir, 'GSM_Overlay', overlayDirName, 'resources')}`)
        .join('\n')}`
    );
  }

  if (await exists(path.join(overlayResourcesDir, 'mecab_bridge.py'))) {
    throw new Error('Obsolete MeCab bridge was included in the desktop package.');
  }

  const requiredPaths = [
    path.join(overlayResourcesDir, 'app.asar'),
    path.join(overlayResourcesDir, serverExecutableName),
    path.join(overlayResourcesDir, 'yomitan', 'manifest.json'),
    path.join(overlayResourcesDir, 'owotan', 'manifest.json'),
    path.join(overlayResourcesDir, 'owotan', 'lib', 'hoshidicts.wasm'),
    path.join(overlayResourcesDir, 'hachidori', 'manifest.json'),
    path.join(overlayResourcesDir, 'hachidori', 'background.js'),
    path.join(overlayResourcesDir, 'hachidori', 'offscreen.js'),
    path.join(overlayResourcesDir, 'hachidori', 'overlay-mode.js'),
    path.join(overlayResourcesDir, 'hachidori', 'vendor', 'hoshidicts.wasm'),
    path.join(overlayResourcesDir, 'hachidori', 'vendor', 'hoshidicts-threaded.wasm'),
    path.join(overlayResourcesDir, 'hachidori', 'LICENSE.hachidori'),
    path.join(overlayResourcesDir, 'hachidori', 'SOURCE.json'),
    ...['bridge.js', 'popup.js', 'popup-navigation.js', 'jiten-grading-bar.js', 'engine-host.html', 'engine-host.js'].map(file =>
      path.join(overlayResourcesDir, 'hachidori', 'gsm', file)),
  ];

  const missing = [];
  for (const requiredPath of requiredPaths) {
    if (!(await exists(requiredPath))) {
      missing.push(requiredPath);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Packaged overlay is incomplete. Missing:\n${missing.map((item) => `  - ${item}`).join('\n')}`);
  }

  const hachidoriManifest = JSON.parse(
    await fs.readFile(path.join(overlayResourcesDir, 'hachidori', 'manifest.json'), 'utf8')
  );
  if (typeof hachidoriManifest.key !== 'string' || hachidoriManifest.key.length === 0) {
    throw new Error('Packaged Hachidori manifest does not contain its stable extension key.');
  }

  const hachidoriOverlayMode = await fs.readFile(path.join(overlayResourcesDir, 'hachidori', 'overlay-mode.js'), 'utf8');
  if (!hachidoriOverlayMode.includes('export const OVERLAY_MODE = true;')) {
    throw new Error('Packaged Hachidori does not run in overlay mode.');
  }

  const hachidoriSource = JSON.parse(
    await fs.readFile(path.join(overlayResourcesDir, 'hachidori', 'SOURCE.json'), 'utf8')
  );
  if (!/^[0-9a-f]{40}$/.test(hachidoriSource.commit || '')) {
    throw new Error('Packaged Hachidori SOURCE.json does not identify an exact source commit.');
  }
  if (hachidoriSource.repository !== 'https://github.com/bee-san/hachidori') {
    throw new Error('Packaged Hachidori SOURCE.json does not identify the expected upstream repository.');
  }
  if ('release' in hachidoriSource) {
    validateReleaseMetadata(hachidoriSource.release);
  }
  if (hachidoriSource.gsmIntegration?.version !== 1 || !/^[0-9a-f]{64}$/.test(hachidoriSource.gsmIntegration?.sha256 || '')) {
    throw new Error('Packaged Hachidori is missing its GSM integration fingerprint.');
  }
  const readerScripts = hachidoriManifest.content_scripts?.find(item => item.js?.includes('content.js'))?.js || [];
  if (!readerScripts.includes('gsm/bridge.js') || readerScripts.indexOf('gsm/bridge.js') > readerScripts.indexOf('content.js')) {
    throw new Error('Packaged Hachidori does not load its GSM bridge before the reader.');
  }

  const packagedSettings = extractFile(path.join(overlayResourcesDir, 'app.asar'), 'settings.html').toString('utf8');
  if (!packagedSettings.includes('id="dictionaryReaderSelection"') || !packagedSettings.includes('value="hachidori"')) {
    throw new Error('Packaged overlay does not expose the dictionary reader selection in System settings.');
  }

  console.log(`[verify-overlay-package] Verified ${overlayResourcesDir}`);
}

main().catch((error) => {
  console.error(`[verify-overlay-package] ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
