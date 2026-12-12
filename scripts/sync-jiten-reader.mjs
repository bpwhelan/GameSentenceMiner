import {syncRelease} from './sync-extension-release.mjs';
import {jitenReader} from './jiten-reader-integration.mjs';

await syncRelease(jitenReader, {repo: 'Sirush/JitenReader', assetName: 'jiten.reader-chromium.zip', tagPrefix: 'v'});
