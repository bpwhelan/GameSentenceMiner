import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(resolve(process.cwd(), 'GSM_Overlay/offset-helper.html'), 'utf8');
const script = readFileSync(resolve(process.cwd(), 'GSM_Overlay/offset-helper.js'), 'utf8');

function mountOffsetHelper(viewportWidth = 1280, viewportHeight = 800) {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    url: 'http://localhost/',
  });
  Object.defineProperty(dom.window, 'innerWidth', { configurable: true, value: viewportWidth });
  Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: viewportHeight });

  const listeners = new Map<string, (...args: unknown[]) => void>();
  const ipcSend = vi.fn();
  (dom.window as unknown as { require: (moduleId: string) => unknown }).require = (moduleId) => {
    if (moduleId !== 'electron') {
      throw new Error(`Unexpected module request: ${moduleId}`);
    }
    return {
      ipcRenderer: {
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          listeners.set(channel, listener);
        },
        send: ipcSend,
      },
    };
  };

  dom.window.eval(script);
  return {
    dom,
    ipcSend,
    emitTextData: (payload: Record<string, unknown>) => {
      listeners.get('text-data')?.({}, payload);
    },
  };
}

describe('offset-helper overlay token sizing', () => {
  it('caps horizontal multi-character font size by box width instead of overflowing tall boxes', () => {
    const { dom, emitTextData } = mountOffsetHelper(1280, 800);
    emitTextData({
      settings: { offsetX: 0, offsetY: 0 },
      textData: [
        {
          // 10 full-width chars inside a 300x80px box (23.4375% x 10%)
          text: '今日はいい天気ですね',
          bounding_rect: { x1: 0.1, y1: 0.8, x3: 0.1 + 300 / 1280, y3: 0.8 + 80 / 800 },
        },
      ],
    });

    const token = dom.window.document.querySelector<HTMLElement>('.overlay-token')!;
    expect(token).not.toBeNull();
    const fontSize = Number.parseInt(token.style.fontSize, 10);
    expect(fontSize).toBeGreaterThanOrEqual(24);
    expect(fontSize).toBeLessThanOrEqual(32);
    expect(token.style.writingMode).toBe('');
    expect(token.style.width).toBe('300px');
    expect(token.style.height).toBe('80px');
  });

  it('uses vertical writing mode and column-bounded font size for tall CJK boxes', () => {
    const { dom, emitTextData } = mountOffsetHelper(1280, 800);
    emitTextData({
      settings: { offsetX: 0, offsetY: 0 },
      textData: [
        {
          // 8 full-width chars inside a vertical 40x320px box
          text: '縦書きテスト文章',
          bounding_rect: { x1: 0.8, y1: 0.1, x3: 0.8 + 40 / 1280, y3: 0.1 + 320 / 800 },
        },
      ],
    });

    const token = dom.window.document.querySelector<HTMLElement>('.overlay-token')!;
    expect(token).not.toBeNull();
    const fontSize = Number.parseInt(token.style.fontSize, 10);
    expect(fontSize).toBeGreaterThanOrEqual(28);
    expect(fontSize).toBeLessThanOrEqual(38);
    expect(token.style.writingMode).toBe('vertical-rl');
    expect(token.style.width).toBe('40px');
    expect(token.style.height).toBe('320px');
  });
});
