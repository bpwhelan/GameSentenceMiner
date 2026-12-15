import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {buffer} from 'node:stream/consumers';
import {parseArgs} from 'node:util';
import yauzl from 'yauzl';
import {buildExtension, fingerprint, renameDirectory, withExtensionLock, writeTree} from './extension-build.mjs';

const root = path.resolve(import.meta.dirname, '..');

async function fetchAsset(url) {
    const response = await fetch(url);
    if (!response.ok) throw Error(`Failed to fetch ${url} (HTTP ${response.status})`);
    return response;
}

async function unpack(bytes) {
    const zip = await yauzl.fromBufferPromise(bytes, {strictFileNames: true});
    const files = new Map();
    try {
        for await (const entry of zip.eachEntry()) {
            // yauzl also rejects absolute paths and parent-directory traversal.
            const name = entry.fileName;
            if (name.endsWith('/')) continue;
            if (name.split('/').some(part => !part || part === '.' || part.includes(':')) || files.has(name)) throw Error('Invalid release path ' + name);
            files.set(name, await buffer(await zip.openReadStreamPromise(entry)));
        }
    } finally { zip.close(); }
    return files;
}

export async function syncRelease(extension, {repo, assetName, tagPrefix = ''}) {
    const {name, compose} = extension;
    const {positionals, values: {archive, check}} = parseArgs({allowPositionals: true,
        options: {archive: {type: 'string'}, check: {type: 'boolean'}}});
    const [version] = positionals;
    if (positionals.length !== 1 || !/^\d+(?:\.\d+){2,3}$/.test(version)) {
        throw Error(`Usage: node scripts/sync-${name}.mjs VERSION [--archive ${assetName}] [--check]`);
    }
    const tag = tagPrefix + version;
    const url = `https://github.com/${repo}/releases/download/${tag}/${assetName}`;
    const vendor = path.join(root, 'vendor', name);
    const pin = path.join(root, 'vendor', name + '-release.json');
    const current = JSON.parse(await fs.readFile(pin));
    // A local copy of the pinned archive can be verified entirely offline.
    let expected = current.archiveSha256;
    if (version !== current.version) {
        const metadata = await (await fetchAsset(`https://api.github.com/repos/${repo}/releases/tags/${tag}`)).json();
        const asset = metadata.assets.find(item => item.browser_download_url === url);
        if (!asset || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw Error('No published SHA-256 for ' + url);
        expected = asset.digest.slice(7);
    }
    const bytes = archive ? await fs.readFile(archive) : Buffer.from(await (await fetchAsset(url)).arrayBuffer());
    const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
    if (archiveSha256 !== expected) throw Error(name + ' release ZIP does not match the published digest');
    const files = await unpack(bytes);
    const release = {version, url, archiveSha256, treeSha256: fingerprint(files)};
    if (version === current.version && release.treeSha256 !== current.treeSha256) throw Error('Unpacked release differs from ' + pin);
    await compose(files, release);
    if (!check && version !== current.version) {
        await withExtensionLock(name, async () => {
            if (JSON.parse(await fs.readFile(pin)).archiveSha256 !== current.archiveSha256) throw Error('Concurrent release update for ' + name);
            const stage = await fs.mkdtemp(path.join(root, `build/${name}-release-`));
            const prepared = path.join(stage, 'upstream');
            const previous = path.join(stage, 'previous');
            const newPin = path.join(stage, 'pin.json');
            await writeTree(files, prepared);
            await fs.writeFile(newPin, JSON.stringify(release, null, 2) + '\n');
            await renameDirectory(vendor, previous);
            try {
                await renameDirectory(prepared, vendor);
                await fs.rename(newPin, pin);
            } catch (error) {
                if (await fs.stat(vendor).catch(() => null)) await renameDirectory(vendor, prepared);
                await renameDirectory(previous, vendor);
                throw error;
            }
            await fs.rm(stage, {recursive: true, force: true});
        });
    }
    if (!check) await buildExtension(extension);
    console.log(`Verified upstream ${name} ${version}, SHA-256 ${archiveSha256}`);
}
