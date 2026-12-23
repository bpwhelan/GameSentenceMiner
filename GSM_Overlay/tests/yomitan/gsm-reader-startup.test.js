import {readFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {runInNewContext} from 'node:vm';
import {afterEach, expect, test, vi} from 'vitest';
import {Backend as OwotanBackend} from '../../owotan/js/background/backend.js';
import {JsonSchema} from '../../yomitan/js/data/json-schema.js';
import {OptionsUtil} from '../../yomitan/js/data/options-util.js';

afterEach(() => vi.unstubAllGlobals());

test('Yomitan defaults to a quiet startup, migrates saved defaults once and respects later opt-ins', async () => {
    const util = new OptionsUtil();
    const schema = new URL('../../yomitan/data/schemas/options-schema.json', import.meta.url);
    util._optionsSchema = new JsonSchema(JSON.parse(readFileSync(schema, 'utf8')));
    const options = util.getDefault();
    expect(options.profiles[0].options.general.showGuide).toBe(false);

    delete options.global.gsmStartupGuideMigrated;
    options.profiles[0].options.general.showGuide = true;
    options.profiles.push(structuredClone(options.profiles[0]));
    const migrated = await util.update(options);
    const guides = (settings) => settings.profiles.map(({options}) => options.general.showGuide);
    expect(guides(migrated)).toEqual([false, false]);
    migrated.profiles[0].options.general.showGuide = true;
    expect(guides(await util.update(structuredClone(migrated)))).toEqual([true, false]);
});

test('legacy template migration keeps the warning without opening a welcome window', async () => {
    const util = new OptionsUtil();
    const set = vi.fn();
    const create = vi.fn((_tab, done) => done({}));
    vi.stubGlobal('chrome', {runtime: {getURL: (url) => url}, storage: {session: {set}}, tabs: {create}});
    util._applyAnkiFieldTemplatesPatch = vi.fn();
    await util._updateVersion21({profiles: [{options: {anki: {fieldTemplates: 'custom'}}}]});
    expect(set).toHaveBeenCalledWith({needsCustomTemplatesWarning: true});
    expect(create).not.toHaveBeenCalled();
});

test('OwOtan stays quiet on first start even when WebView2 supports tabs', async () => {
    const backend = {_openWelcomeGuidePage: vi.fn(), _getAllTabs: async () => []};
    vi.stubGlobal('chrome', {
        runtime: {getURL: (url) => url},
        storage: {local: {get: async () => ({}), set: vi.fn()}},
        tabs: {create: vi.fn()},
    });
    await OwotanBackend.prototype._openWelcomeGuidePageOnFirstStart.call(backend);
    expect(backend._openWelcomeGuidePage).not.toHaveBeenCalled();
});

test('Jiten migrates profiles and reports a missing key but only opens settings on request', async () => {
    const worker = new URL('../../jiten.reader/js/background-worker.js', import.meta.url);
    const onInstalled = {addListener: vi.fn()};
    const onMessage = {addListener: vi.fn()};
    const openOptionsPage = vi.fn();
    const sendMessage = vi.fn((_id, _message, _options, done) => done());
    const local = {get: async () => ({}), set: vi.fn(), remove: vi.fn()};
    const chrome = {
        runtime: {onInstalled, onMessage, openOptionsPage},
        action: {setIcon: vi.fn(), setTitle: vi.fn()},
        storage: {local, onChanged: {addListener: vi.fn()}},
        tabs: {sendMessage},
    };
    runInNewContext(readFileSync(worker, 'utf8'), {chrome, navigator: {userAgent: 'WebView2'}, structuredClone});
    const dispatch = (command) => new Promise((resolve, reject) => {
        for (const [listener] of onMessage.addListener.mock.calls) {
            if (listener({command, args: []}, {tab: {id: 1}}, resolve)) return;
        }
        reject(new Error(`Unhandled command ${command}`));
    });

    onInstalled.addListener.mock.calls[0][0]({reason: 'install'});
    await setImmediate();
    expect(local.set).toHaveBeenCalledWith(expect.objectContaining({__profiles__: expect.any(String)}));
    expect(openOptionsPage).not.toHaveBeenCalled();
    expect(await dispatch('ParseCommand')).toMatchObject({success: true});
    expect(sendMessage.mock.calls[0][1].event).toBe('toast');
    expect(openOptionsPage).not.toHaveBeenCalled();
    expect(await dispatch('OpenSettingsCommand')).toMatchObject({success: true});
    expect(openOptionsPage).toHaveBeenCalledOnce();
});
