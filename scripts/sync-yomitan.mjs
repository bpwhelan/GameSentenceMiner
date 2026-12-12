import {syncRelease} from './sync-extension-release.mjs';
import {yomitan} from './yomitan-integration.mjs';

await syncRelease(yomitan, {repo: 'yomidevs/yomitan', assetName: 'yomitan-chrome.zip'});
