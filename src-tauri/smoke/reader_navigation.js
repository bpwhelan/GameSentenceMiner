(async () => {
    const waitFor = async (selector) => {
        for (let i = 0; i < 80; i++) {
            const element = document.querySelector(selector);
            if (element?.getClientRects().length) return element;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error('Reader control missing or hidden: ' + selector);
    };

    await waitFor('.desktop-nav [data-page="obs"][aria-current="page"]');
    const platform = window.gsmEnv.platform;
    const pages = ['stats', 'launcher', 'ocr', 'external-sources', 'textprocessing', 'dictionary', 'mining', 'overlay', 'console', 'settings'];
    if (platform === 'win32' || platform === 'linux') pages.push('texthook');
    if (platform === 'win32') pages.push('speech');
    for (const page of pages) await waitFor(`.desktop-nav [data-page="${page}"]`);

    const find = await waitFor('.desktop-nav .desktop-find');
    find.focus();
    find.click();
    const search = await waitFor('.desktop-find-dialog[open] #settings-hub-search:focus');
    search.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
    await waitFor('.desktop-nav .desktop-find:focus');

    const options = await waitFor('.reader-overlay > button[aria-expanded]');
    options.click();
    await waitFor('#reader-overlay-options .home-overlay-primary-btn');
    const calibration = document.querySelector('#reader-overlay-options [data-overlay-calibration]');
    const available = !!calibration?.getClientRects().length;
    if (available && platform !== 'win32') calibration.click();
    else options.click();
    return available;
})()
