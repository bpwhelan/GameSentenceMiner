// Stage the pinned dynamic ONNX Runtime library and licenses for the current OS/arch.
//
//   node scripts/prepare-onnxruntime.mjs
//
// Downloads hash-verified official Microsoft NuGet packages (and the pinned Intel
// macOS archive where NuGet does not ship osx-x64) into `native/onnxruntime/` and
// optionally copies them into a staged desktop app directory.
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import yauzl from 'yauzl';
import {root} from './native-paths.mjs';

export const ONNXRUNTIME_VERSION = '1.24.2';

const NUGET_URL = `https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/${ONNXRUNTIME_VERSION}/microsoft.ml.onnxruntime.${ONNXRUNTIME_VERSION}.nupkg`;
const NUGET_SHA256 = '782564d3d68e87269ea1812cc94710ad06fe014faf093f01a6f89d0bd58719d3';

const MAC_X64_TGZ_URL = `https://blob.handy.computer/onnxruntime-osx-x86_64-${ONNXRUNTIME_VERSION}.tgz`;
const MAC_X64_TGZ_SHA256 = '590cee05699047b85e4a8115b4cec792073c2972ce78de383356a552a296a9c4';

const NOTICES = [
  {
    name: 'LICENSE',
    entry: 'LICENSE',
    sha256: 'c250d6278f0b47a6439fb7592b08b58a55eb9f535aa49a1db63211c3f982b674',
  },
  {
    name: 'ThirdPartyNotices.txt',
    entry: 'ThirdPartyNotices.txt',
    sha256: 'fb0af774b4d7cffc5b9d046f2aaeade2f37df2f80abf8033c95dfffcc77a8866',
  },
];

// On Windows, renaming to `gsm_onnxruntime.dll` keeps Win32's basename-based DLL
// loader isolated from Windows Snipping Tool OneOCR's `onnxruntime.dll` while
// preserving Microsoft's Authenticode signature intact.
export const TARGETS = {
  'win32-x64': {
    filename: 'gsm_onnxruntime.dll',
    source: 'nuget',
    entry: 'runtimes/win-x64/native/onnxruntime.dll',
    sha256: '114947d633e6844ce3c4b51ef6678f776628571d08a5763859c61642c8dcca9c',
  },
  'win32-arm64': {
    filename: 'gsm_onnxruntime.dll',
    source: 'nuget',
    entry: 'runtimes/win-arm64/native/onnxruntime.dll',
    sha256: 'd4c4d939c8bd1e93a86bc5a45b37a1fdd08dce34d8231db014a7e4a023923f5a',
  },
  'linux-x64': {
    filename: 'libonnxruntime.so',
    source: 'nuget',
    entry: 'runtimes/linux-x64/native/libonnxruntime.so',
    sha256: 'ffc84d48e845cf0b562ba4ea5ca32aaafc0d4069019fef4f63095b307d0270ad',
  },
  'linux-arm64': {
    filename: 'libonnxruntime.so',
    source: 'nuget',
    entry: 'runtimes/linux-arm64/native/libonnxruntime.so',
    sha256: 'e18fe095919d8613ead3a31ff78212bde4fad929418a9b48f49d61c829ed5c82',
  },
  'darwin-arm64': {
    filename: `libonnxruntime.${ONNXRUNTIME_VERSION}.dylib`,
    source: 'nuget',
    entry: 'runtimes/osx-arm64/native/libonnxruntime.dylib',
    sha256: '8e88284d3b4395b1e532831ac05eb0ffa3673a62df32349e1b0fd64542cb827d',
  },
  'darwin-x64': {
    filename: `libonnxruntime.${ONNXRUNTIME_VERSION}.dylib`,
    source: 'mac-x64-tgz',
    entry: `onnxruntime-osx-x86_64-${ONNXRUNTIME_VERSION}/lib/libonnxruntime.${ONNXRUNTIME_VERSION}.dylib`,
    sha256: '577ad476c652abe57818cd0d1944bd6b0cce01e3e348451ff6a7bc7496f63c09',
  },
};

export const onnxRuntimeOutput = path.join(root, 'native/onnxruntime');
export const macOnnxRuntimeLibrary = path.join(
  onnxRuntimeOutput,
  `libonnxruntime.${ONNXRUNTIME_VERSION}.dylib`,
);

export function onnxRuntimeTarget(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const target = TARGETS[key];
  if (!target) {
    throw Error(`Unsupported ONNX Runtime platform: ${key}`);
  }
  return target;
}

export function onnxRuntimeFilename(platform = process.platform, arch = process.arch) {
  return onnxRuntimeTarget(platform, arch).filename;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fileMatchesSha256(filePath, expected) {
  try {
    const bytes = await fs.readFile(filePath);
    return sha256(bytes) === expected;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function downloadVerified(url, expectedSha256, label) {
  const response = await fetch(url, {signal: AbortSignal.timeout(300_000)});
  if (!response.ok) {
    throw Error(`Downloading ${label} failed with HTTP ${response.status}: ${url}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== expectedSha256) {
    throw Error(`Unexpected SHA-256 for ${label}: expected ${expectedSha256}, got ${actual}`);
  }
  return bytes;
}

function extractZipEntries(zipBuffer, wantedNames) {
  const wanted = new Set(wantedNames);
  const results = new Map();
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zipBuffer, {lazyEntries: true}, (openError, zip) => {
      if (openError) return reject(openError);
      zip.on('error', reject);
      zip.on('entry', entry => {
        if (!wanted.has(entry.fileName)) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => {
            results.set(entry.fileName, Buffer.concat(chunks));
            if (results.size === wanted.size) {
              zip.close();
              resolve(results);
            } else {
              zip.readEntry();
            }
          });
        });
      });
      zip.on('end', () => resolve(results));
      zip.readEntry();
    });
  });
}

function extractTarGzEntry(tgzBuffer, wantedName) {
  const tar = zlib.gunzipSync(tgzBuffer);
  let offset = 0;
  let longName = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeText || '0', 8);
    const typeFlag = header[156];
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (typeFlag === 76 /* 'L' GNU long name */) {
      longName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/, '');
    } else {
      const name = (longName ?? (prefix ? `${prefix}/${rawName}` : rawName)).replace(/^\.\//, '');
      longName = null;
      if (name === wantedName && (typeFlag === 0 || typeFlag === 48 /* '0' */)) {
        return Buffer.from(tar.subarray(dataStart, dataEnd));
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  throw Error(`Entry ${wantedName} was not found in tar archive`);
}

async function writeAtomic(filePath, data, {executable = false} = {}) {
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  const staged = `${filePath}.tmp-${process.pid}`;
  await fs.writeFile(staged, data, executable ? {mode: 0o755} : undefined);
  try {
    await fs.rename(staged, filePath);
  } catch (error) {
    await fs.rm(staged, {force: true}).catch(() => {});
    throw error;
  }
}

export async function verifyOnnxRuntime(
  directory = onnxRuntimeOutput,
  {platform = process.platform, arch = process.arch, bundledMac = false} = {},
) {
  const target = onnxRuntimeTarget(platform, arch);
  for (const notice of NOTICES) {
    const filePath = path.join(directory, notice.name);
    if (!(await fileMatchesSha256(filePath, notice.sha256))) {
      throw Error(`Invalid or missing ONNX Runtime notice: ${filePath}`);
    }
  }
  const libraryPath = bundledMac ? macOnnxRuntimeLibrary : path.join(directory, target.filename);
  if (!(await fileMatchesSha256(libraryPath, target.sha256))) {
    throw Error(`Invalid or missing ONNX Runtime library (${ONNXRUNTIME_VERSION}): ${libraryPath}`);
  }
  return libraryPath;
}

async function cleanStaleFiles(directory, keepNames) {
  const entries = await fs.readdir(directory, {withFileTypes: true}).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (keepNames.has(entry.name)) continue;
    await fs.rm(path.join(directory, entry.name), {recursive: true, force: true}).catch(() => {});
  }
}

export async function prepareOnnxRuntime({
  destination,
  cacheDir = onnxRuntimeOutput,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const target = onnxRuntimeTarget(platform, arch);
  const keep = new Set([target.filename, ...NOTICES.map(n => n.name)]);

  const alreadyValid = await verifyOnnxRuntime(cacheDir, {platform, arch}).then(
    () => true,
    () => false,
  );

  if (!alreadyValid) {
    console.log(`Preparing dynamic ONNX Runtime ${ONNXRUNTIME_VERSION} for ${platform}-${arch}...`);
    await fs.mkdir(cacheDir, {recursive: true});
    await cleanStaleFiles(cacheDir, keep);

    const nugetBytes = await downloadVerified(
      NUGET_URL,
      NUGET_SHA256,
      `Microsoft.ML.OnnxRuntime.${ONNXRUNTIME_VERSION}.nupkg`,
    );
    const wantedFromNuget = NOTICES.map(n => n.entry);
    if (target.source === 'nuget') wantedFromNuget.push(target.entry);
    const extracted = await extractZipEntries(nugetBytes, wantedFromNuget);

    for (const notice of NOTICES) {
      const data = extracted.get(notice.entry);
      if (!data) throw Error(`Missing ${notice.entry} in ONNX Runtime NuGet package`);
      if (sha256(data) !== notice.sha256) {
        throw Error(`Unexpected SHA-256 for ${notice.name}`);
      }
      await writeAtomic(path.join(cacheDir, notice.name), data);
    }

    let libraryData;
    if (target.source === 'nuget') {
      libraryData = extracted.get(target.entry);
      if (!libraryData) throw Error(`Missing ${target.entry} in ONNX Runtime NuGet package`);
    } else if (target.source === 'mac-x64-tgz') {
      const tgzBytes = await downloadVerified(
        MAC_X64_TGZ_URL,
        MAC_X64_TGZ_SHA256,
        `onnxruntime-osx-x86_64-${ONNXRUNTIME_VERSION}.tgz`,
      );
      libraryData = extractTarGzEntry(tgzBytes, target.entry);
    } else {
      throw Error(`Unsupported ONNX Runtime source: ${target.source}`);
    }

    const actualLibSha = sha256(libraryData);
    if (actualLibSha !== target.sha256) {
      throw Error(
        `Unexpected SHA-256 for ${target.filename}: expected ${target.sha256}, got ${actualLibSha}`,
      );
    }
    await writeAtomic(path.join(cacheDir, target.filename), libraryData, {
      executable: platform !== 'win32',
    });
    await verifyOnnxRuntime(cacheDir, {platform, arch});
  }

  if (destination) {
    await fs.mkdir(destination, {recursive: true});
    for (const notice of NOTICES) {
      await fs.copyFile(path.join(cacheDir, notice.name), path.join(destination, notice.name));
    }
    // On macOS, Tauri bundles & codesigns the dylib inside Contents/Frameworks/
    // via `bundle.macOS.frameworks`, so skip copying it into Resources/app/.
    if (platform !== 'darwin') {
      const destLib = path.join(destination, target.filename);
      await fs.copyFile(path.join(cacheDir, target.filename), destLib);
      if (platform !== 'win32') await fs.chmod(destLib, 0o755);
    }
    await verifyOnnxRuntime(destination, {platform, arch, bundledMac: platform === 'darwin'});
  }

  return {
    version: ONNXRUNTIME_VERSION,
    filename: target.filename,
    libraryPath: path.join(cacheDir, target.filename),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareOnnxRuntime();
}
