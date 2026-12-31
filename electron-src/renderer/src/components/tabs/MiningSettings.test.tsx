// @vitest-environment jsdom
import { choose, openMenu } from '../../../test/contextMenu';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { MiningSettings } from './MiningSettings';

const invoke = vi.fn();
const profiles = [
    { name: 'VN', parent: null, scenes: ['Game'] },
    { name: 'Game', parent: 'VN', scenes: ['Game'] },
];
const field = {
    path: 'audio.enabled',
    value: true,
    pinned: false,
    baseValue: true,
    options: [],
    range: null,
};
let node: HTMLDivElement;
let root: Root;
const listeners = new Map<string, () => void>();
type Destination = { root: string; subtab: string; query?: string };
let pinned: boolean;
let audioEnabled: boolean;
let audioOffset: number;
let active: string;
let beforeApply: () => void | Promise<void>;

beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    listeners.clear();
    pinned = false;
    audioEnabled = true;
    audioOffset = 0;
    active = 'Game';
    beforeApply = () => {};
    invoke.mockReset();
    invoke.mockImplementation(async (channel: string, input) => {
        if (channel === 'settings.mining.ankiChoices') return input.model ? ['Expression', 'Sentence'] : ['Mining'];
        if (channel === 'settings.mining.apply') {
            await beforeApply();
            for (const edit of input.changes ?? []) {
                if (edit.path === field.path) {
                    pinned = !edit.inherit;
                    audioEnabled = edit.inherit ? true : edit.value;
                } else if (edit.path === 'audio.beginning_offset') {
                    audioOffset = edit.value;
                }
            }
        }
        const target = input.target === undefined ? active : input.target;
        return {
            target,
            active,
            profiles,
            fields:
                input.view === 'obs'
                    ? [
                          { ...field, path: 'obs.password', global: true, value: 'local' },
                          { ...field, path: 'obs.recording_fps', global: true, value: 30 },
                      ]
                    : target === null
                      ? [{ ...field, path: 'ai.api_key', value: 'private' }]
                      : [
                            { ...field, pinned, value: audioEnabled },
                            { ...field, path: 'audio.beginning_offset', value: audioOffset },
                            { ...field, path: 'general.native_language', value: 'en' },
                            { ...field, path: 'general.use_clipboard', value: false, baseValue: false },
                            { ...field, path: 'general.use_websocket', value: true },
                            { ...field, path: 'general.websocket_sources', global: true, value: [{ name: 'Agent', uri: 'localhost:9001', enabled: true }] },
                            { ...field, path: 'general.single_port', global: true, value: 7275 },
                            { ...field, path:'anki.url', global:true, value:'http://127.0.0.1:8765' },
                          { ...field, path:'anki.note_type', value:'Mining' },
                          { ...field, path: 'anki.sentence.name', value: 'Sentence' },
                            { ...field, path: 'anki.custom_tags', value: [] },
                            { ...field, path: 'anki.tag_tts_cards', value: false },
                            { ...field, path: 'anki.field_grouping_tags', value: ['tts', 'Study::More'] },
                            { ...field, path: 'overlay.enabled' },
                            { ...field, path: 'obs.open_obs' },
                            { ...field, path: 'text_processing.remove_numbers' },
                        ],
        };
    });
    Object.defineProperty(window, 'ipcRenderer', {
        configurable: true,
        value: {
            invoke,
            on: (channel: string, fn: () => void) => {
                listeners.set(channel, fn);
                return () => listeners.delete(channel);
            },
        },
    });
    node = document.createElement('div');
    document.body.appendChild(node);
    root = createRoot(node);
});
afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
    node.remove();
});
const render = (destination?: Destination, active = true) =>
    act(async () => {
        root.render(
            <I18nProvider>
                <MiningSettings active={active} destination={destination} />
            </I18nProvider>,
        );
    });
const renderSources = (active = true) => act(async () => {
    root.render(<I18nProvider><MiningSettings active={active} externalSourcesOnly /></I18nProvider>);
});
it('copies the key of a search result and opens its full section without writing any settings', async () => {
    vi.stubGlobal('clipboard', { writeText: vi.fn() });
    await render({ root: 'audio', subtab: '', query: 'Offset AUDIO' });
    const label = node.querySelector('label[for="mining-field-audio.beginning_offset"]')!;
    await openMenu(label);
    await choose('Copy setting key');
    expect(window.clipboard.writeText).toHaveBeenCalledWith('audio.beginning_offset');
    await openMenu(label);
    await choose('Open section');
    expect(node.querySelector<HTMLInputElement>('#mining-search')?.value).toBe('');
    expect(document.getElementById('mining-field-audio.enabled')).not.toBeNull();
    expect(applyCalls()).toHaveLength(0);
});

it('opens field matches from the directory with terms in any order and preserves normal navigation', async () => {
    await render({ root: 'audio', subtab: '', query: 'Offset AUDIO' });
    const search = node.querySelector<HTMLInputElement>('#mining-search')!;
    expect(search.value).toBe('Offset AUDIO');
    expect(document.activeElement).toBe(search);
    expect(document.getElementById('mining-field-audio.beginning_offset')).toBeTruthy();
    expect(document.getElementById('mining-field-audio.enabled')).toBeNull();
    await render({ root: 'audio', subtab: '' });
    expect(search.value).toBe('');
    expect(document.getElementById('mining-field-audio.enabled')).toBeTruthy();
});

const click = (name: string) =>
    act(async () => {
        const button = [...node.querySelectorAll('button')].find(
            (b) => b.textContent === name || b.getAttribute('aria-label')?.startsWith(name + ' · '),
        );
        expect(button).toBeDefined();
        button!.click();
    });
const advance = (ms = 500) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const toggleAudio = () =>
    act(async () => document.getElementById('mining-field-audio.enabled')!.click());
const applyCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'settings.mining.apply');

it('opens Anki setup next to the fields and identifies its active profile when editing another', async () => {
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel, input) => {
        if (channel === 'settings.mining.recommendedAnki') return null;
        if (channel === 'settings.mining.activate') { active = input.name; return null; }
        return original(channel, input);
    });
    await render();
    const setup = () => node.querySelector<HTMLButtonElement>('.mining-key-dashboard .mining-anki-setup')!;
    expect(setup().textContent).toBe('Set up Anki');
    await act(async () => setup().click());
    expect(invoke).toHaveBeenCalledWith('settings.mining.recommendedAnki');
    const select = node.querySelector<HTMLSelectElement>('#mining-target')!;
    await act(async () => {
        select.value = '"VN"';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const notice = node.querySelector('.mining-activation-notice')!;
    expect(notice.textContent).toContain('Editing “VN”');
    expect(notice.textContent).toContain('GSM is using “Game”');
    expect(setup().textContent).toBe('Set up Anki for “Game”');
    expect(invoke).not.toHaveBeenCalledWith('settings.mining.activate', expect.anything());
    expect(notice.querySelector('button')!.textContent).toBe('Use profile “VN”');
    await act(async () => notice.querySelector('button')!.click());
    expect(invoke).toHaveBeenCalledWith('settings.mining.activate', { name: 'VN' });
    expect(node.querySelector('.mining-activation-notice')).toBeNull();
    expect(setup().textContent).toBe('Set up Anki');
});

it('groups named profile actions in Profiles and games and protects the delete confirmation', async () => {
    await render();
    expect(node.querySelector('.mining-profile-actions')).toBeNull();
    expect(node.querySelector('header')?.textContent).not.toContain('New game profile');
    await click('Profiles and games');
    const action = (label: string) => [...node.querySelectorAll<HTMLButtonElement>('.mining-profile-actions button')]
        .find(button => button.textContent === label)!;
    await click('New profile');
    expect(node.querySelector('.mining-manage select')).toBeTruthy();
    await click('Cancel');
    await click('New game profile');
    expect(node.querySelector('.mining-manage input[list="mining-scenes"]')).toBeTruthy();
    await click('Cancel');
    await click('Rename profile');
    const name = node.querySelector<HTMLInputElement>('.mining-manage input')!;
    expect(name.value).toBe('Game');
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'My game');
        name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Rename profile');
    expect(applyCalls().at(-1)?.[1]).toEqual({ op: 'rename', view: 'mining', target: 'Game', name: 'My game' });
    await click('Profiles and games');
    await click('Delete profile');
    expect(node.textContent).toContain('Remove settings for Game?');
    expect(document.activeElement?.textContent).toBe('Cancel');
    await click('Cancel');
    expect(document.activeElement).toBe(action('Delete profile'));
    expect(applyCalls()).toHaveLength(1);
    await act(async () => {
        const picker = node.querySelector<HTMLSelectElement>('#mining-target')!;
        picker.value = '"VN"';
        picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(action('Delete profile').disabled).toBe(true);
    expect(node.textContent).toContain('This profile is the base for Game');
    expect(action('Rename profile').disabled).toBe(false);
});

it('pins an unchanged value and returns it to inheritance without changing the active game', async () => {
    await render();
    await click('Audio');
    expect(node.textContent).toContain('From VN');
    await click('Keep this value');
    await advance();
    expect(invoke).toHaveBeenCalledWith(
        'settings.mining.apply',
        expect.objectContaining({
            target: 'Game',
            changes: [
                expect.objectContaining({
                    path: 'audio.enabled',
                    pinned: false,
                    before: true,
                    value: true,
                }),
            ],
        }),
    );
    await click('Use profile value');
    await advance();
    expect(node.textContent).toContain('From VN');
    expect(applyCalls()).toHaveLength(2);
});
it('keeps an edit addressed to its original game across a live profile switch', async () => {
    await render();
    await click('Audio');
    await toggleAudio();
    active = 'VN';
    await act(async () => listeners.get('settings.mining.changed')!());
    expect(node.querySelector('#mining-target')?.getAttribute('aria-description')).toBe('Active in GSM · VN');
    expect(node.querySelector('.mining-activation-notice')?.textContent).toContain('Editing “Game”. GSM is using “VN”.');
    expect(node.querySelector<HTMLSelectElement>('#mining-target')?.disabled).toBe(true);
    await advance();
    expect(invoke).toHaveBeenCalledWith(
        'settings.mining.apply',
        expect.objectContaining({
            target: 'Game',
            changes: [expect.objectContaining({ value: false, before: true })],
        }),
    );
});
it('edits global credentials in a masked input', async () => {
    await render();
    await act(async () => {
        const combo = node.querySelector<HTMLSelectElement>('#mining-target')!;
        combo.value = 'null';
        combo.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(node.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('private');
    expect(node.textContent).not.toContain('private');
});

it('navigates categories by arrow keys without changing the target profile', async () => {
    await render();
    const first = node.querySelector<HTMLButtonElement>('#mining-nav-key_settings')!;
    const picker = node.querySelector<HTMLSelectElement>('#mining-target')!;
    const original = picker.value;
    await act(async () => {
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement?.id).toBe('mining-nav-general');
    expect(document.activeElement?.getAttribute('aria-selected')).toBe('true');
    expect(picker.value).toBe(original);
    await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(first);
    expect(applyCalls()).toHaveLength(0);
});

it('exposes categories directly in the settings window', async () => {
    await render();
    expect(node.querySelector('nav')?.textContent).toContain('Audio');
    expect(node.querySelector('h1')?.textContent).toBe('Card mining');
    expect(node.querySelector('h2')?.textContent).toBe('Basics');
    expect(node.querySelector('nav')?.textContent).not.toMatch(/Overlay|Text processing|OBS/);
    expect(document.getElementById('mining-field-general.single_port')).toBeNull();
    expect(document.getElementById('mining-field-anki.sentence.name')).toBeTruthy();
    await render({ root: 'anki', subtab: 'tags' });
    expect(node.querySelector('.mining-subtabs [role=tab][aria-selected=true]')?.textContent).toBe('Tags');
    expect(document.getElementById('mining-field-anki.custom_tags')).toBeTruthy();
    expect(document.getElementById('mining-field-anki.tag_tts_cards')).toBeTruthy();
    expect((document.getElementById('mining-search') as HTMLInputElement).value).toBe('');
    await render({ root: 'anki', subtab: 'field_grouping' });
    const tags = document.getElementById('mining-field-anki.field_grouping_tags') as HTMLTextAreaElement;
    expect(tags.value).toBe('tts\nStudy::More');
});

it('follows a queued shortcut after autosaving and keeps the selected profile', async () => {
    await render();
    await click('Audio');
    await click('Keep this value');
    await render({ root: 'key_settings', subtab: '' });
    expect(node.querySelector<HTMLSelectElement>('#mining-target')?.value).toBe('"Game"');
    await advance();
    expect(node.querySelector<HTMLSelectElement>('#mining-target')?.value).toBe('"Game"');
    expect(node.querySelector('h2')?.textContent).toBe('Basics');
});
it('flushes edits when leaving Mining and releases desktop keyboard shortcuts', async () => {
    await render();
    await click('Audio');
    await toggleAudio();
    await render(undefined, false);
    await advance(0);
    expect(applyCalls()).toHaveLength(1);
    expect(audioEnabled).toBe(false);
    const find = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true });
    window.dispatchEvent(find);
    expect(find.defaultPrevented).toBe(false);
});

it('preserves and rebases changes made while an autosave is in flight', async () => {
    await render();
    await click('Audio');
    let finishSave!: () => void;
    beforeApply = () => new Promise<void>((resolve) => { finishSave = resolve; });
    await toggleAudio();
    await advance();
    expect(applyCalls()).toHaveLength(1);
    await toggleAudio();
    beforeApply = () => {};
    await act(async () => finishSave());
    await advance();
    expect(applyCalls()[1]?.[1]).toMatchObject({
        target: 'Game',
        changes: [{ path: 'audio.enabled', before: false, value: true, pinned: true }],
    });
    expect(audioEnabled).toBe(true);
});

it('retains rejected edits for retry', async () => {
    await render();
    await click('Audio');
    beforeApply = () => { throw new Error('Disk busy'); };
    await toggleAudio();
    await advance();
    expect(node.querySelector('[role=alert]')?.textContent).toContain('Disk busy');
    expect((document.getElementById('mining-field-audio.enabled') as HTMLInputElement).checked)
        .toBe(false);
    await advance();
    expect(applyCalls()).toHaveLength(1);
    beforeApply = () => {};
    await click('Retry');
    expect(applyCalls()).toHaveLength(2);
    expect(audioEnabled).toBe(false);
    expect(node.querySelector('[role=alert]')).toBeNull();
});

it('keeps the minus sign through autosave and steps an offset from its typed precision', async () => {
    await render();
    const offset = document.getElementById('mining-field-audio.beginning_offset') as HTMLInputElement;
    const type = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(offset, value);
        offset.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await type('-0');
    await advance();
    expect(offset.value).toBe('-0');
    await type('-0.25');
    await advance();
    expect(audioOffset).toBe(-0.25);
    expect(offset.step).toBe('0.1');
    await act(async () => {
        offset.stepUp();
        offset.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await advance();
    expect(audioOffset).toBe(-0.15);
});

it('keeps the source list and port global while input toggles can override the game profile', async () => {
    await renderSources();
    expect(node.querySelector<HTMLSelectElement>('#external-sources-target')?.value).toBe('"Game"');
    const row = document.getElementById('mining-field-general.single_port')!.closest('.mining-row')!;
    expect(row.textContent).toContain('Global');
    expect(row.querySelector('.mining-link')).toBeNull();
    expect(row.querySelector('[data-tip]')?.getAttribute('data-tip')).toContain('Restart GSM');
    expect(row.textContent).not.toContain('Restart GSM');
    const source = node.querySelector<HTMLInputElement>('.mining-source-row input')!;
    expect(source.closest('section')?.textContent).toContain('Global');
    await act(async () => source.click());
    await click('Keep this value');
    await renderSources(false);
    await advance(0);
    expect(applyCalls()[0][1]).toMatchObject({
        op: 'edit', view: 'mining', target: 'Game',
        changes: [
            { path: 'general.websocket_sources', value: [{ name: 'Agent', uri: 'localhost:9001', enabled: false }] },
            { path: 'general.use_websocket', value: true, inherit: false },
        ],
    });
});

it('autosaves valid input edits while an invalid GSM output port is still being corrected', async () => {
    await renderSources();
    const port = document.getElementById('mining-field-general.single_port') as HTMLInputElement;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(port, '');
        port.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(port.getAttribute('aria-invalid')).toBe('true');
    expect(node.querySelector<HTMLButtonElement>('.mining-port-actions button')?.disabled).toBe(true);
    await act(async () => document.getElementById('mining-field-general.use_clipboard')!.click());
    await advance();
    expect(applyCalls()).toHaveLength(1);
    expect(applyCalls()[0][1].changes.map((edit: { path: string }) => edit.path)).toEqual([
        'general.use_clipboard',
    ]);
    await renderSources(false);
    await renderSources();
    await click('Discard');
    const restored = document.getElementById('mining-field-general.single_port') as HTMLInputElement;
    expect(restored.getAttribute('aria-invalid')).not.toBe('true');
    expect(restored.value).toBe('7275');
});

it('edits OBS connections and recording in the hub without registering a second settings window', async () => {
    await act(async () =>
        root.render(
            <I18nProvider>
                <MiningSettings obsOnly />
            </I18nProvider>,
        ),
    );
    expect(invoke).toHaveBeenCalledWith('settings.mining.read', { view: 'obs', target: null });
    expect(node.querySelector('.mining-scope-picker')).toBeNull();
    expect(invoke.mock.calls.some(([channel]) => channel === 'settings.mining.ready')).toBe(false);
    expect(node.querySelector<HTMLInputElement>('input[type=password]')?.value).toBe('local');
    await click('Recording');
    const fps = document.getElementById('mining-field-obs.recording_fps') as HTMLInputElement;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(fps, '24');
        fps.dispatchEvent(new Event('input', { bubbles: true }));
    });
    active = 'VN';
    await act(async () => listeners.get('settings.mining.changed')!());
    await advance();
    expect(applyCalls()[0][1]).toMatchObject({
        op: 'edit', view: 'obs', target: null,
        changes: [{ path: 'obs.recording_fps', before: 30, value: 24, pinned: false }],
    });
    expect(node.querySelector('nav')).toBeNull();
});

it('offers AnkiConnect note types and the fields for the selected model on Basics', async () => {
    await render();
    expect(document.getElementById('mining-field-anki.note_type')?.querySelector<HTMLOptionElement>('option[value="Mining"]')?.value).toBe('Mining');
    await advance(300);
    expect(invoke).toHaveBeenCalledWith('settings.mining.ankiChoices', {model:'Mining'});
    expect(document.getElementById('mining-field-anki.sentence.name')?.querySelector<HTMLOptionElement>('option[value="Expression"]')?.value).toBe('Expression');
});

it('switches Capture/OBS settings between global and per-profile and toggles auto FPS mode', async () => {
    active = 'Default';
    let scope: 'global' | 'profile' = 'global';
    const fpsModeByProfile: Record<string, string> = { Default: 'auto', VN: 'custom' };
    const fpsByProfile: Record<string, number> = { Default: 15, VN: 8 };
    const makeObsSnapshot = (requestedTarget: string | null | undefined) => {
        const currentTarget = scope === 'profile' ? (requestedTarget || active) : null;
        const p = currentTarget ?? active;
        return {
            active,
            target: currentTarget,
            captureSettingsScope: scope,
            autoCaptureFps: p === 'VN' ? 20 : 5,
            autoCaptureReason: p === 'VN' ? 'animated' : 'static',
            animatedLockFps: p === 'VN' ? 20 : null,
            profiles: [
                { name: 'Default', parent: null, scenes: [] },
                { name: 'VN', parent: null, scenes: ['Game'] },
            ],
            fields: [
                { path: 'obs.host', value: '127.0.0.1', global: true, options: [], range: null, pinned: false },
                { path: 'obs.fps_mode', value: fpsModeByProfile[p], global: scope !== 'profile', options: ['auto', 'custom'], range: null, pinned: false },
                { path: 'obs.recording_fps', value: fpsByProfile[p], global: scope !== 'profile', options: [], range: [1, 120], pinned: false },
            ],
            migrationBackup: null,
            migrationProfile: null,
        };
    };
    invoke.mockImplementation(async (channel: string, payload?: any) => {
        if (channel === 'settings.mining.read') return makeObsSnapshot(payload?.target);
        if (channel === 'settings.mining.apply') {
            if (payload?.op === 'setCaptureScope') {
                scope = payload.scope;
                return makeObsSnapshot(payload.target);
            }
            const p = payload?.target ?? active;
            for (const c of payload?.changes ?? []) {
                if (c.path === 'obs.fps_mode') fpsModeByProfile[p] = c.value;
                if (c.path === 'obs.recording_fps') fpsByProfile[p] = c.value;
            }
            return makeObsSnapshot(payload?.target);
        }
        return [];
    });

    await act(async () =>
        root.render(
            <I18nProvider>
                <MiningSettings obsOnly />
            </I18nProvider>,
        ),
    );
    await click('Recording');
    const fpsInput = () => document.getElementById('mining-field-obs.recording_fps') as HTMLInputElement;
    expect(fpsInput().disabled).toBe(true);
    expect(node.textContent).toContain('recording at 5 FPS for static screenshots');

    const scopeSelect = document.getElementById('mining-capture-scope') as HTMLSelectElement;
    await act(async () => {
        scopeSelect.value = 'profile';
        scopeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(invoke).toHaveBeenCalledWith('settings.mining.apply', {
        op: 'setCaptureScope',
        scope: 'profile',
        target: null,
        view: 'obs',
    });

    const profileSelect = document.getElementById('mining-capture-target') as HTMLSelectElement;
    expect(profileSelect.value).toBe('Default');
    await act(async () => {
        profileSelect.value = 'VN';
        profileSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(fpsInput().disabled).toBe(false);
    expect(fpsInput().value).toBe('8');
});
