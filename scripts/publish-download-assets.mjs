import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  ASSETS_RELEASE_TAG,
  createGitHubBackend,
  createR2Backend,
  formatSummaryMarkdown,
  runMirrorSync,
} from './download-mirror.mjs';

const root = path.resolve(import.meta.dirname, '..');

export function parseCliArgs(argv) {
  const options = {
    publish: false,
    dryRun: false,
    requireBoth: false,
    includeShared: true,
    includeExternal: true,
    categories: undefined,
    explicitAssets: [],
    releaseDirs: [],
    releaseTag: undefined,
    isStable: undefined,
    syncReleaseTags: [],
    syncRecentReleases: 0,
    syncObs: false,
    includePrereleases: true,
    reconcile: true,
    verifyHashes: false,
    forceReleaseOverwrite: false,
    downloadsOnly: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--publish':
        options.publish = true;
        break;
      case '--dry-run':
      case '--verify-only':
        options.dryRun = true;
        break;
      case '--require-both':
        options.requireBoth = true;
        break;
      case '--skip-shared':
        options.includeShared = false;
        break;
      case '--skip-external':
        options.includeExternal = false;
        break;
      case '--categories': {
        const value = argv[++i];
        if (!value) throw Error('--categories requires a comma-separated list');
        options.categories = value
          .split(',')
          .map(item => item.trim())
          .filter(Boolean);
        break;
      }
      case '--asset': {
        const [origin, file, sha256] = argv.slice(i + 1, i + 4);
        if (!origin || !file || !sha256) {
          throw Error('--asset needs URL, file, and SHA-256 or "-"');
        }
        options.explicitAssets.push({origin, file, sha256});
        i += 3;
        break;
      }
      case '--release-dir': {
        const directory = argv[++i];
        if (!directory) throw Error('--release-dir requires a directory path');
        options.releaseDirs.push({directory: path.resolve(directory)});
        break;
      }
      case '--release-tag': {
        const tag = argv[++i];
        if (!tag) throw Error('--release-tag requires a tag name');
        options.releaseTag = tag;
        break;
      }
      case '--stable':
        options.isStable = true;
        break;
      case '--prerelease':
        options.isStable = false;
        break;
      case '--sync-release': {
        const tag = argv[++i];
        if (!tag) throw Error('--sync-release requires a release tag');
        options.syncReleaseTags.push(tag);
        break;
      }
      case '--sync-obs':
        options.syncObs = true;
        break;
      case '--sync-releases': {
        const next = argv[i + 1];
        if (next && /^\d+$/.test(next)) {
          options.syncRecentReleases = Number(next);
          i += 1;
        } else {
          options.syncRecentReleases = 10;
        }
        break;
      }
      case '--release-limit': {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value < 1) {
          throw Error('--release-limit requires a positive integer');
        }
        options.syncRecentReleases = value;
        break;
      }
      case '--include-prereleases':
        options.includePrereleases = true;
        break;
      case '--stable-only':
        options.includePrereleases = false;
        break;
      case '--reconcile':
        options.reconcile = true;
        break;
      case '--no-reconcile':
        options.reconcile = false;
        break;
      case '--verify-hashes':
        options.verifyHashes = true;
        break;
      case '--force-release-overwrite':
        options.forceReleaseOverwrite = true;
        break;
      case '--downloads-only':
        options.downloadsOnly = true;
        break;
      case '--json':
        options.json = true;
        break;
      default:
        throw Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.releaseTag || options.isStable !== undefined) {
    if (options.releaseDirs.length !== 1) {
      throw Error('--release-tag/--stable/--prerelease requires exactly one --release-dir');
    }
    options.releaseDirs[0].releaseTag = options.releaseTag;
    options.releaseDirs[0].isStable = options.isStable;
  }

  if (options.dryRun) {
    options.publish = false;
  }
  return options;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const dryRun = options.dryRun || !options.publish;
  const r2Token = process.env.R2_STORAGE?.trim();

  let r2 = null;
  let github = null;

  const needsRemoteInspection =
    options.publish ||
    options.requireBoth ||
    options.syncObs ||
    options.syncReleaseTags.length > 0 ||
    options.syncRecentReleases > 0 ||
    Boolean(r2Token);

  if (needsRemoteInspection) {
    if (r2Token) {
      r2 = await createR2Backend({token: r2Token});
    } else if (!options.requireBoth) {
      console.log('R2_STORAGE is unset. Mirroring will skip Cloudflare R2.');
    }

    const ghBackend = createGitHubBackend();
    if (await ghBackend.checkAuth()) {
      github = ghBackend;
    } else if (options.publish || options.requireBoth || options.syncReleaseTags.length > 0 || options.syncRecentReleases > 0) {
      if (!options.requireBoth) {
        throw Error(`GitHub authentication (GH_TOKEN or gh auth login) is required for ${ASSETS_RELEASE_TAG} operations`);
      }
    }
  }

  const report = await runMirrorSync({
    repoRoot: root,
    publish: options.publish,
    dryRun,
    requireBoth: options.requireBoth,
    includeShared: options.includeShared,
    includeExternal: options.includeExternal,
    categories: options.categories,
    explicitAssets: options.explicitAssets,
    releaseDirs: options.releaseDirs,
    syncReleaseTags: options.syncReleaseTags,
    syncRecentReleases: options.syncRecentReleases,
    syncObs: options.syncObs,
    includePrereleases: options.includePrereleases,
    reconcile: options.reconcile,
    verifyHashes: options.verifyHashes,
    forceReleaseOverwrite: options.forceReleaseOverwrite,
    downloadsOnly: options.downloadsOnly,
    r2,
    github,
  });

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatSummaryMarkdown(report));
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${formatSummaryMarkdown(report)}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
