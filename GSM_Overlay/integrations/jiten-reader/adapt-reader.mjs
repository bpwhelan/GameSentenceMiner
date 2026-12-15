// Jiten distributes webpack bundles. Keep the edits at the behavior they change
// so an upstream rebuild can renumber modules without changing the integration.
export function adaptReader(upstream, manifest, bridge) {
    const files = new Map(upstream);
    function replace(name, anchor, replacement, expected = 1) {
        let matches = 0;
        const source = files.get(name)?.toString().replaceAll('\r\n', '\n').replaceAll(anchor, () => {
            matches++;
            return replacement;
        });
        if (matches !== expected) throw Error(`Jiten Reader hook changed in ${name}: ${anchor}`);
        files.set(name, Buffer.from(source));
    }

    const bridgePath = 'js/gsm-settings-bridge.js';
    const contentScripts = manifest.content_scripts.filter(script => script.js?.includes('js/ajb.js'));
    if (contentScripts.length !== 1 || files.has(bridgePath)) throw Error('Unexpected Jiten Reader content scripts');
    contentScripts[0].js.push(bridgePath);
    manifest.name = 'Jiten Reader for GSM Overlay';
    manifest.key = 'RDnU8X9qESWlTcGD55Vsdlfna93HJo1g';
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    files.set(bridgePath, bridge);

    // Each entry point bundles its own copy of the default configuration.
    for (const name of ['ajb', 'background-worker', 'clipboard-reader', 'pdf-reader', 'settings', 'widget']) {
        replace('js/' + name + '.js', 'showParseButton: true,', 'showParseButton: false,');
    }
    replace('js/ajb.js', /const show = await \(0,\w+\.getConfiguration\)\('showParseButton'\);/g, 'const show = false;', 2);
    replace('js/ajb.js', 'document.body.appendChild(this._buttonRoot);',
        '// GSM uses the parse command and hotkey without mounting a floating button.');
    replace('js/ajb.js', 'if (!isBuiltInReader) {', [
        'const gsmScope = document.documentElement?.dataset.gsmReaderScope;',
        "if (!isBuiltInReader && location.href !== 'about:blank' && gsmScope !== 'disabled' && gsmScope !== 'feed') {",
    ].join('\n'));
    replace('views/settings.html', `            <div>
              <div class="checkbox">
                <input type="checkbox" id="showParseButton" name="showParseButton" />
                <label for="showParseButton">
                  Show a small parse page button at the bottom right of manually parsed pages
                </label>
              </div>
            </div>
`, '');

    for (const name of ['js/background-worker.js', 'js/settings.js']) {
        // Generate an ID before the retry loop. The broker consumes the header
        // and can recognize a repeated write after the original timed out.
        const url = 'const usedUrl = new URL(`${baseUrl}/${action}`);';
        replace(name, url, url + '\n    const requestId = crypto.randomUUID();');
        const authorization = 'Authorization: `ApiKey ${apiToken}`,';
        replace(name, authorization, authorization + "\n                    'X-GSM-Request-Id': requestId,");
    }
    return files;
}
