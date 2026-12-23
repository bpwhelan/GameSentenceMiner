// Jiten distributes webpack bundles. Keep the edits at the behavior they change
// so an upstream rebuild can renumber modules without changing the integration.
export function adaptReader(upstream, manifest, bridge) {
    const files = new Map(upstream);
    function replace(name, anchor, replacement, expected = 1) {
        let matches = 0;
        const source = files.get(name)?.toString().replaceAll('\r\n', '\n').replaceAll(anchor, (...args) => {
            matches++;
            return typeof replacement === 'function' ? replacement(...args) : replacement;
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

    // WebView2 opens a separate window for openOptionsPage. Keep the profile
    // migration and missing-key toast, and leave OpenSettingsCommand intact.
    replace('js/background-worker.js',
        /(await \(0,\w+\.migrateToProfiles\)\(\);)\n +await \(0,\w+\.openOptionsPage\)\(\);/g,
        (_match, migrate) => migrate);
    replace('js/background-worker.js',
        /(await this\._failToast\.call\(sender\.tab\.id\);)\n +await \(0,\w+\.openOptionsPage\)\(\);/g,
        (_match, toast) => toast);

    // Each entry point bundles its own copy of the default configuration.
    for (const name of ['ajb', 'background-worker', 'clipboard-reader', 'pdf-reader', 'settings', 'widget']) {
        replace('js/' + name + '.js', 'showParseButton: true,', 'showParseButton: false,');
    }
    replace('js/ajb.js', /const show = await \(0,\w+\.getConfiguration\)\('showParseButton'\);/g, 'const show = false;', 2);
    replace('js/ajb.js', 'document.body.appendChild(this._buttonRoot);',
        '// GSM uses the parse command and hotkey without mounting a floating button.');
    replace('js/ajb.js', '    enter(element, sentence) {\n        this._currentHover = element;', [
        '    enter(element, sentence) {',
        "        if (document.documentElement?.dataset.gsmReaderScope === 'feed' && document.documentElement?.dataset.gsmJitenPopup === 'off') {",
        '            return;',
        '        }',
        '        this._currentHover = element;',
    ].join('\n'));
    replace('js/ajb.js', '        document.body.appendChild(this._root);\n    }\n    async applyConfiguration()', [
        '        if (document.documentElement?.dataset.gsmReaderScope === \'feed\' && document.documentElement?.dataset.gsmJitenStatusBar !== \'on\') {',
        "            this._root.style.display = 'none';",
        '        }',
        '        document.body.appendChild(this._root);',
        '    }',
        '    async applyConfiguration()',
    ].join('\n'));
    replace('js/ajb.js', '    show() {\n        if (!this._enabled || !this._hasContent) {', [
        '    show() {',
        "        if (document.documentElement?.dataset.gsmReaderScope === 'feed' && document.documentElement?.dataset.gsmJitenStatusBar !== 'on') {",
        "            if (this._root) this._root.style.display = 'none';",
        '            return;',
        '        }',
        '        if (!this._enabled || !this._hasContent) {',
    ].join('\n'));
    replace('js/ajb.js', '    hide() {\n        this._isVisible = false;', [
        '    hide() {',
        "        if (document.documentElement?.dataset.gsmReaderScope === 'feed' && document.documentElement?.dataset.gsmJitenStatusBar !== 'on') {",
        "            if (this._root) this._root.style.display = 'none';",
        '        }',
        '        this._isVisible = false;',
    ].join('\n'));
    replace('js/ajb.js', '            this._lastMetaKey = hostEvaluator.metaKey;', [
        '            this._lastMetaKey = hostEvaluator.metaKey;',
        "            if (document.documentElement?.dataset.gsmReaderScope === 'feed') {",
        "                this._lastMetaKey = 'gsm-home-feed';",
        "                if (document.documentElement?.dataset.gsmJitenFeed !== 'enabled') {",
        '                    return;',
        '                }',
        '                canBeTriggered = true;',
        '                relevantMeta = [{',
        "                    id: 'gsm-home-feed-parser',",
        "                    name: 'GSM Home Feed Parser',",
        "                    description: 'Parses GSM Home textfeed lines',",
        "                    host: '<all_urls>',",
        '                    auto: true,',
        '                    allFrames: false,',
        '                    parseVisibleObserver: true,',
        "                    parserClass: 'gsm-home-feed-parser',",
        '                    addedObserver: {',
        "                        observeFrom: 'body',",
        "                        notifyFor: '[data-gsm-jiten-line]',",
        "                        checkNested: '*',",
        '                    },',
        '                }];',
        '            }',
    ].join('\n'));
    replace('js/ajb.js', '    handleNavigationChange() {', [
        '    handleNavigationChange() {',
        "        if (document.documentElement?.dataset.gsmReaderScope === 'feed') {",
        '            return;',
        '        }',
    ].join('\n'));
    replace(
        'js/ajb.js',
        /(_integration_registry__WEBPACK_IMPORTED_MODULE_\d+__\.Registry)\.statusBar\?\.recalculateStats\(\);\n    \}/g,
        (_match, registry) => [
            `${registry}.statusBar?.recalculateStats();`,
            '    }',
            `    _gsmStatusBar() { return ${registry}.statusBar; }`,
            `    _gsmPopupManager() { return ${registry}.popupManager; }`,
        ].join('\n'),
    );
    replace('js/ajb.js', 'if (!isBuiltInReader) {\n    new AJB();\n}', [
        'const gsmScope = document.documentElement?.dataset.gsmReaderScope;',
        "if (!isBuiltInReader && location.href !== 'about:blank' && gsmScope !== 'disabled') {",
        "    if (gsmScope === 'feed') {",
        '        let gsmAjb = null;',
        '        let gsmFeedActive = false;',
        '        const syncGsmFeed = () => {',
        '            const dataset = document.documentElement?.dataset;',
        "            const enabled = dataset?.gsmJitenFeed === 'enabled';",
        '            if (enabled && !gsmAjb) {',
        '                gsmAjb = new AJB();',
        '                gsmFeedActive = true;',
        '            } else if (enabled && !gsmFeedActive) {',
        '                gsmFeedActive = true;',
        '                gsmAjb.installParsers();',
        '            } else if (!enabled && gsmFeedActive && gsmAjb) {',
        '                gsmFeedActive = false;',
        '                gsmAjb.destroyParsers();',
        '            }',
        '            if (gsmAjb) {',
        '                const statusBar = gsmAjb._gsmStatusBar?.();',
        '                const popupManager = gsmAjb._gsmPopupManager?.();',
        "                if (!enabled || dataset?.gsmJitenPopup === 'off') {",
        '                    popupManager?.leave();',
        '                }',
        '                if (statusBar) {',
        "                    const showStatusBar = enabled && dataset?.gsmJitenStatusBar === 'on';",
        "                    if (statusBar._root) statusBar._root.style.display = showStatusBar ? '' : 'none';",
        '                    if (showStatusBar) {',
        '                        statusBar.recalculateStats();',
        '                        if (statusBar._hasContent) statusBar.show();',
        '                    } else {',
        '                        statusBar.hide();',
        '                    }',
        '                }',
        '            }',
        '        };',
        "        window.addEventListener('gsm-jiten-feed-config', syncGsmFeed);",
        "        window.addEventListener('gsm-reader-feed-closed', () => {",
        '            gsmAjb?._gsmPopupManager?.()?.leave();',
        '            const statusBar = gsmAjb?._gsmStatusBar?.();',
        '            if (statusBar) {',
        "                if (statusBar._root) statusBar._root.style.display = 'none';",
        '                statusBar.hide();',
        '            }',
        '        });',
        "        if (document.documentElement?.dataset.gsmJitenFeed === 'enabled') {",
        '            syncGsmFeed();',
        '        }',
        '    } else {',
        '        new AJB();',
        '    }',
        '}',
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
