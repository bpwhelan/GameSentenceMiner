import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {nativeTargetDirectory, pruneDesktopRuns, root} from './native-paths.mjs';

const GiB = 1024 ** 3;
const warnBelow = 8 * GiB;
const stopBelow = 2 * GiB;

// Cargo can use a shared target on another volume, or one that doesn't exist yet.
async function freeBytes(directory) {
  for (;;) {
    try {
      const {bavail, bsize} = await fs.statfs(directory);
      return bavail * bsize;
    } catch (error) {
      const parent = path.dirname(directory);
      if (error.code !== 'ENOENT' || parent === directory) throw error;
      directory = parent;
    }
  }
}

// A failed repack can strand large temporary packs even on a mostly empty
// volume. Git can identify these files, but an active repack can own them too.
async function gitGarbageBytes() {
  try {
    const {stdout} = await promisify(execFile)('git', ['count-objects', '-v'], {
      cwd: root, windowsHide: true, timeout: 5000, env: {...process.env, LC_ALL: 'C'},
    });
    return Number(stdout.match(/^size-garbage: (\d+)/m)?.[1] ?? 0) * 1024;
  } catch {
    return 0; // Source archives and machines without Git can still build.
  }
}

export async function checkBuildSpace(target, {
  available = freeBytes, prune = pruneDesktopRuns, warn = console.warn, gitGarbage = 0,
} = {}) {
  if (gitGarbage >= GiB) {
    warn(`Git reports ${(gitGarbage / GiB).toFixed(1)} GiB of unrecognized object files. ` +
      'After active Git jobs finish, inspect them with "git count-objects -vH".');
  }
  // Only expire redundant GSM launch copies. The Cargo cache may be shared
  // with other projects and Git's object store belongs to Git.
  let projectFree = await available(root);
  if (projectFree < warnBelow && (await prune()).removed.length) projectFree = await available(root);
  const targetFree = await available(target);
  const free = Math.min(projectFree, targetFree);
  if (free >= warnBelow) return;
  const directory = targetFree < projectFree ? target : root;
  const message = `Only ${(free / GiB).toFixed(1)} GiB free at ${directory}. ` +
    'Check Git temporary files with "git count-objects -vH" and preview Cargo cleanup with "npm run clean:rust -- --dry-run".';
  if (free < stopBelow) throw new Error(`${message} Free at least 2 GiB before building.`);
  warn(message);
}

if (import.meta.main && !process.env.CI) {
  const [target, gitGarbage] = await Promise.all([nativeTargetDirectory(), gitGarbageBytes()]);
  await checkBuildSpace(target, {gitGarbage});
}
