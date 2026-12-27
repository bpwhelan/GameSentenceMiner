// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameLaunchControls, type GameLaunchDrafts } from './GameLaunchControls';
import { normalizeGameLaunchOptions } from '../../../shared/game_launcher';

const invoke = vi.fn();
const game = 'C:\\Games\\月姫\\game.exe';
async function flush() { for (let i = 0; i < 10; ++i) await Promise.resolve(); }

describe('GameLaunchControls', () => {
    let container: HTMLDivElement;
    let root: Root;
    const button = (text: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent === text)!;
    const edit = async (id: string, value: string) => {
        await act(async () => {
            const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await flush();
        });
    };

    beforeEach(() => {
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        vi.useFakeTimers();
        invoke.mockReset().mockImplementation(async (channel: string) => {
            if (channel === 'game-launcher.getOptions') return normalizeGameLaunchOptions({ executablePath: game });
            return { success: true };
        });
        Object.defineProperty(window, 'ipcRenderer', { configurable: true, value: { invoke } });
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
        vi.useRealTimers();
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
    });

    async function render(sceneId = 'scene-a', drafts?: GameLaunchDrafts) {
        await act(async () => {
            root.render(<GameLaunchControls key={sceneId} sceneId={sceneId} active drafts={drafts ? { current: drafts } : undefined} />);
            await flush();
        });
    }
    async function click(text: string) { await act(async () => { button(text).click(); await flush(); }); }
    async function selectMode(mode: string) {
        await act(async () => {
            const select = container.querySelector<HTMLSelectElement>('#game-launch-mode')!;
            select.value = mode;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            await flush();
        });
    }

    it('offers Yuzu ROM browsing and saves the emulator profile before launching', async () => {
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.browse'
            ? 'D:\\ROMs\\月姫.nsp' : original(channel, ...args));
        await render();
        await click('Launch options');
        await selectMode('yuzu');
        expect(container.textContent).toContain('Yuzu executable');
        await edit('game-launch-executable', 'C:\\Yuzu\\yuzu.exe');
        await click('Launch game');
        expect(document.activeElement?.id).toBe('game-launch-rom');
        expect(invoke).not.toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        await act(async () => { container.querySelector<HTMLButtonElement>('[data-browse="romPath"]')!.click(); await flush(); });
        expect(invoke).toHaveBeenCalledWith('game-launcher.browse', 'rom');
        await click('Launch game');
        expect(invoke).toHaveBeenCalledWith('game-launcher.save', 'scene-a', expect.objectContaining({
            mode: 'yuzu', executablePath: 'C:\\Yuzu\\yuzu.exe', romPath: 'D:\\ROMs\\月姫.nsp',
        }));
        expect(invoke).toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
    });

    it('launches the selected scene and keeps options collapsed initially', async () => {
        await render();
        expect(container.querySelector('#game-launch-executable')).toBeNull();
        await click('Launch game');
        expect(invoke).toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        expect(container.textContent).toContain('Launch request sent.');
    });

    it('opens the path options when no executable has been found', async () => {
        invoke.mockImplementation(async () => normalizeGameLaunchOptions(null));
        await render();
        await click('Launch game');
        expect(container.querySelector('#game-launch-executable')).toBe(document.activeElement);
        expect(invoke).not.toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
    });

    it('preserves unsaved edits during polling and saves them before launching', async () => {
        await render();
        await click('Launch options');
        await edit('game-launch-arguments', '--windowed "save slot 1"');
        await act(async () => { vi.advanceTimersByTime(5000); await flush(); });
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('--windowed "save slot 1"');
        await click('Launch game');
        const saved = invoke.mock.calls.find(call => call[0] === 'game-launcher.save');
        expect(saved).toEqual(['game-launcher.save', 'scene-a', expect.objectContaining({ executablePath: game, arguments: '--windowed "save slot 1"' })]);
        expect(invoke.mock.calls.findIndex(call => call[0] === 'game-launcher.save')).toBeLessThan(invoke.mock.calls.findIndex(call => call[0] === 'game-launcher.launch'));
    });

    it('does not launch if saving options fails, and lets the user fix the draft', async () => {
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.save'
            ? { success: false, code: 'missingLauncher' } : original(channel, ...args));
        await render();
        await click('Launch options');
        await edit('game-launch-launcher', 'D:\\Missing\\SKIF.exe');
        await click('Launch game');
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('Choose an existing launcher executable.');
        expect(invoke).not.toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        expect(container.querySelector<HTMLInputElement>('#game-launch-launcher')!.value).toBe('D:\\Missing\\SKIF.exe');
    });

    it('applies a browsed executable only when the picker returns a path', async () => {
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.browse' ? null : original(channel, ...args));
        await render();
        await click('Launch options');
        const browse = container.querySelector<HTMLButtonElement>('[data-browse="executablePath"]')!;
        await act(async () => { browse.click(); await flush(); });
        expect(container.querySelector<HTMLInputElement>('#game-launch-executable')!.value).toBe(game);
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.browse' ? 'D:\\New Game\\game.exe' : original(channel, ...args));
        await act(async () => { browse.click(); await flush(); });
        await click('Save');
        expect(invoke).toHaveBeenCalledWith('game-launcher.save', 'scene-a', expect.objectContaining({ executablePath: 'D:\\New Game\\game.exe' }));
    });

    it('returns focus on Escape and keeps hidden edits out of the launch path until reviewed', async () => {
        await render();
        await click('Launch options');
        const executable = container.querySelector<HTMLInputElement>('#game-launch-executable')!;
        expect(document.activeElement).toBe(executable);
        await edit('game-launch-executable', 'D:\\Games\\draft.exe');
        await act(async () => {
            executable.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(document.activeElement).toBe(button('Launch options'));
        expect(container.querySelector('#home-game-launch-options')).toBeNull();
        expect(container.querySelector('#launch-edits')).not.toBeNull();
        await click('Launch game');
        expect(invoke).not.toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        expect(invoke).not.toHaveBeenCalledWith('game-launcher.save', 'scene-a', expect.anything());
        expect(container.querySelector<HTMLInputElement>('#game-launch-executable')!.value).toBe('D:\\Games\\draft.exe');
        await click('Save and launch');
        expect(invoke).toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        expect(container.querySelector('#home-game-launch-options')).toBeNull();
        expect(container.querySelector('#launch-edits')).toBeNull();
    });

    it('remembers drafts by game until cancelled and never applies them over changed settings', async () => {
        const drafts: GameLaunchDrafts = new Map();
        await render('a', drafts);
        await click('Launch options');
        await edit('game-launch-arguments', '--fullscreen');
        await act(async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
        expect(container.querySelector('#home-game-launch-options')).toBeNull();
        await render('b', drafts);
        await click('Launch options');
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('');
        await render('a', drafts);
        await click('Launch options');
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('--fullscreen');
        expect(container.querySelector('details')?.open).toBe(true);
        await click('Cancel');
        expect(drafts.size).toBe(0);
        await click('Launch options');
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('');
        await edit('game-launch-arguments', '--other');
        await render('b', drafts);
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.getOptions'
            ? normalizeGameLaunchOptions({ executablePath: game, arguments: '--external' }) : original(channel, ...args));
        await render('a', drafts);
        expect(drafts.size).toBe(0);
        expect(container.textContent).toContain('Launch options changed elsewhere');
        await click('Launch options');
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('--external');
    });

    it('reports a failed save inside the open form and closes on a successful retry', async () => {
        await render();
        await click('Launch options');
        await edit('game-launch-arguments', '--unsaved');
        invoke.mockResolvedValueOnce({ success: false, code: 'invalidArguments' });
        await click('Save');
        expect(container.querySelector('form footer [role="alert"]')).not.toBeNull();
        await click('Save');
        expect(container.querySelector('#home-game-launch-options')).toBeNull();
        expect(document.activeElement).toBe(button('Launch options'));
        expect(container.textContent).toContain('Launch options saved.');
        await act(async () => { vi.advanceTimersByTime(5000); });
        expect(container.textContent).not.toContain('Launch options saved.');
    });

    it('does not launch a previous game after its late save response', async () => {
        let finish!: (result: unknown) => void;
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation((channel: string, ...args: unknown[]) => channel === 'game-launcher.save'
            ? new Promise(resolve => { finish = resolve; }) : original(channel, ...args));
        await render();
        await click('Launch options');
        await edit('game-launch-arguments', '--old');
        await click('Launch game');
        await render('scene-b');
        await act(async () => { finish({ success: true }); await flush(); });
        expect(invoke).not.toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        await click('Launch options');
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('');
        await click('Launch game');
        expect(invoke).toHaveBeenCalledWith('game-launcher.launch', 'scene-b');
    });

    it('hides Launch game while the game is running and shows it again when stopped', async () => {
        let running = true;
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.getStatus'
            ? { running } : original(channel, ...args));

        await render();
        expect(button('Launch game')).toBeUndefined();
        expect(button('Launch options')).toBeInstanceOf(HTMLButtonElement);

        running = false;
        await act(async () => { vi.advanceTimersByTime(1500); await flush(); });
        expect(button('Launch game')).toBeInstanceOf(HTMLButtonElement);

        await click('Launch game');
        expect(invoke).toHaveBeenCalledWith('game-launcher.launch', 'scene-a');
        expect(container.textContent).toContain('Launch request sent.');

        running = true;
        await act(async () => { vi.advanceTimersByTime(1500); await flush(); });
        expect(button('Launch game')).toBeUndefined();
        expect(container.textContent).not.toContain('Launch request sent.');
    });

    it('updates Launch game visibility while preserving unsaved option edits', async () => {
        let running = false;
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => channel === 'game-launcher.getStatus'
            ? { running } : original(channel, ...args));

        await render();
        await click('Launch options');
        await edit('game-launch-arguments', '--fullscreen');

        running = true;
        await act(async () => { vi.advanceTimersByTime(1500); await flush(); });
        expect(button('Launch game')).toBeUndefined();
        expect(container.querySelector<HTMLInputElement>('#game-launch-arguments')!.value).toBe('--fullscreen');
    });

    it('keeps Launch game available if the running status check fails', async () => {
        const original = invoke.getMockImplementation()!;
        invoke.mockImplementation(async (channel: string, ...args: unknown[]) => {
            if (channel === 'game-launcher.getStatus') throw new Error('status unavailable');
            return original(channel, ...args);
        });

        await render();
        expect(button('Launch game')).toBeInstanceOf(HTMLButtonElement);
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });
});
