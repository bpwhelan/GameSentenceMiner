import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {buildExtension, fingerprint, readTree} from './extension-build.mjs';
import {defaultCustomPopupCss, defaultCustomPopupOuterCss} from '../GSM_Overlay/integrations/yomitan/js/data/gsm-overlay-recommended-settings.js';

const root = path.resolve(import.meta.dirname, '..');
const addonRoot = path.join(root, 'GSM_Overlay/integrations/yomitan');
const downloadableAssets = JSON.parse(await fs.readFile(path.join(root, 'native/gsm-downloads/assets.json')));

function insertBefore(text, anchor, addition) {
    if (text.split(anchor).length !== 2) throw Error('Upstream Yomitan markup changed at ' + anchor);
    return text.replace(anchor, () => addition + '\n' + anchor);
}

export async function compose(upstream, release, {name = 'Yomitan', overrides, skip = [], configureManifest} = {}) {
    if (fingerprint(upstream) !== release.treeSha256) throw Error(`The ${name} input differs from the pinned upstream release`);
    const files = new Map(upstream);
    for (const [asset, {sha256}] of Object.entries(downloadableAssets)) {
        if (!asset.startsWith('yomitan/')) continue;
        const name = asset.slice('yomitan/'.length);
        const data = files.get(name);
        if (!data || createHash('sha256').update(data).digest('hex') !== sha256) {
            throw Error('Update the downloadable asset catalog for ' + asset);
        }
        files.delete(name);
    }
    const sidecar = await readTree(addonRoot);
    for (const filename of skip) sidecar.delete(filename);
    if (overrides) {
        for (const [filename, bytes] of await readTree(overrides)) sidecar.set(filename, bytes);
    }
    for (const [name, bytes] of sidecar) {
        if (!name.endsWith('.js')) continue;
        const original = name.replace(/\.js$/, '.upstream.js');
        const wrapsUpstream = bytes.includes(path.posix.basename(original));
        if (files.has(name) !== wrapsUpstream) throw Error('Upstream Yomitan module changed at ' + name);
        if (wrapsUpstream) {
            // Resolve upstream imports to the adapter. Its super implementation
            // stays byte-identical, with the same relative module/asset URLs.
            if (files.has(original)) {
                throw Error('Missing or ambiguous upstream module for ' + name);
            }
            files.set(original, files.get(name));
        }
        files.set(name, bytes);
    }
    const text = name => files.get(name).toString();
    const fragment = name => sidecar.get('fragments/' + name).toString().trimEnd();
    const set = (name, value) => files.set(name, Buffer.from(value));
    const setJson = (name, value) => set(name, JSON.stringify(value, null, 4) + '\n');

    const manifest = JSON.parse(text('manifest.json'));
    if (manifest.version !== release.version) throw Error('Unexpected Yomitan version ' + manifest.version);
    manifest.name = name + ' for GSM Overlay';
    configureManifest?.(manifest);
    setJson('manifest.json', manifest);

    const schemaFile = 'data/schemas/options-schema.json';
    const schema = JSON.parse(text(schemaFile));
    const profile = schema.properties.profiles.items.properties.options.properties;
    const general = profile.general.properties;
    const scanning = profile.scanning.properties;
    general.showGuide.default = false;
    for (const name of ['usePopupShadowDom', 'useSecurePopupFrameUrl']) Object.assign(general[name], {default: false, const: false});
    for (const name of ['popupTheme', 'popupOuterTheme']) general[name].default = 'dark';
    general.customPopupCss.default = defaultCustomPopupCss;
    general.customPopupOuterCss.default = defaultCustomPopupOuterCss;
    Object.entries({selectText: false, layoutAwareScan: false, autoHideResults: true,
        hidePopupOnCursorExit: true, hidePopupOnCursorExitDelay: 50}).forEach(([key, value]) => { scanning[key].default = value; });
    scanning.inputs.default[0].include = '';
    scanning.inputs.items.properties.include.default = '';
    schema.properties.global.required.push('gsmOverlayRecommendations', 'gsmStartupGuideMigrated');
    schema.properties.global.properties.gsmStartupGuideMigrated = {type: 'boolean', default: true};
    schema.properties.global.properties.gsmOverlayRecommendations = JSON.parse(fragment('recommendations-schema.json'));
    setJson(schemaFile, schema);

    const catalogueFile = 'data/recommended-dictionaries.json';
    const catalogue = JSON.parse(text(catalogueFile));
    catalogue.ja.terms.push({name: 'GSM Character Dictionary', description: 'A dictionary of Japanese names from VNDB and Anilist created by GSM.',
        homepage: 'http://127.0.0.1:7275/database', downloadUrl: 'http://127.0.0.1:7275/api/yomitan-dict'});
    setJson(catalogueFile, catalogue);

    set('settings.html', insertBefore(text('settings.html'), '    <!-- Notifications -->', fragment('recommendations-button.html')));
    set('templates-modals.html', insertBefore(text('templates-modals.html'), '</template>\n\n<template id="settings-modals-template">',
        fragment('recommendations-modal.html')));
    set('templates-settings.html', insertBefore(text('templates-settings.html'), '</body></html>', fragment('recommendations-pack.html')));
    for (const name of ['display.css', 'settings.css']) set('css/' + name, text('css/' + name) + '\n' + fragment(name) + '\n');
    return files;
}

export const yomitan = {name: 'yomitan', compose, sourceMetadata: info => info};

export function buildYomitan(options) {
    return buildExtension(yomitan, options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const {upstream, revision} = await buildYomitan({check: process.argv.includes('--check')});
    console.log(`GSM Yomitan ${upstream} (${revision.slice(0, 12)})`);
}
