import path from 'node:path';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {buildExtension} from './extension-build.mjs';
import {compose} from './yomitan-integration.mjs';

// A dedicated Chromium origin keeps dictionaries and settings stable across GSM updates.
const publicKey = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqhCYWFuO82kEv1YkuQzK0sem3JkSCWyp/zVJZuYQJ7c0Dy9MrqHOE9b7Lh+/g4Bb+jm8JEJ3lCdkpShzCi1toaTnQjIUh5qDBO57kjof4T2QF8NMQwfE2HDmHdxIRyZ7wPSCZHbdLmZRchBCgjwqASZK3KpxZF8aBA6z3TdWc57pgXxZr+oyopNBozkfUapDTUiQcGTIlVXEoYmYQv/QPJu5rmrT5VzMP7VJLoYQ5p5an1RczovStT0myMUS4Zr1QsF0/LFSuNnCqf2hoaqOf7WYjgpCbySAiOX7KbZ6byTx9J1IRpNTa+n/JxAlpFN7yKE/yWqw7ehFWBZYQHTlQwIDAQAB';

export function buildOwotan(options) {
    return buildExtension({
        name: 'owotan',
        compose: async (files, release) => {
            const extension = await compose(files, release, {
                name: 'OwOtan',
                overrides: path.resolve(import.meta.dirname, '../GSM_Overlay/integrations/owotan'),
                skip: ['js/dictionary/dictionary-database.js'],
                configureManifest(manifest) {
                    manifest.key = publicKey;
                    // The published, portable hoshidicts module uses one WASM thread.
                    delete manifest.cross_origin_embedder_policy;
                    delete manifest.cross_origin_opener_policy;
                },
            });
            const application = extension.get('js/application.upstream.js').toString();
            const workerCheck = "'service_worker' in background && typeof background.service_worker === 'string'";
            if (application.split(workerCheck).length !== 2) throw Error('OwOtan background detection changed');
            extension.set('js/application.upstream.js', Buffer.from(application.replace(workerCheck,
                "typeof chrome.offscreen?.createDocument === 'function'")));
            // Electron supplies a background page when its service worker
            // cannot create an offscreen document. Only one backend owns the engine.
            const mainPath = 'js/background/background-main.js';
            const main = extension.get(mainPath).toString();
            if (main.split('void main();').length !== 2) throw Error('OwOtan background entry point changed');
            extension.set(mainPath, Buffer.from(main.replace('void main();',
                "if (typeof document !== 'undefined' || typeof chrome.offscreen?.createDocument === 'function') void main();")));
            // Use the same Dexie export codec that created Yomitan's backups,
            // including its binary and Blob encodings. Load it only during migration.
            extension.set('lib/dexie.js', await fs.readFile(new URL('../vendor/yomitan/lib/dexie.js', import.meta.url)));
            return extension;
        },
        sourceMetadata: info => info,
    }, options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const {upstream, revision} = await buildOwotan({check: process.argv.includes('--check')});
    console.log(`GSM OwOtan ${upstream} (${revision.slice(0, 12)})`);
}
