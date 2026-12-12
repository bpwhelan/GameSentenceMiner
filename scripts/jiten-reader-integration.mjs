import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildExtension, fingerprint} from './extension-build.mjs';
import {adaptReader} from '../GSM_Overlay/integrations/jiten-reader/adapt-reader.mjs';

async function compose(upstream, release) {
    if (fingerprint(upstream) !== release.treeSha256) throw Error('The Jiten Reader input differs from the pinned upstream release');
    const manifest = JSON.parse(upstream.get('manifest.json'));
    if (manifest.version !== release.version) throw Error('Unexpected Jiten Reader version ' + manifest.version);
    const bridge = await fs.readFile(new URL('../GSM_Overlay/integrations/jiten-reader/gsm-settings-bridge.js', import.meta.url));
    return adaptReader(upstream, manifest, bridge);
}

export const jitenReader = {
    name: 'jiten-reader',
    directory: 'jiten.reader',
    compose,
    // Both desktop hosts use this field to refresh existing Linux profile copies.
    sourceMetadata: ({upstream, revision}) => ({upstream, gsmIntegration: {sha256: revision}}),
};

export function buildJitenReader(options) {
    return buildExtension(jitenReader, options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const {upstream, revision} = await buildJitenReader({check: process.argv.includes('--check')});
    console.log(`GSM Jiten Reader ${upstream} (${revision.slice(0, 12)})`);
}
