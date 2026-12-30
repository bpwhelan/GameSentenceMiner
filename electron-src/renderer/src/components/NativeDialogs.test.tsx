// @vitest-environment jsdom
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { OcrAreaSelector } from './OcrAreaSelector';
import { RecommendedAnkiSetup } from './RecommendedAnkiSetup';

const invoke = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React });
    vi.stubGlobal('ResizeObserver', class {
        constructor(private update: ResizeObserverCallback) {}
        observe() { this.update([{ contentRect: { width: 1000, height: 500 } } as ResizeObserverEntry], this as unknown as ResizeObserver); }
        disconnect() {}
    });
    Object.defineProperty(window, 'ipcRenderer', { configurable: true, value: { invoke, on: () => () => {} } });
    invoke.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

async function render(component: ReactNode) {
    await act(async () => root.render(<I18nProvider>{component}</I18nProvider>));
}

async function click(text: string) {
    const button = [...container.querySelectorAll('button')].find((item) => item.textContent === text);
    expect(button, text).toBeDefined();
    await act(async () => button?.click());
}

function areaFixture(single: boolean) {
    invoke.mockImplementation(async (channel) => {
        if (channel === 'ocrArea.options') return { obs: true, single, monitorOnly: false, live: !single, help: false };
        if (channel === 'ocrArea.capture') return {
            image: '/frame.jpg', width: 1000, height: 500,
            rects: [{ xywh: [0.1, 0.2, 0.3, 0.4], excluded: true }],
        };
        if (channel === 'ocrArea.refresh') return '/updated.jpg';
        return null;
    });
}

async function dragArea() {
    const stage = container.querySelector('.ocr-selector-stage')!;
    Object.defineProperty(stage, 'setPointerCapture', { value: () => {} });
    vi.spyOn(container.querySelector('.ocr-selector-image')!, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(50, 34, 1000, 500));
    const pointer = (type: string, x: number, y: number) => {
        const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, ctrlKey: true });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        stage.dispatchEvent(event);
    };
    await act(async () => {
        pointer('pointerdown', 750, 384);
        pointer('pointermove', 550, 184);
        pointer('pointerup', 550, 184);
    });
}

const secondary = expect.objectContaining({ xywh: [0.5, 0.3, expect.closeTo(0.2), expect.closeTo(0.4)], secondary: true });

it('debounces live OCR changes and preserves undo and redo through Save & Quit', async () => {
    vi.useFakeTimers();
    areaFixture(false);
    await render(<OcrAreaSelector />);
    await dragArea();
    expect(invoke).not.toHaveBeenCalledWith('ocrArea.save', expect.anything());
    await act(async () => vi.advanceTimersByTime(300));
    expect(invoke).toHaveBeenCalledWith('ocrArea.save', { priorityEnabled: false, rects: [expect.objectContaining({ excluded: true }), secondary] });
    await click('↶ Undo');
    await act(async () => vi.advanceTimersByTime(300));
    expect(invoke).toHaveBeenLastCalledWith('ocrArea.save', { priorityEnabled: false, rects: [expect.objectContaining({ excluded: true })] });
    await click('↷ Redo');
    await click('💾 Save & Quit');
    expect(invoke).toHaveBeenLastCalledWith('ocrArea.finish', { priorityEnabled: false, rects: [expect.objectContaining({ excluded: true }), secondary] });
});

it('saves an explicit priority switch and edited level in the standalone selector', async () => {
    vi.useFakeTimers();
    areaFixture(false);
    await render(<OcrAreaSelector />);
    await click('▣ All');
    const toggle = container.querySelector<HTMLInputElement>('.ocr-selector-priority-toggle input')!;
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(container.querySelectorAll('.ocr-selector-priority-control')).toHaveLength(1);
    await click('+');
    await act(async () => vi.advanceTimersByTime(300));
    const rects = [expect.objectContaining({ excluded: true }), expect.objectContaining({ priority: 1 })];
    expect(invoke).toHaveBeenLastCalledWith('ocrArea.save', { priorityEnabled: true, rects });
    await act(async () => toggle.click());
    await click('💾 Save & Quit');
    expect(invoke).toHaveBeenLastCalledWith('ocrArea.finish', { priorityEnabled: false, rects });
});

it('refreshes the OBS image without changing any OCR areas', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Image', class {
        src = '';
        async decode() {}
    });
    areaFixture(false);
    await render(<OcrAreaSelector />);
    await click('🔄 Auto-Refresh');
    await act(async () => vi.advanceTimersByTime(1000));
    expect(container.querySelector('.ocr-selector-image img')?.getAttribute('src')).toBe('/updated.jpg');
    expect(container.querySelectorAll('.ocr-selector-box')).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalledWith('ocrArea.save', expect.anything());
});

it('submits only the new box in Add OCR Area mode', async () => {
    areaFixture(true);
    await render(<OcrAreaSelector />);
    expect(container.querySelector('.ocr-selector-priority-toggle')).toBeNull();
    await dragArea();
    expect(invoke).toHaveBeenLastCalledWith('ocrArea.finish', { rects: [secondary] });
});

it('waits for the Anki import and copies the verified installed fields', async () => {
    let installations = 0;
    invoke.mockImplementation(async (channel) => {
        if (channel === 'recommendedAnki.read') return { activeProfile: 'Default', reader: 'yomitan', presets: [{ id: 'lapis', name: 'Lapis', gsmFields: [['word', 'Expression']], yomitanFields: [['Expression', '{expression}']] }] };
        if (channel === 'recommendedAnki.install') return ++installations === 1
            ? { importPending: true }
            : { model: 'Lapis', yomitanFields: [['Expression', '{expression}'], ['Custom', '']], yomitanError: 'Overlay unavailable' };
        return null;
    });
    await render(<RecommendedAnkiSetup />);
    await click('Install and set up');
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Anki's import screen");
    await click('Finish setup');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('GSM settings saved.');
    await click('Copy Yomitan field table');
    expect(invoke).toHaveBeenLastCalledWith('recommendedAnki.copy', 'Expression\t{expression}\nCustom\t');
});

const setupOptions = (reader = 'yomitan') => ({
    reader, activeProfile: 'Default', presets: [{ id: 'lapis', name: 'Lapis', gsmFields: [['word', 'Expression']], yomitanFields: [['Expression', '{expression}']] }]
});

it('selects the requested preset without starting an install', async () => {
    invoke.mockImplementation(async channel => {
        if (channel !== 'recommendedAnki.read') return null;
        const options = setupOptions();
        return { ...options, initialPreset: 'kiku', presets: [...options.presets, { ...options.presets[0], id: 'kiku', name: 'Kiku' }] };
    });
    await render(<RecommendedAnkiSetup />);
    expect(container.querySelector<HTMLSelectElement>('#anki-preset')?.value).toBe('kiku');
    expect(invoke).not.toHaveBeenCalledWith('recommendedAnki.install', expect.anything());
});

it('keeps setup deliberate and makes the selected existing deck clear after success', async () => {
    invoke.mockImplementation(async channel => {
        if (channel === 'recommendedAnki.read') return setupOptions('owotan');
        if (channel === 'recommendedAnki.check') return ['Japanese', 'New Cards'];
        if (channel === 'recommendedAnki.install') return { model: 'Lapis', profile: 'Mining', yomitanFields: [['Word', '{expression}']] };
        return null;
    });
    await render(<RecommendedAnkiSetup />);
    expect(invoke).not.toHaveBeenCalledWith('recommendedAnki.install', expect.anything());
    expect(container.textContent).toContain('Also configure OwOtan in GSM');
    expect(container.querySelector('details')!.open).toBe(false);
    expect(container.querySelector('footer')!.textContent).toContain('overwrite mode');
    await click('Load decks');
    expect(container.querySelector<HTMLInputElement>('#anki-deck')!.value).toBe('GSM');
    const select = container.querySelector<HTMLSelectElement>('#anki-decks')!;
    await act(async () => {
        select.value = 'Japanese';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelector('#anki-deck')).toBeNull();
    await click('Install and set up');
    expect(invoke).toHaveBeenCalledWith('recommendedAnki.install', {
        preset: 'lapis', profile: 'Default', deck: 'Japanese', reader: 'owotan', yomitan: true
    });
    expect(container.textContent).toContain('OwOtan will use the “Mining” profile');
    expect(container.textContent).toContain('Choose + in the dictionary entry');
    expect(container.textContent).toContain('new card in “Japanese”');
    expect(container.querySelector('dd:last-child')?.textContent).toBe('Japanese');
    expect(container.textContent).not.toContain('Apply settings again');
    expect(document.activeElement?.textContent).toBe('Done');
    await click('Copy Yomitan field table');
    expect(container.querySelector('footer')?.textContent).toContain('GSM settings saved');
    await click('Done');
    expect(invoke).toHaveBeenLastCalledWith('recommendedAnki.close');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'recommendedAnki.install')).toHaveLength(1);
});

it('keeps a custom deck when refreshed, blocks blank names and skips unsupported reader configuration', async () => {
    let checks = 0;
    invoke.mockImplementation(async channel => {
        if (channel === 'recommendedAnki.read') return setupOptions('hachidori');
        if (channel === 'recommendedAnki.check') {
            if (!checks++) throw new Error('Anki offline');
            return ['Default'];
        }
        if (channel === 'recommendedAnki.install') return { model: 'Lapis' };
        return null;
    });
    await render(<RecommendedAnkiSetup />);
    expect(container.querySelector('input[type=checkbox]')).toBeNull();
    expect(container.textContent).toContain('Hachidori settings stay unchanged');
    const typeDeck = async (value: string) => {
        const input = container.querySelector<HTMLInputElement>('#anki-deck')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    };
    await typeDeck('   ');
    expect(container.querySelector<HTMLButtonElement>('.anki-primary')?.disabled).toBe(true);
    await typeDeck(' Games::RPG  ');
    await click('Load decks');
    expect(container.textContent).toContain('Anki offline');
    await click('Load decks');
    expect(container.querySelector<HTMLInputElement>('#anki-deck')?.value).toBe('Games::RPG');
    await click('Install and set up');
    expect(invoke).toHaveBeenCalledWith('recommendedAnki.install', {
        preset: 'lapis', profile: 'Default', deck: 'Games::RPG', reader: 'hachidori', yomitan: false
    });
    expect(container.textContent).toContain('select “Games::RPG” and the Lapis note type');
    expect(container.textContent).not.toContain('Choose + in the dictionary entry');
    await click('Change setup');
    expect(container.querySelector<HTMLInputElement>('#anki-deck')?.value).toBe('Games::RPG');
    expect(container.querySelector('footer')!.textContent).toContain('overwrite mode');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'recommendedAnki.install')).toHaveLength(1);
});

it('recovers a failed options read and requires review when readers change during import', async () => {
    let attempts = 0;
    invoke.mockImplementation(async channel => {
        if (channel === 'recommendedAnki.read') {
            if (!attempts++) throw new Error('not ready');
            return setupOptions();
        }
        if (channel === 'recommendedAnki.install') return { readerChanged: 'hachidori' };
        return null;
    });
    await render(<RecommendedAnkiSetup />);
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Couldn’t load');
    expect(container.querySelector('#anki-preset')).toBeNull();
    await click('Try again');
    await click('Install and set up');
    expect(container.querySelector('input[type=checkbox]')).toBeNull();
    expect(container.textContent).toContain('Your reader changed to Hachidori');
    expect(container.textContent).not.toContain('Anki and GSM are ready');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'recommendedAnki.install')).toHaveLength(1);
});

it('requires a second review when the active profile changes before an Anki install', async () => {
    invoke.mockImplementation(async channel => {
        if (channel === 'recommendedAnki.read') return setupOptions();
        if (channel === 'recommendedAnki.install') return { profileChanged: 'Current game' };
        return null;
    });
    await render(<RecommendedAnkiSetup />);
    const warning = () => container.querySelector('.recommended-anki-warning')!.textContent;
    expect(warning()).toContain('Default');
    await click('Install and set up');
    expect(warning()).toContain('Current game');
    expect(container.querySelector('[role=status]')?.textContent).toContain('Current game');
    expect(invoke.mock.calls.filter(([channel]) => channel === 'recommendedAnki.install')).toHaveLength(1);
    await click('Install and set up');
    expect(invoke).toHaveBeenLastCalledWith('recommendedAnki.install', expect.objectContaining({ profile: 'Current game' }));
});
