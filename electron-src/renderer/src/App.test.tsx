// @vitest-environment jsdom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { choose, openMenu } from '../test/contextMenu';

import {
    INSTALL_STAGE_DEFINITIONS,
    type InstallSessionSnapshot,
    type InstallStageState,
} from '../../shared/install_session.js';
import type { DesktopUpdateChangelogSnapshot } from '../../shared/changelog.js';

const invokeMock = vi.fn();
const sendMock = vi.fn();
const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
const terminalWriteMock = vi.hoisted(() => vi.fn());
const terminalCreateMock = vi.hoisted(() => vi.fn());
let terminalSelection = '';

vi.mock('@xterm/addon-fit', () => ({
    FitAddon: class {
        fit() {}
    },
}));

vi.mock('@xterm/xterm', () => ({
    Terminal: class {
        constructor(options: unknown) { terminalCreateMock(options); }
        loadAddon() {}
        open() {}
        write(data: string) { terminalWriteMock(data); }
        reset() { terminalWriteMock.mockClear(); }
        dispose() {}
        hasSelection() { return !!terminalSelection; }
        getSelection() { return terminalSelection; }
        clearSelection() { terminalSelection = ''; }
        selectAll() { terminalSelection = 'Displayed output'; }
        select() {}
        attachCustomKeyEventHandler() {
            return true;
        }
    },
}));

vi.mock('./components/tabs/GameAutomationTab', () => ({
    GameAutomationTab: ({ active }: { active: boolean }) => (active ? <div>Game Automation Tab</div> : null),
}));

vi.mock('./components/tabs/SettingsTab', () => ({
    SettingsTab: ({ active, requestedView }: { active: boolean; requestedView?: { view: string; destination?: { root: string } } }) =>
        active ? <div data-request={requestedView?.view} data-section={requestedView?.destination?.root}>Settings Tab</div> : null,
}));

vi.mock('./components/tabs/OCRTab', () => ({
    OCRTab: ({ active }: { active: boolean }) => (active ? <div>OCR Tab</div> : null),
}));

vi.mock('./components/tabs/HomeTab', () => ({
    HomeTab: ({ active }: { active: boolean }) => (active ? <div>Home Tab</div> : null),
}));

vi.mock('./components/tabs/SpeechRecognitionTab', () => ({
    SpeechRecognitionTab: ({ active }: { active: boolean }) =>
        active ? <div>Speech Recognition Tab</div> : null,
}));


function createSnapshot(
    status: 'running' | 'failed' = 'running',
    origin: InstallSessionSnapshot['origin'] = 'startup'
): InstallSessionSnapshot {
    const stages: InstallStageState[] = INSTALL_STAGE_DEFINITIONS.map((definition) => ({
        id: definition.id,
        label: definition.label,
        weight: definition.weight,
        status: 'pending',
        progressKind: 'indeterminate',
        progress: null,
        message: '',
        downloadedBytes: null,
        totalBytes: null,
        startedAt: null,
        finishedAt: null,
        error: null,
    }));

    const ffmpegStage = stages.find((stage) => stage.id === 'ffmpeg');
    const finalizeStage = stages.find((stage) => stage.id === 'finalize');
    if (!ffmpegStage || !finalizeStage) {
        throw new Error('Missing expected install stages for test.');
    }

    ffmpegStage.status = status === 'failed' ? 'failed' : 'running';
    ffmpegStage.progressKind = 'bytes';
    ffmpegStage.progress = 0.5;
    ffmpegStage.message = status === 'failed' ? 'FFmpeg download failed.' : 'Downloading FFmpeg...';
    ffmpegStage.downloadedBytes = 2048;
    ffmpegStage.totalBytes = 4096;
    ffmpegStage.error = status === 'failed' ? 'Connection reset' : null;
    ffmpegStage.startedAt = 1;
    ffmpegStage.finishedAt = status === 'failed' ? 2 : null;

    finalizeStage.status = status === 'failed' ? 'pending' : 'running';
    finalizeStage.progressKind = 'estimated';
    finalizeStage.progress = status === 'failed' ? null : 0.2;
    finalizeStage.message = status === 'failed' ? '' : 'Final checks...';
    finalizeStage.startedAt = status === 'failed' ? null : 1;

    return {
        id: 'session-1',
        origin,
        status,
        startedAt: 1,
        finishedAt: status === 'failed' ? 2 : null,
        currentStageId: 'ffmpeg',
        overallProgress: 0.57,
        currentMessage: ffmpegStage.message,
        error: status === 'failed' ? 'Connection reset' : null,
        stages,
        logs: [
            {
                id: 'log-1',
                message: 'Downloading FFmpeg bundle...',
                createdAt: 1,
                stream: 'stdout',
            },
        ],
    };
}

function createChangelogSnapshot(
    status: DesktopUpdateChangelogSnapshot['status'] = 'ready'
): DesktopUpdateChangelogSnapshot {
    return {
        fromVersion: '1.0.0',
        toVersion: '1.0.1',
        status,
        source: 'bundled',
        title: "What's Changed in 1.0.1",
        markdown: [
            '# Heading from markdown',
            '',
            'A **bold** change with [a link](https://example.com).',
            '',
            '[Speech recognition demo](https://youtu.be/oqyFCUAVFag)',
            '',
            '[Enable disappearance invalidation](https://gsm-setting.invalid/overlay-presence-invalidation/enable)',
            '',
            '[Keep disappearance invalidation disabled](https://gsm-setting.invalid/overlay-presence-invalidation/disable)',
            '',
            '[Enable after-session review](https://gsm-setting.invalid/review-after-session/enable)',
            '',
            '![Screenshot](1.0.1/shot.png)',
            '',
            '![Demo](1.0.1/demo.mp4)',
            '',
            '| Feature | Supported |',
            '| --- | --- |',
            '| Tables | Yes |',
            '',
            '<script>alert("x")</script>',
        ].join('\n'),
        assetBaseUrl: 'gsm-changelog://images/',
        error: null,
    };
}

describe('App install-session integration', () => {
    const openLogs = async () => {
        await act(async () => container.querySelector<HTMLButtonElement>('[data-page="console"]')!.click());
    };
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        listeners.clear();
        invokeMock.mockReset();
        sendMock.mockReset();
        terminalWriteMock.mockReset();
        terminalCreateMock.mockReset();
        terminalSelection = '';

        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return createSnapshot('failed');
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return {};
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'changelog.markDesktopUpdateSeen' ||
                channel === 'open-external'
            ) {
                return null;
            }
            return {};
        });

        Object.defineProperty(window, 'ipcRenderer', {
            configurable: true,
            value: {
                invoke: invokeMock,
                send: sendMock,
                on: (channel: string, callback: (...args: unknown[]) => void) => {
                    const callbacks = listeners.get(channel) ?? [];
                    callbacks.push(callback);
                    listeners.set(channel, callbacks);
                    return () => {
                        listeners.set(
                            channel,
                            (listeners.get(channel) ?? []).filter((entry) => entry !== callback)
                        );
                    };
                },
            },
        });

        Object.defineProperty(window, 'clipboard', {
            configurable: true,
            value: {
                writeText: vi.fn(),
                readText: vi.fn(() => ''),
            },
        });

        Object.defineProperty(window, 'gsmEnv', {
            configurable: true,
            value: {
                platform: 'win32',
            },
        });

        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        vi.unstubAllGlobals();
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    });

    it.each(['yomitan', 'hachidori'] as const)('imports a %s browser library from desktop settings', async (reader) => {
        const { DictionarySettings } = await import('./components/tabs/DictionarySettings');
        const profile = { browser: 'Edge', profile: 'Default', directory: 'test-profile', id: 'extension-id', reader, direct: true };
        let imported = false;
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'dictionary.settings') {
                return { reader, browserImport: { supported: true, selection: imported ? { [reader]: 'new-library' } : {} } };
            }
            if (channel === 'dictionary.browserSources') return [profile];
            if (channel === 'dictionary.importBrowser') imported = true;
            return null;
        });
        const click = async (text: string) => {
            const button = [...container.querySelectorAll('button')].find(item => item.textContent === text);
            expect(button).toBeDefined();
            await act(async () => { button?.click(); });
        };
        await act(async () => { root.render(<DictionarySettings active />); });
        expect(invokeMock).not.toHaveBeenCalledWith('dictionary.browserSources');
        await click('Find browser profiles');
        const source = container.querySelectorAll('select')[1];
        await act(async () => {
            source.value = '0';
            source.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await click('Import dictionaries and settings');
        expect(invokeMock).toHaveBeenCalledWith('dictionary.importBrowser', { directory: profile.directory, id: profile.id });
        expect(container.textContent).toContain(`Use original ${reader === 'yomitan' ? 'Yomitan' : 'Hachidori'} library`);
        expect(container.textContent).not.toMatch(/restart/i);
    });

    it('shows dictionary migration progress in the desktop and clears it when complete', async () => {
        const { DictionaryTransferNotice } = await import('./components/DictionaryTransferNotice');
        let transfers = [{ name: 'Yomitan', phase: 'reading', records: 52_853_499 }];
        invokeMock.mockImplementation(async () => transfers);

        await act(async () => { root.render(<DictionaryTransferNotice />); });
        expect(container.querySelector('[role="status"]')?.textContent).toContain('Preparing your Yomitan');
        expect(container.textContent).toContain('Step 1 of 3');
        expect(container.textContent).toContain('52,853,499 records read');

        await act(async () => {
            transfers = [{ name: 'Yomitan', phase: 'exporting', records: 123 }];
            listeners.get('reader.dictionaryTransfersChanged')?.forEach(listener => listener({}));
        });
        expect(container.querySelector('[role="status"]')?.textContent).toContain('123 records exported');
        expect(container.textContent).toContain('Step 2 of 3');

        for (const [phase, message] of [
            ['importing', 'Step 3 of 3'],
            ['failed', 'Check Logs for details, then restart GSM to retry.'],
            ['copying', '123 files copied'],
        ]) {
            await act(async () => {
                transfers = [{ name: 'Yomitan', phase, records: 123 }];
                listeners.get('reader.dictionaryTransfersChanged')?.forEach(listener => listener({}));
            });
            expect(container.textContent).toContain(message);
        }

        await act(async () => {
            transfers = [];
            listeners.get('reader.dictionaryTransfersChanged')?.forEach(listener => listener({}));
        });
        expect(container.querySelector('[role="status"]')).toBeNull();
    });

    it('keeps the log folder action in Logs after moving export to Help', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => {
            root.render(<App />);
        });
        const header = container.querySelector('.console-header')!;
        expect(header.textContent).not.toMatch(/export/i);
        const folderButton = header.querySelector('button.console-action-button')!;
        await act(async () => {
            folderButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(invokeMock).toHaveBeenCalledWith('logs.openFolder');
    });

    it('filters incoming logs without the clipboard or a persistent change to the detail preference', async () => {
        const { default: App } = await import('./App.js');
        const original = invokeMock.getMockImplementation()!;
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') return null;
            if (channel === 'logs.openFolder') return { success: false };
            return original(channel);
        });
        await act(async () => root.render(<App />));
        await openLogs();
        expect(container.querySelector('.console-empty')?.textContent).toContain('No recent activity');
        await act(async () => container.querySelector<HTMLButtonElement>('.console-action-button')!.click());
        expect(container.querySelector('.console-feedback')?.textContent).toContain('open the log folder');
        await openMenu(container.querySelector('.console-container')!);
        await choose('Filter messages…');
        expect(document.activeElement).toBe(container.querySelector('.console-search'));
        expect(window.clipboard.readText).not.toHaveBeenCalled();
        expect(terminalCreateMock).not.toHaveBeenCalled();
        await act(async () => container.querySelector<HTMLButtonElement>('[data-filter="issues"]')!.click());
        expect(container.querySelector('.console-empty')?.textContent).toContain('No warnings or errors');
        const emit = (message: string, level: string) => {
            for (const listener of listeners.get('terminal-output') ?? []) listener({}, { message, level, channel: 'background' });
        };
        await act(async () => {
            emit('noise', 'DEBUG');
            emit('Capture unavailable', 'WARNING');
        });
        expect(container.querySelector('.console-empty')).toBeNull();
        const field = container.querySelector<HTMLInputElement>('.console-search')!;
        await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })); });
        expect(document.activeElement).toBe(field);
        vi.useFakeTimers();
        try {
            await act(async () => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'anki');
                field.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await act(async () => vi.advanceTimersByTimeAsync(150));
            expect(container.querySelector('.console-empty')?.textContent).toContain('No messages match');
            await act(async () => {
                emit('Anki connection lost', 'ERROR');
                emit('Unrelated issue', 'WARNING');
                await vi.advanceTimersByTimeAsync(25);
            });
            const output = () => terminalWriteMock.mock.calls.map(([data]) => data).join('');
            expect(output()).toContain('Anki connection lost');
            expect(output()).not.toMatch(/Unrelated|noise|unavailable/);
            await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
            expect(field.value).toBe('');
            expect(output()).toContain('Unrelated issue');
            expect(output()).toContain('Capture unavailable');
            expect(output()).not.toContain('noise');
        } finally {
            vi.useRealTimers();
        }
    });

    it('copies an existing terminal selection immediately and otherwise offers the displayed logs', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        await act(async () => {
            for (const listener of listeners.get('terminal-output') ?? []) listener({}, { message: 'Displayed output' });
        });
        await openLogs();
        expect(terminalCreateMock).toHaveBeenCalledOnce();
        const log = container.querySelector('.console-container')!;
        terminalSelection = 'output';
        await act(async () => { log.dispatchEvent(new MouseEvent('contextmenu', { cancelable: true, bubbles: true })); });
        expect(document.querySelector('.gsm-context-menu')).toBeNull();
        expect(window.clipboard.writeText).toHaveBeenCalledWith('output');
        expect(terminalSelection).toBe('');
        await openMenu(log);
        await choose('Copy displayed logs');
        expect(window.clipboard.writeText).toHaveBeenLastCalledWith('Displayed output');
        expect(terminalSelection).toBe('');
        expect(window.clipboard.readText).not.toHaveBeenCalled();
    });

    it('defers terminal parsing until the Logs tab and window are visible', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); });
        const emitOutput = (message: string) => {
            for (const listener of listeners.get('terminal-output') ?? []) listener({}, { message });
        };
        await act(async () => { emitOutput('Dialogue while another tab is open'); });
        expect(terminalWriteMock).not.toHaveBeenCalled();
        await openLogs();
        expect(terminalWriteMock.mock.calls.map(([data]) => data).join('')).toContain('Dialogue while another tab is open');
        terminalWriteMock.mockClear();
        try {
            Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
            await act(async () => {
                document.dispatchEvent(new Event('visibilitychange'));
                emitOutput('Dialogue while minimized');
            });
            expect(terminalWriteMock).not.toHaveBeenCalled();
        } finally {
            Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
            await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
        }
        expect(terminalWriteMock.mock.calls.map(([data]) => data).join('')).toContain('Dialogue while minimized');
        terminalWriteMock.mockClear();
        vi.useFakeTimers();
        try {
            await act(async () => { emitOutput('Visible output'); emitOutput('More visible output'); });
            expect(terminalWriteMock).not.toHaveBeenCalled();
            await act(async () => { vi.advanceTimersByTime(16); });
            expect(terminalWriteMock).toHaveBeenCalledOnce();
            const output = terminalWriteMock.mock.calls[0][0];
            expect(output).toContain('Visible output');
            expect(output).toContain('More visible output');
        } finally { vi.useRealTimers(); }
    });

    it('renders only fifty recent setup log entries', async () => {
        const { InstallSessionModal } = await import('./components/InstallSessionModal.js');
        const snapshot = createSnapshot('running', 'repair');
        snapshot.logs = Array.from({ length: 100 }, (_, i) => ({ id: `log-${i}`, message: `Setup entry ${i}`, createdAt: i }));
        await act(async () => root.render(<InstallSessionModal snapshot={snapshot} onRetry={() => {}} onOpenLogs={() => {}} onQuit={() => {}} />));
        await act(async () => container.querySelector<HTMLButtonElement>('.install-session-logs-header')!.click());
        const entries = container.querySelectorAll('.install-session-log-entry');
        expect(entries).toHaveLength(50);
        expect(entries[0].textContent).toBe('Setup entry 50');
        expect(entries[49].textContent).toBe('Setup entry 99');
        expect(snapshot.logs).toHaveLength(100);
    });

    it('preserves the longer Logs history while the tab is hidden', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); });
        expect(terminalCreateMock).not.toHaveBeenCalled();
        await act(async () => {
            for (let i = 0; i < 1200; i++) {
                for (const listener of listeners.get('terminal-output') ?? []) listener({}, { message: `History ${i}` });
            }
        });
        expect(terminalWriteMock).not.toHaveBeenCalled();
        await openLogs();
        expect(terminalCreateMock).toHaveBeenCalledWith(expect.objectContaining({ scrollback: 1000 }));
        const data = terminalWriteMock.mock.calls.map(([value]) => value).join('');
        expect(data.match(/History \d+/g)).toHaveLength(1000);
        expect(data).toContain('History 200\r\n');
        expect(data).toContain('History 1199\r\n');
        expect(data).not.toContain('History 199\r\n');
    });

    it('simplifies recent and live logs and restores full diagnostics in Advanced without duplicates', async () => {
        const scan = '2026-12-07 15:38:39 | INFO       | Overlay OCR | total 18ms | OCR 11ms | capture 4ms | tries 1';
        const detail = '2026-12-07 15:38:39 | INFO       | Overlay OCR complete: mida_vocr sent 1 text boxes (total: 18ms, queue: 0ms, frame: 4ms (native), resize: 0ms, OCR: 11ms, other: 2ms, tries: 1, source: texthook). Overlay OCR areas active for Game.';
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') return null;
            if (channel === 'changelog.getPendingDesktopUpdate') return null;
            if (channel === 'settings.getSettings') return { hasCompletedSetup: true, consoleMode: 'simple' };
            if (channel === 'logs.getRecent') {
                return [
                    {
                        seq: 1,
                        message: '[rust:startup] 2026-11-19 12:30:01 | INFO       | Desktop started',
                        stream: 'stdout',
                        level: 'INFO',
                        channel: 'basic',
                        source: 'rust:startup',
                    },
                    {
                        seq: 2,
                        message: '[py:backend] 2026-11-19 12:30:02 | MAIN       | BACKGROUND | Hidden in simple mode',
                        stream: 'stdout',
                        source: 'py:backend',
                    },
                ];
            }
            return {};
        });

        const { default: App } = await import('./App.js');
        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        });

        await act(async () => {
            // Duplicate seq 1 should be ignored.
            for (const listener of listeners.get('terminal-output') ?? []) {
                listener({}, { seq: 1, message: '[rust:startup] 2026-11-19 12:30:01 | INFO       | Desktop started', source: 'rust:startup' });
                listener({}, { seq: 3, message: '[py:backend] 2026-11-19 12:30:03 | ANKI       | INFO       | Card updated', source: 'py:backend' });
                listener({}, { seq: 4, message: '[py:backend] UpdateProgress: 2/4 Syncing', source: 'py:backend' });
                listener({}, { seq: 6, message: '[rust:text-intake] 2026-11-19 12:30:05 | TEXT_RECEIVED | Line received from [agent]: こんにちは', level: 'TEXT_RECEIVED', source: 'rust:text-intake' });
                listener({}, { seq: 7, message: '[rust:overlay] ' + detail, simpleMessage: scan, source: 'rust:overlay' });
                listener({}, { seq: 8, message: 'Source without an embedded prefix', source: 'rust:audio' });
            }
            for (const listener of listeners.get('terminal-error') ?? []) {
                listener({}, { seq: 5, message: '[rust:obs] 2026-11-19 12:30:04 | ERROR      | Connection lost', source: 'rust:obs' });
            }
        });

        await openLogs();

        const output = () => terminalWriteMock.mock.calls.map(([data]) => data).join('');
        const written = output();
        expect(written.match(/Desktop started/g)).toHaveLength(1);
        expect(written).not.toMatch(/\[(rust|py):/);
        expect(written).toContain('Card updated');
        expect(written).toContain('\x1b[36m2026-11-19 12:30:05 | TEXT_RECEIVED | Line received from [agent]: こんにちは\r\n\x1b[0m');
        expect(written).toContain('Update: [############------------] 50% Syncing');
        expect(written).toContain('\x1b[91m2026-11-19 12:30:04 | ERROR      | Connection lost');
        expect(written).not.toContain('Hidden in simple mode');
        expect(written).toContain(scan);
        expect(written).not.toMatch(/mida_vocr|queue:|areas active/);

        const choose = (mode: string) => act(async () => container.querySelector<HTMLButtonElement>(`[data-filter="${mode}"]`)!.click());
        await choose('issues');
        expect(output()).toContain('Connection lost');
        expect(output()).not.toContain('Card updated');
        expect(invokeMock).not.toHaveBeenCalledWith('settings.saveSettings', expect.objectContaining({ consoleMode: 'issues' }));
        await choose('advanced');
        const advanced = output();
        expect(advanced.match(/Desktop started/g)).toHaveLength(1);
        expect(advanced).toContain('\x1b[38;5;208m[rust:startup]\x1b[0m');
        expect(advanced).toContain('\x1b[93m[py:backend]\x1b[0m');
        expect(advanced).toContain('\x1b[38;5;208m[rust:text-intake]\x1b[0m \x1b[36m2026-11-19 12:30:05 | TEXT_RECEIVED');
        expect(advanced).toContain('\x1b[38;5;208m[rust:obs]\x1b[0m');
        expect(advanced).toContain('[rust:audio]');
        expect(advanced).toContain('Hidden in simple mode');
        expect(advanced).toContain('[rust:overlay]');
        expect(advanced).toContain(detail);
        expect(advanced).not.toContain(scan);

        await choose('simple');
        expect(output()).toBe(written);
        expect(invokeMock).toHaveBeenCalledWith('settings.saveSettings', { consoleMode: 'simple' });
    });

    it('loads stats from the configured port and releases the page on leaving the tab', async () => {
        const fetchMock = vi.fn(async () => ({ ok: true }));
        vi.stubGlobal('fetch', fetchMock);

        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return null;
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return {
                    hasCompletedSetup: true,
                    statsEndpoint: 'overview',
                    statsView: 'webapp',
                    singlePort: 6123,
                };
            }
            if (channel === 'state.set') {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        const statsButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Stats'
        );
        expect(statsButton).toBeDefined();

        await act(async () => {
            statsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(fetchMock).toHaveBeenCalledWith(
            'http://localhost:6123/overview',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
        expect(container.querySelector('iframe[title="Stats"]')?.getAttribute('src')).toBe(
            'http://localhost:6123/overview'
        );
        const home = Array.from(container.querySelectorAll('.tab-button')).find(button => button.textContent === 'Reader')!;
        await act(async () => (home as HTMLButtonElement).click());
        expect(container.querySelector('iframe[title="Stats"]')).toBeNull();
    });

    it('normalizes statsEndpoint paths and retries after transient probe failures', async () => {
        vi.useFakeTimers();
        try {
            let attempts = 0;
            const fetchMock = vi.fn(async () => {
                attempts += 1;
                if (attempts === 1) {
                    throw new TypeError('Failed to fetch');
                }
                return { ok: true };
            });
            vi.stubGlobal('fetch', fetchMock);

            invokeMock.mockImplementation(async (channel: string) => {
                if (channel === 'install-session.getActive') return null;
                if (channel === 'changelog.getPendingDesktopUpdate') return null;
                if (channel === 'settings.getSettings') {
                    return {
                        hasCompletedSetup: true,
                        statsEndpoint: '/stats',
                        statsView: 'webapp',
                        singlePort: 7275,
                    };
                }
                if (channel === 'state.set') return null;
                return {};
            });

            const { default: App } = await import('./App.js');
            await act(async () => {
                root.render(<App />);
                await Promise.resolve();
                await Promise.resolve();
            });

            const statsButton = Array.from(container.querySelectorAll('button')).find(
                (button) => button.textContent === 'Stats'
            );
            await act(async () => {
                statsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await Promise.resolve();
                await Promise.resolve();
            });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(container.querySelector('iframe[title="Stats"]')).toBeNull();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(2000);
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(fetchMock).toHaveBeenLastCalledWith(
                'http://localhost:7275/stats',
                expect.objectContaining({ signal: expect.any(AbortSignal) })
            );
            expect(container.querySelector('iframe[title="Stats"]')?.getAttribute('src')).toBe(
                'http://localhost:7275/stats'
            );
        } finally {
            vi.useRealTimers();
        }
    });

    it('reloads an already-mounted stats iframe when GSM finishes initializing', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return null;
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return {
                    hasCompletedSetup: true,
                    statsEndpoint: 'overview',
                    statsView: 'webapp',
                    singlePort: 7275,
                };
            }
            if (channel === 'state.set') {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        const statsButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Stats'
        );

        await act(async () => {
            statsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
            await Promise.resolve();
        });

        const initialIframe = container.querySelector<HTMLIFrameElement>('iframe[title="Stats"]');
        expect(initialIframe).not.toBeNull();

        await act(async () => {
            initialIframe?.dispatchEvent(new Event('load'));
        });
        expect(container.querySelector('.stats-loading')).toBeNull();

        await act(async () => {
            for (const callback of listeners.get('gsm-initialized') ?? []) {
                callback({}, {});
            }
            await Promise.resolve();
            await Promise.resolve();
        });

        const reloadedIframe = container.querySelector<HTMLIFrameElement>('iframe[title="Stats"]');
        expect(reloadedIframe).not.toBe(initialIframe);

        await act(async () => {
            reloadedIframe?.dispatchEvent(new Event('load'));
        });
        expect(container.querySelector('.stats-loading')).toBeNull();
    });

    it('hides the Texthook / Agent tab on platforms without hooking (macOS)', async () => {
        Object.defineProperty(window, 'gsmEnv', {
            configurable: true,
            value: {
                platform: 'darwin',
            },
        });
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return null;
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true };
            }
            if (channel === 'state.set') {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(
            Array.from(container.querySelectorAll('.tab-button')).map((button) => button.textContent)
        ).not.toContain('Texthook / Agent');

        await act(async () => {
            for (const callback of listeners.get('app.navigateToTab') ?? []) {
                callback({}, 'texthook');
            }
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.textContent).toContain('Home Tab');
        expect(container.textContent).not.toContain('Texthook / Agent');
        expect(container.querySelector('[data-page="speech"]')).toBeNull();
        expect(container.querySelector('[data-page="textprocessing"]')).not.toBeNull();
        await act(async () => listeners.get('app.navigateToTab')?.forEach(fn => fn({}, 'speech')));
        expect(container.textContent).toContain('Home Tab');
    });

    it('opens Find from the keyboard and the navigation button without intercepting edits or dialogs', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        await import('./components/DesktopFind');
        const invokeFind = async (target: EventTarget, composing = false) => {
            const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true, isComposing: composing });
            await act(async () => { target.dispatchEvent(event); });
            return event.defaultPrevented;
        };
        const input = document.body.appendChild(document.createElement('input'));
        const dialog = document.body.appendChild(document.createElement('dialog'));
        try {
            expect(await invokeFind(input)).toBe(false);
            expect(await invokeFind(window, true)).toBe(false);
            dialog.showModal();
            expect(await invokeFind(window)).toBe(false);
            dialog.close();
            expect(await invokeFind(window)).toBe(true);
            const find = container.querySelector<HTMLInputElement>('#settings-hub-search');
            expect(find).toBeTruthy();
            expect(document.activeElement).toBe(find);
            expect(container.textContent).toContain('Home Tab');
            expect(container.textContent).not.toContain('Settings Tab');
            await act(async () => { find!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
            expect(container.querySelector('#settings-hub-search')).toBeNull();
            expect(container.textContent).toContain('Home Tab');
            await act(async () => container.querySelector<HTMLButtonElement>('.desktop-find')!.click());
            const search = container.querySelector<HTMLInputElement>('#settings-hub-search')!;
            await act(async () => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'theme');
                search.dispatchEvent(new Event('input', { bubbles: true }));
            });
            await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
            expect(container.querySelector('[data-request="general"]')).toBeTruthy();
            expect(container.querySelector('#settings-hub-search')).toBeNull();
            await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })); });
            expect(container.querySelector('#settings-hub-search')).toBeTruthy();
        } finally {
            input.remove();
            dialog.remove();
        }
    });

    it('opens sidebar shortcuts without changing pages until an action is chosen', async () => {
        Object.defineProperty(window, 'gsmEnv', { configurable: true, value: { platform: 'win32', shell: 'tauri' } });
        vi.stubGlobal('__TAURI__', { event: { listen: async () => () => {} } });
        vi.stubGlobal('__GSM_INVOKE__', vi.fn().mockResolvedValue('null'));
        const { default: App } = await import('./App.js');
        await import('./components/tabs/TextProcessingTab');
        await act(async () => root.render(<App />));
        await openMenu(container.querySelector('[data-page="textprocessing"] span')!);
        expect(container.querySelector('[aria-current="page"]')?.getAttribute('data-page')).toBe('obs');
        await choose('Excluded sentences');
        expect(container.querySelector('#filters-nav-excluded')?.getAttribute('aria-selected')).toBe('true');
        await openMenu(container.querySelector('[data-page="mining"]')!);
        await choose('Audio');
        expect(container.querySelector('[data-request="mining"]')?.getAttribute('data-section')).toBe('audio');
    });

    it('seeds Find in GSM with text selected in the workspace', async () => {
        const { default: App } = await import('./App.js');
        await import('./components/DesktopFind');
        invokeMock.mockResolvedValue(null);
        await act(async () => root.render(<App />));
        const home = container.querySelector('main > div')!;
        window.getSelection()!.selectAllChildren(home);
        await openMenu(home);
        await choose('Find in GSM');
        expect(container.querySelector<HTMLInputElement>('#settings-hub-search')?.value).toBe('Home Tab');
    });

    it('finds sentence exclusions directly and returns to rules through the sidebar', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        await import('./components/DesktopFind');
        await import('./components/tabs/TextProcessingTab');
        await act(async () => container.querySelector<HTMLButtonElement>('.desktop-find')!.click());
        const search = container.querySelector<HTMLInputElement>('#settings-hub-search')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'excluded sentences');
            search.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
        expect(container.querySelector('#filters-nav-excluded')?.getAttribute('aria-selected')).toBe('true');
        await act(async () => container.querySelector<HTMLButtonElement>('[data-page="textprocessing"]')!.click());
        expect(container.querySelector('#filters-nav-rules')?.getAttribute('aria-selected')).toBe('true');
    });

    it('puts every supported workspace directly in the sidebar and lets arrow keys move focus without switching', async () => {
        Object.defineProperty(window, 'gsmEnv', { configurable: true, value: { platform: 'win32', shell: 'tauri' } });
        vi.stubGlobal('__TAURI__', { event: { listen: async () => () => {} } });
        const native = vi.fn().mockResolvedValue("null");
        vi.stubGlobal('__GSM_INVOKE__', native);
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        const page = (id: string) => container.querySelector<HTMLButtonElement>(`[data-page="${id}"]`)!;
        expect([...container.querySelectorAll('.desktop-nav [data-page]')].map(b => b.getAttribute('data-page')))
            .toEqual(['obs', 'stats', 'launcher', 'ocr', 'texthook', 'speech', 'external-sources', 'textprocessing',
                'dictionary', 'mining', 'overlay', 'console', 'settings']);
        expect(page('external-sources').closest('.desktop-nav-group')?.querySelector('h2')?.textContent).toBe('Capture');
        const press = async (key: string) => act(async () => {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        });
        page('texthook').focus();
        await press('ArrowDown');
        expect(document.activeElement).toBe(page('speech'));
        expect(page('obs').getAttribute('aria-current')).toBe('page');
        await act(async () => page('speech').click());
        expect(container.textContent).toContain('Speech Recognition Tab');
        expect(page('speech').getAttribute('aria-current')).toBe('page');
        await press('End');
        expect(document.activeElement).toBe(page('settings'));
        for (const id of ['external-sources', 'dictionary', 'mining', 'settings']) {
            await act(async () => page(id).click());
            expect(container.querySelector(`[data-request="${id}"]`)).not.toBeNull();
        }
        await act(async () => page('overlay').click());
        expect(native).toHaveBeenCalledWith('overlay_lifecycle', { request: { action: 'openSettings' } });
    });

    it('opens the desktop settings requested from outside the hub after a visit to the dictionary', async () => {
        Object.defineProperty(window, 'gsmEnv', { configurable: true, value: { platform: 'win32', shell: 'tauri' } });
        vi.stubGlobal('__TAURI__', { event: { listen: async () => () => {} } });
        vi.stubGlobal('__GSM_INVOKE__', vi.fn().mockResolvedValue("null"));
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        await act(async () => container.querySelector<HTMLButtonElement>('[data-page="dictionary"]')!.click());
        expect(container.querySelector('[data-request="dictionary"]')).toBeTruthy();
        for (const [request, view] of [['settings', 'settings'], ['obs-settings', 'obs'], ['python', 'python']]) {
            await act(async () => listeners.get('app.navigateToTab')?.forEach(fn => fn({}, request)));
            expect(container.querySelector(`[data-request="${view}"]`)).toBeTruthy();
        }
    });

    it('honors native navigation without changing the saved shortcuts', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        await act(async () => listeners.get('app.navigateToTab')?.forEach(fn => fn({}, 'launcher')));
        expect(container.textContent).toContain('Game Automation Tab');
        await act(async () => container.querySelector<HTMLButtonElement>('.tab-button')!.click());
        expect(container.textContent).toContain('Home Tab');
        expect(container.querySelector('[data-page="launcher"]')).toBeTruthy();
        expect(container.textContent).not.toContain('Game Automation Tab');
        expect(invokeMock.mock.calls.some(([channel]) => channel === 'settings.saveSettings')).toBe(false);
    });

    it('ignores retired tab visibility events without polling the full settings document', async () => {
        vi.useFakeTimers();
        try {
            const { default: App } = await import('./App.js');
            await act(async () => { root.render(<App />); });
            const reads = () => invokeMock.mock.calls.filter(([channel]) => channel === 'settings.getSettings').length;
            const initial = reads();
            await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
            expect(reads()).toBe(initial);
            await act(async () => {
                for (const callback of listeners.get('settings.visibleTabsChanged') ?? []) callback({}, []);
            });
            expect(container.querySelector('[data-page="speech"]')).not.toBeNull();
        } finally { vi.useRealTimers(); }
    });

    it('opens speech alongside other links when the old settings only pinned speech', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return null;
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true, visibleTabs: ['speech'] };
            }
            if (channel === 'state.set') {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        const speechButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Speech to text'
        );
        expect(speechButton).toBeDefined();
        expect(container.querySelector('[data-page="stats"]')).toBeTruthy();

        await act(async () => {
            speechButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
        });

        expect(container.textContent).toContain('Speech Recognition Tab');
    });

    it('ignores delayed progress from before the native completion event', async () => {
        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); await Promise.resolve(); });
        const completed = {...createSnapshot('running', 'repair'), status:'completed', revision:20};
        await act(async () => {
            listeners.get('install-session.finished')?.forEach(listener => listener({}, completed));
        });
        expect(container.querySelector('.install-session-overlay')).toBeNull();
        await act(async () => {
            listeners.get('install-session.snapshot')?.forEach(listener => listener({}, {...createSnapshot('running', 'repair'), revision:19}));
        });
        expect(container.querySelector('.install-session-overlay')).toBeNull();
    });

    it('keeps first-run languages and startup downloads nonmodal, with direct navigation', async () => {
        const fallback = invokeMock.getMockImplementation()!;
        invokeMock.mockImplementation(async (channel, ...args) => {
            if (channel === 'install-session.getActive') return createSnapshot('running');
            if (channel === 'settings.onboarding.get') return { progress: { step: 'language', status: 'active' }, targetLanguage: 'ja' };
            if (channel === 'settings.onboarding.save') return { success: true };
            if (channel === 'settings.onboarding.dictionary') return { reader: 'yomitan', installed: [], busy: false, recommended: null };
            return fallback(channel, ...args);
        });
        const { default: App } = await import('./App.js');
        await act(async () => root.render(<App />));
        expect(container.querySelector('.install-session-overlay')).toBeNull();
        expect(container.querySelector('.app-banners .setup-downloads')).toBeTruthy();
        expect(container.querySelector('.quick-setup:not([hidden]) #setup-language')).toBeTruthy();
        expect(container.querySelector('dialog.setup-overlay')).toBeNull();
        expect(container.querySelector('.quick-setup')?.textContent).not.toMatch(/python/i);
        await act(async () => container.querySelector<HTMLButtonElement>('[data-page="ocr"]')!.click());
        expect(container.textContent).toContain('OCR Tab');
        expect(container.querySelector('.quick-setup[hidden]')).toBeTruthy();
        expect(container.querySelector('.setup-downloads')).toBeTruthy();
    });

    it('shows the blocking install modal automatically for a failed repair', async () => {
        const fallback = invokeMock.getMockImplementation()!;
        invokeMock.mockImplementation(async (channel, ...args) => channel === 'install-session.getActive'
            ? createSnapshot('failed', 'repair') : fallback(channel, ...args));
        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(invokeMock).toHaveBeenCalledWith('install-session.getActive');
        expect(container.querySelector('.install-session-overlay')).not.toBeNull();
        expect(container.textContent).toContain('Installing GSM');
        expect(container.textContent).toContain('57%');
        expect(container.textContent).toContain('2.0 KB / 4.0 KB');
        expect(container.textContent).toContain('Retry');
        expect(container.textContent).toContain('Open Logs');
        expect(container.textContent).toContain('Quit');

        const retryButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Retry'
        );
        const openLogsButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Open Logs'
        );
        const quitButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Quit'
        );

        expect(retryButton).toBeDefined();
        expect(openLogsButton).toBeDefined();
        expect(quitButton).toBeDefined();

        retryButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        openLogsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        quitButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        expect(invokeMock).toHaveBeenCalledWith('install-session.retry', {sessionId:'session-1',attempt:1});
        expect(invokeMock).toHaveBeenCalledWith('logs.openFolder');
        expect(sendMock).toHaveBeenCalledWith('app-close');
    });

    it('does not show the install modal after setup has already completed', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return createSnapshot('failed', 'startup');
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true };
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'changelog.markDesktopUpdateSeen' ||
                channel === 'open-external'
            ) {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.querySelector('.install-session-overlay')).toBeNull();
    });

    it('does not show the install modal for backend update sessions', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return createSnapshot('running', 'backend_update');
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: false };
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'changelog.markDesktopUpdateSeen' ||
                channel === 'open-external'
            ) {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.querySelector('.install-session-overlay')).toBeNull();
    });

    it('shows the whats changed dialog for a pending desktop update changelog', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return createSnapshot('running', 'backend_update');
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return createChangelogSnapshot();
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true };
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'changelog.markDesktopUpdateSeen' ||
                channel === 'open-external'
            ) {
                return { success: true };
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.querySelector('.install-session-overlay')).toBeNull();
        expect(container.querySelector('.whats-changed-overlay')).not.toBeNull();
        expect(container.textContent).toContain("What's Changed in 1.0.1");
        expect(container.textContent).toContain('A bold change with');
        expect(container.querySelector('table')).not.toBeNull();
        expect(container.querySelector('script')).toBeNull();
        expect(container.querySelector('img')?.getAttribute('src')).toBe(
            'gsm-changelog://images/1.0.1/shot.png'
        );
        expect(container.querySelector('video')?.getAttribute('src')).toBe(
            'gsm-changelog://images/1.0.1/demo.mp4'
        );
        expect(container.querySelectorAll('iframe')).toHaveLength(1);
        expect(container.querySelector('iframe')?.getAttribute('src')).toBe(
            'https://www.youtube-nocookie.com/embed/oqyFCUAVFag?origin=https%3A%2F%2Fgithub.com&widget_referrer=https%3A%2F%2Fgithub.com%2Fbpwhelan%2FGameSentenceMiner%2F'
        );
        const markdownLink = container.querySelector('.whats-changed-body a');
        expect(markdownLink?.getAttribute('href')).toBe('https://example.com');
        markdownLink?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(invokeMock).toHaveBeenCalledWith('open-external', 'https://example.com');

        expect(
            container.querySelector('[data-changelog-setting="overlay-presence-invalidation"]')
        ).not.toBeNull();

        const continueButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Syncing backend...'
        );
        expect(continueButton).toBeDefined();
        expect(continueButton?.hasAttribute('disabled')).toBe(true);
    });

    it('dismisses a pending desktop changelog without backend sync in a native session', async () => {
        window.gsmEnv.shell = 'tauri';
        window.gsmEnv.pythonBackend = false;
        vi.stubGlobal('__TAURI__', { event: { listen: vi.fn().mockResolvedValue(vi.fn()) } });
        vi.stubGlobal('__GSM_INVOKE__', vi.fn().mockResolvedValue('null'));
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'changelog.getPendingDesktopUpdate') return createChangelogSnapshot();
            if (channel === 'settings.getSettings') return { hasCompletedSetup: true };
            return { success: true };
        });

        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); });

        expect(container.querySelector('.whats-changed-progress')).toBeNull();
        const closeButton = container.querySelector<HTMLButtonElement>('.whats-changed-continue');
        expect(closeButton?.textContent).toBe('Close');
        expect(closeButton?.disabled).toBe(false);
        await act(async () => { closeButton?.click(); });

        expect(invokeMock).toHaveBeenCalledWith('changelog.markDesktopUpdateSeen', '1.0.1');
        expect(container.querySelector('.whats-changed-overlay')).toBeNull();
    });

    it('enables continue after the backend update session completes', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return createSnapshot('running', 'backend_update');
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return createChangelogSnapshot();
            }
            if (channel === 'changelog.markDesktopUpdateSeen') {
                return { success: true };
            }
            if (channel === 'changelog.applySettingChoice') {
                return { success: true };
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true };
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'open-external'
            ) {
                return null;
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        const completed = createSnapshot('running', 'backend_update');
        completed.status = 'completed';
        completed.overallProgress = 1;
        completed.currentMessage = 'Backend update complete.';
        completed.finishedAt = 2;

        await act(async () => {
            for (const callback of listeners.get('install-session.finished') ?? []) {
                callback({}, completed);
            }
            await Promise.resolve();
        });

        const continueButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Continue'
        );
        expect(continueButton).toBeDefined();
        expect(continueButton?.hasAttribute('disabled')).toBe(false);

        const enableSettingButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Enable disappearance invalidation'
        );
        expect(enableSettingButton).toBeDefined();
        expect(enableSettingButton?.hasAttribute('disabled')).toBe(false);

        await act(async () => {
            enableSettingButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
        });

        expect(invokeMock).toHaveBeenCalledWith(
            'changelog.applySettingChoice',
            'overlay-presence-invalidation:enable'
        );
        expect(container.textContent).toContain('Enabled for this profile.');

        const enableReviewButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Enable after-session review'
        );
        expect(enableReviewButton).toBeDefined();
        expect(enableReviewButton?.hasAttribute('disabled')).toBe(false);

        await act(async () => {
            enableReviewButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
        });

        expect(invokeMock).toHaveBeenCalledWith(
            'changelog.applySettingChoice',
            'review-after-session:enable'
        );
        expect(container.querySelector('[data-changelog-setting="review-after-session"]')?.tagName).toBe('SPAN');

        await act(async () => {
            continueButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
        });

        expect(invokeMock).toHaveBeenCalledWith('changelog.markDesktopUpdateSeen', '1.0.1');
        expect(container.querySelector('.whats-changed-overlay')).toBeNull();
    });

    it('restores a completed backend update when the window loads after the finish event', async () => {
        const completed = { ...createSnapshot('running', 'backend_update'), status: 'completed', overallProgress: 1 };
        let resolveChangelog!: (value: DesktopUpdateChangelogSnapshot) => void;
        const pendingChangelog = new Promise<DesktopUpdateChangelogSnapshot>((resolve) => {
            resolveChangelog = resolve;
        });
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') return completed;
            if (channel === 'changelog.getPendingDesktopUpdate') return pendingChangelog;
            if (channel === 'settings.getSettings') return { hasCompletedSetup: true };
            return { success: true };
        });

        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); });
        await act(async () => { resolveChangelog(createChangelogSnapshot()); });

        const continueButton = container.querySelector<HTMLButtonElement>('.whats-changed-continue');
        expect(continueButton?.textContent).toBe('Continue');
        expect(continueButton?.disabled).toBe(false);
        // Loading newer notes must not reset a restored completion to "pending".
        await act(async () => {
            for (const callback of listeners.get('changelog.snapshot') ?? []) {
                callback({}, { ...createChangelogSnapshot(), source: 'remote' });
            }
        });
        expect(continueButton?.disabled).toBe(false);
        await act(async () => { continueButton?.click(); });
        expect(invokeMock).toHaveBeenCalledWith('changelog.markDesktopUpdateSeen', '1.0.1');
        expect(container.querySelector('.whats-changed-overlay')).toBeNull();
    });

    it('does not let a delayed initial install snapshot overwrite a live completion', async () => {
        let resolveInitial!: (value: InstallSessionSnapshot) => void;
        const pendingInitial = new Promise<InstallSessionSnapshot>((resolve) => { resolveInitial = resolve; });
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') return pendingInitial;
            if (channel === 'changelog.getPendingDesktopUpdate') return createChangelogSnapshot();
            if (channel === 'settings.getSettings') return { hasCompletedSetup: true };
            return { success: true };
        });

        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); });
        await act(async () => {
            for (const callback of listeners.get('install-session.finished') ?? []) {
                callback({}, { ...createSnapshot('running', 'backend_update'), status: 'completed' });
            }
        });
        await act(async () => { resolveInitial(createSnapshot('running', 'backend_update')); });

        const continueButton = container.querySelector<HTMLButtonElement>('.whats-changed-continue');
        expect(continueButton?.textContent).toBe('Continue');
        expect(continueButton?.disabled).toBe(false);
    });

    it('restores retry and logs after a failed backend update while the window was closed', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') return createSnapshot('failed', 'backend_update');
            if (channel === 'changelog.getPendingDesktopUpdate') return createChangelogSnapshot();
            if (channel === 'settings.getSettings') return { hasCompletedSetup: true };
            return { success: true };
        });

        const { default: App } = await import('./App.js');
        await act(async () => { root.render(<App />); });
        expect(container.querySelector('.whats-changed-continue')).toBeNull();
        await act(async () => {
            container.querySelector<HTMLButtonElement>('.install-btn-retry')?.click();
            container.querySelector<HTMLButtonElement>('.install-btn-logs')?.click();
        });
        expect(invokeMock).toHaveBeenCalledWith('install-session.retry', {sessionId:'session-1',attempt:1});
        expect(invokeMock).toHaveBeenCalledWith('logs.openFolder');
    });

    it('shows a manual whats changed dialog without marking the version seen', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return null;
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return null;
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true };
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'changelog.markDesktopUpdateSeen' ||
                channel === 'changelog.clearManualDisplay' ||
                channel === 'open-external'
            ) {
                return { success: true };
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        const manualSnapshot = createChangelogSnapshot();
        manualSnapshot.fromVersion = manualSnapshot.toVersion;

        await act(async () => {
            for (const callback of listeners.get('changelog.manualSnapshot') ?? []) {
                callback({}, manualSnapshot);
            }
            await Promise.resolve();
        });

        expect(container.querySelector('.whats-changed-overlay')).not.toBeNull();
        expect(container.querySelector('.whats-changed-progress')).toBeNull();
        expect(container.textContent).toContain("What's Changed in 1.0.1");
        expect(container.textContent).toContain('1.0.1');
        expect(container.textContent).not.toContain('1.0.1 → 1.0.1');

        const closeButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Close'
        );
        expect(closeButton).toBeDefined();
        expect(closeButton?.hasAttribute('disabled')).toBe(false);
        expect(closeButton?.classList.contains('secondary')).toBe(true);

        await act(async () => {
            closeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
        });

        expect(invokeMock).not.toHaveBeenCalledWith('changelog.markDesktopUpdateSeen', '1.0.1');
        expect(invokeMock).toHaveBeenCalledWith('changelog.clearManualDisplay');
        expect(container.querySelector('.whats-changed-overlay')).toBeNull();
    });

    it('keeps failed desktop update changelog sessions actionable', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') {
                return createSnapshot('running', 'backend_update');
            }
            if (channel === 'changelog.getPendingDesktopUpdate') {
                return createChangelogSnapshot();
            }
            if (channel === 'settings.getSettings') {
                return { hasCompletedSetup: true };
            }
            if (
                channel === 'state.set' ||
                channel === 'logs.openFolder' ||
                channel === 'install-session.retry' ||
                channel === 'changelog.markDesktopUpdateSeen' ||
                channel === 'open-external'
            ) {
                return { success: true };
            }
            return {};
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        const failed = createSnapshot('failed', 'backend_update');
        await act(async () => {
            for (const callback of listeners.get('install-session.finished') ?? []) {
                callback({}, failed);
            }
            await Promise.resolve();
        });

        const retryButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Retry'
        );
        const openLogsButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Open Logs'
        );
        const quitButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Quit'
        );

        expect(container.textContent).toContain('Backend sync failed.');
        expect(retryButton).toBeDefined();
        expect(openLogsButton).toBeDefined();
        expect(quitButton).toBeDefined();

        retryButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        openLogsButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        quitButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

        expect(invokeMock).toHaveBeenCalledWith('install-session.retry', {sessionId:'session-1',attempt:1});
        expect(invokeMock).toHaveBeenCalledWith('logs.openFolder');
        expect(sendMock).toHaveBeenCalledWith('app-close');
        expect(invokeMock).not.toHaveBeenCalledWith('changelog.markDesktopUpdateSeen', '1.0.1');
    });

    it('opens the close behavior dialog on window.closePromptRequested and resolves the choice', async () => {
        const fallback = invokeMock.getMockImplementation()!;
        invokeMock.mockImplementation(async (channel: string, ...args: unknown[]) => {
            if (channel === 'window.resolveClosePrompt') {
                return { success: true };
            }
            return fallback(channel, ...args);
        });

        const { default: App } = await import('./App.js');

        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.querySelector('.close-behavior-overlay')).toBeNull();

        await act(async () => {
            for (const callback of listeners.get('window.closePromptRequested') ?? []) {
                callback({});
            }
            await Promise.resolve();
        });

        expect(container.querySelector('.close-behavior-overlay')).not.toBeNull();
        expect(container.textContent).toContain('Keep GSM running in the system tray?');

        const trayButton = Array.from(container.querySelectorAll('button')).find(
            (button) => button.textContent === 'Minimize to Tray'
        );
        expect(trayButton).toBeDefined();

        await act(async () => {
            trayButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(invokeMock).toHaveBeenCalledWith('window.resolveClosePrompt', {
            action: 'tray',
            remember: true,
        });
        expect(container.querySelector('.close-behavior-overlay')).toBeNull();
    });

    it('shows the Luna already attached warning banner in app banners and opens Text Hook when clicked', async () => {
        invokeMock.mockImplementation(async (channel: string) => {
            if (channel === 'install-session.getActive') return null;
            if (channel === 'changelog.getPendingDesktopUpdate') return null;
            if (channel === 'settings.getSettings') return { hasCompletedSetup: true };
            if (channel === 'game-privileges.getWarning') return null;
            if (channel === 'texthook.getStatus') return { running: false };
            if (channel === 'texthook.listHooks') return { hooks: [], selectedHookId: null };
            return null;
        });

        const { default: App } = await import('./App.js');
        await act(async () => {
            root.render(<App />);
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(container.querySelector('.app-banners [role="alert"]')).toBeNull();

        await act(async () => {
            for (const callback of listeners.get('texthook.status') ?? []) {
                callback({}, {
                    running: true,
                    engine: 'luna',
                    pid: 555,
                    exeName: 'VN.exe',
                    sessionId: '10',
                    lunaAlreadyInjected: true,
                });
            }
            await Promise.resolve();
        });

        const banner = container.querySelector('.app-banners [role="alert"]');
        expect(banner?.textContent).toContain('LunaHook is already attached to VN.exe');

        const openBtn = Array.from(banner?.querySelectorAll('button') ?? []).find(
            (btn) => btn.textContent === 'Open Text Hook'
        );
        expect(openBtn).toBeDefined();
        await act(async () => {
            openBtn?.click();
            await Promise.resolve();
        });
        expect(sendMock).toHaveBeenCalledWith('tab-changed', 'texthook');
    });
});
