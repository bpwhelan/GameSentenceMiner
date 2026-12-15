import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import lockfile from 'proper-lockfile';

const root = path.resolve(import.meta.dirname, '..');

export async function readTree(directory, prefix = '', files = new Map()) {
    for (const entry of await fs.readdir(directory, {withFileTypes: true})) {
        const filename = path.join(directory, entry.name);
        const name = prefix + entry.name;
        if (entry.isDirectory()) await readTree(filename, name + '/', files);
        else if (entry.isFile()) files.set(name, await fs.readFile(filename));
        else throw Error('Unexpected linked extension resource ' + filename);
    }
    return files;
}

export function fingerprint(files) {
    const digest = createHash('sha256');
    for (const name of [...files.keys()].sort()) {
        digest.update(name + '\0');
        digest.update(createHash('sha256').update(files.get(name)).digest());
    }
    return digest.digest('hex');
}

export async function renameDirectory(from, to) {
    // Windows Defender and Chromium can briefly retain a handle after closing
    // a newly written script. Preserve the old directory until it can move.
    for (let attempt = 0; ; ++attempt) {
        try { return await fs.rename(from, to); }
        catch (error) {
            if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
            await new Promise(resolve => setTimeout(resolve, 75 * (attempt + 1)));
        }
    }
}

export async function writeTree(files, directory) {
    for (const [name, data] of files) {
        const dest = path.join(directory, name);
        await fs.mkdir(path.dirname(dest), {recursive: true});
        await fs.writeFile(dest, data);
    }
}

export async function withExtensionLock(name, action) {
    const build = path.join(root, 'build');
    await fs.mkdir(build, {recursive: true});
    const canonicalBuild = await fs.realpath(build);
    const lockTarget = path.join(canonicalBuild, `${name}-integration`);
    const releaseLock = await lockfile.lock(lockTarget, {
        realpath: false,
        lockfilePath: `${lockTarget}.lock`,
        retries: {retries: 60, minTimeout: 100, maxTimeout: 500},
        stale: 60000,
    });
    try { return await action(); } finally { await releaseLock(); }
}

export async function buildExtension({name, directory = name, compose, sourceMetadata}, {check = false} = {}) {
    const stockRoot = path.join(root, 'vendor', name);
    const target = path.join(root, 'GSM_Overlay', directory);
    return withExtensionLock(name, async () => {
        const release = JSON.parse(await fs.readFile(path.join(root, `vendor/${name}-release.json`)));
        const files = await compose(await readTree(stockRoot), release);
        const revision = fingerprint(files);
        const info = {upstream: release.version, revision};
        files.set('SOURCE.json', Buffer.from(JSON.stringify(sourceMetadata(info), null, 2) + '\n'));
        let existing;
        try { existing = await readTree(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (existing && files.size === existing.size && [...files].every(([name, data]) => existing.get(name)?.equals(data))) return info;
        if (check) throw Error(`The generated ${name} extension is out of date. Run npm run build:${name}.`);
        // Prepare and verify all inputs before replacing the installed development
        // directory. Keep its location stable for Chromium profiles without a key.
        const stage = await fs.mkdtemp(path.join(root, `build/${name}-stage-`));
        const prepared = path.join(stage, 'extension');
        const backup = path.join(stage, 'previous');
        try {
            await writeTree(files, prepared);
            if (existing) await renameDirectory(target, backup);
            try { await renameDirectory(prepared, target); }
            catch (error) {
                if (existing) await renameDirectory(backup, target);
                throw error;
            }
        } finally {
            // A failed restore leaves the user's last bundle in the staging
            // directory for recovery. Remove it only after a successful publish.
            if (await fs.stat(target).then(s => s.isDirectory(), () => false)) await fs.rm(stage, {recursive: true, force: true});
        }
        return info;
    });
}
