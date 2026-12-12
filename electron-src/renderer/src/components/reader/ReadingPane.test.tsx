// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadingPane } from './ReadingPane';
import { READER_PAGE_SIZE } from '../../lib/readerState';

class Socket {
  static instances: Socket[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => this.onclose?.());
  constructor() {
    Socket.instances.push(this);
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function setSelectValue(select: HTMLSelectElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('ReadingPane', () => {
  let container: HTMLDivElement;
  let root: Root;
  const invoke = vi.fn();

  beforeEach(() => {
    delete window.__GSM_NATIVE_WINDOW_VISIBLE__;
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    Socket.instances = [];
    vi.stubGlobal('WebSocket', Socket);
    invoke.mockReset();
    invoke.mockImplementation(async (channel: string, arg?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.attachDictionary') return null;
      if (channel === 'reader.copy') return null;
      if (channel === 'reader.history') return { lines: [], hasMore: false, nextCursor: null };
      if (channel === 'reader.request' && arg === 'state') {
        return { session_id: 'live', selected_ids: [], timed_out_ids: [] };
      }
      if (channel === 'reader.request' && arg === 'select') {
        return { selected_ids: ['l1'] };
      }
      return {};
    });
    window.ipcRenderer = { invoke, on: () => () => {} } as any;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('shows a choose-game empty state when no game is linked and filters lines to the linked game', async () => {
    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });
    expect(container.textContent).toContain('Choose a game');
    expect(container.querySelectorAll('.reading-line')).toHaveLength(0);
    expect(container.querySelector('.reading-toolbar-stats')).toBeNull();

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });
    await act(async () => {
      Socket.instances[0].onopen?.();
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'sg-1', session_id: 'live', text: 'エル・プサイ・コングルゥ', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'provisional' },
      });
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'other-1', session_id: 'live', text: '別のゲーム', scene: 'Other Game', stream_sequence: 2, revision: 1, state: 'provisional' },
      });
      await flush();
    });

    const lines = Array.from(container.querySelectorAll('.reading-text')).map(el => el.textContent);
    expect(lines).toEqual(['エル・プサイ・コングルゥ']);
    expect(container.querySelector('.reading-game-badge')).toBeNull();
    expect(container.querySelector('.reading-status')).toBeNull();
    const toolbarStats = container.querySelector('.reading-toolbar-stats')?.textContent ?? '';
    expect(toolbarStats).toContain('Session');
    expect(toolbarStats).toContain('0 chars');
    expect(toolbarStats).toContain('0:00');
    expect(toolbarStats).not.toContain('lines');
  });

  it('shows live session stats in the toolbar without line counts and keeps paging independent of stats', async () => {
    const page1 = Array.from({ length: READER_PAGE_SIZE }, (_, i) => ({
      id: `s1-${i}`,
      text: `Session Page1 ${i}`,
      scene: 'Steins;Gate',
      capturedAt: '2026-01-01T00:00:00.000Z',
      timestamp: 2000 + i,
      rowid: 200 + i,
    }));
    const page2 = Array.from({ length: READER_PAGE_SIZE }, (_, i) => ({
      id: `s2-${i}`,
      text: `Session Page2 ${i}`,
      scene: 'Steins;Gate',
      capturedAt: '2026-01-01T00:00:00.000Z',
      timestamp: 1000 + i,
      rowid: 100 + i,
    }));
    invoke.mockImplementation(async (channel: string, arg?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.history') {
        if (!arg?.beforeTimestamp) {
          return { lines: page1, hasMore: true, nextCursor: { beforeTimestamp: 2000, beforeRowid: 200 } };
        }
        return { lines: page2, hasMore: false, nextCursor: { beforeTimestamp: 1000, beforeRowid: 100 } };
      }
      if (channel === 'reader.request' && arg === 'state') {
        return {
          session_id: 'live',
          selected_ids: [],
          timed_out_ids: [],
          session_stats: {
            game_name: 'Steins;Gate',
            session_active: true,
            session_start_time: 1000,
            last_line_time: 1754,
            values: {
              total_characters: 1420,
              chars_per_hour: 6780,
              active_reading_time: 754,
              raw_reading_time: 812,
              cards_mined: 3,
            },
          },
        };
      }
      return {};
    });

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });

    const statsEl = container.querySelector<HTMLElement>('.reading-toolbar-stats')!;
    const beforePagingStats = statsEl.textContent;
    expect(statsEl.classList.contains('is-active')).toBe(true);
    expect(beforePagingStats).toContain('Session');
    expect(beforePagingStats).toContain('1,420 chars');
    expect(beforePagingStats).toContain('12:34');
    expect(beforePagingStats).toContain('6,780/h');
    expect(beforePagingStats).toContain('3 cards');
    expect(beforePagingStats).not.toContain('lines');

    // Loading an older page keeps paging as-is while toolbar stats stay on the live session.
    const transcript = container.querySelector<HTMLDivElement>('.reading-transcript')!;
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, value: 400 });
    transcript.scrollTop = 50;
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'));
      await flush();
    });

    expect(container.querySelectorAll('.reading-line')).toHaveLength(READER_PAGE_SIZE * 2);
    expect(statsEl.textContent).toBe(beforePagingStats);

    // Switching to another game does not leak Steins;Gate's live session stats.
    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Other Game" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });
    expect(container.querySelector<HTMLElement>('.reading-toolbar-stats')?.classList.contains('is-active')).toBe(false);
    expect(container.querySelector('.reading-toolbar-stats')?.textContent).toContain('0 chars');
    expect(container.querySelector('.reading-toolbar-stats')?.textContent).not.toContain('1,420');
  });

  it.each([
    { start: 38, deltaY: -100, limit: 40, buttonLabel: 'Larger reading text' },
    { start: 18, deltaY: 100, limit: 16, buttonLabel: 'Smaller reading text' },
  ])('uses Ctrl+wheel to resize reading text and stops at $limit px', async ({ start, deltaY, limit, buttonLabel }) => {
    localStorage.setItem('gsm-reader-font-size', String(start));
    await act(async () => {
      root.render(<ReadingPane active focus={false} onToggleFocus={() => {}} onOpenBrowser={() => {}} />);
    });
    const pane = container.querySelector<HTMLElement>('.reading-pane')!;
    const transcript = pane.querySelector<HTMLElement>('.reading-transcript')!;
    const wheel = async (ctrlKey: boolean, delta: number) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey, deltaY: delta });
      await act(async () => { transcript.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await wheel(false, deltaY)).toBe(false);
    expect(pane.style.getPropertyValue('--reading-font-size')).toBe(`${start}px`);
    expect(await wheel(true, deltaY)).toBe(true);
    expect(await wheel(true, deltaY)).toBe(true);
    expect(pane.style.getPropertyValue('--reading-font-size')).toBe(`${limit}px`);
    expect(pane.querySelector<HTMLButtonElement>(`button[aria-label="${buttonLabel}"]`)!.disabled).toBe(true);
    expect(localStorage.getItem('gsm-reader-font-size')).toBe(String(limit));
    expect(await wheel(true, -deltaY)).toBe(true);
    expect(pane.style.getPropertyValue('--reading-font-size')).toBe(`${start}px`);
  });

  it('defaults hover modifier dropdown to shift, updates scan attributes, and persists choice', async () => {
    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });
    await act(async () => {
      Socket.instances[0].onopen?.();
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'l1', session_id: 'live', text: '日本語テスト', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'provisional' },
      });
      await flush();
    });

    const select = container.querySelector<HTMLSelectElement>('.reading-scan-modifier select');
    expect(select).toBeInstanceOf(HTMLSelectElement);
    expect(select!.value).toBe('shift');
    expect(container.querySelector('.reading-text')?.getAttribute('data-gsm-reader-scan')).toBe('shift');

    await act(async () => {
      setSelectValue(select!, 'ctrl');
      await flush();
    });
    expect(localStorage.getItem('gsm-reader-scan-modifier')).toBe('ctrl');
    expect(container.querySelector('.reading-text')?.getAttribute('data-gsm-reader-scan')).toBe('ctrl');

    await act(async () => {
      setSelectValue(select!, 'none');
      await flush();
    });
    expect(localStorage.getItem('gsm-reader-scan-modifier')).toBe('none');
    expect(container.querySelector('.reading-text')?.getAttribute('data-gsm-reader-scan')).toBe('none');
  });

  it('loads older lines in real time on scroll up and delegates row actions through a single list handler', async () => {
    const page1 = Array.from({ length: READER_PAGE_SIZE }, (_, i) => ({
      id: `p1-${i}`,
      text: `Page1 Line ${i}`,
      scene: 'Steins;Gate',
      capturedAt: '2026-01-01T00:00:00.000Z',
      timestamp: 2000 + i,
      rowid: 200 + i,
    }));
    const page2 = Array.from({ length: READER_PAGE_SIZE }, (_, i) => ({
      id: `p2-${i}`,
      text: `Page2 Line ${i}`,
      scene: 'Steins;Gate',
      capturedAt: '2026-01-01T00:00:00.000Z',
      timestamp: 1000 + i,
      rowid: 100 + i,
    }));

    invoke.mockImplementation(async (channel: string, arg?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.history') {
        if (!arg?.beforeTimestamp) {
          return { lines: page1, hasMore: true, nextCursor: { beforeTimestamp: 2000, beforeRowid: 200 } };
        }
        return { lines: page2, hasMore: false, nextCursor: { beforeTimestamp: 1000, beforeRowid: 100 } };
      }
      if (channel === 'reader.copy') return null;
      return { session_id: 'live', selected_ids: [], timed_out_ids: [] };
    });

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });

    expect(container.querySelectorAll('.reading-line')).toHaveLength(READER_PAGE_SIZE);

    // Delegated copy click on first row works without per-button React handlers.
    const firstCopy = container.querySelector<HTMLButtonElement>('button[data-action="copy"]')!;
    await act(async () => {
      firstCopy.click();
      await flush();
    });
    expect(invoke).toHaveBeenCalledWith('reader.copy', 'Page1 Line 0');

    // Scrolling near the top fetches the older page in real time.
    const transcript = container.querySelector<HTMLDivElement>('.reading-transcript')!;
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, value: 400 });
    transcript.scrollTop = 50;
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'));
      await flush();
    });

    expect(container.querySelectorAll('.reading-line')).toHaveLength(READER_PAGE_SIZE * 2);
    expect(container.querySelector('.reading-text')?.textContent).toBe('Page2 Line 0');
  });

  it('opens a game-wide search at the latest match, reveals older matches on wheel, and clears to the latest page', async () => {
    vi.useFakeTimers();
    try {
      const history = Array.from({ length: 125 }, (_, i) => ({
        id: String(i), text: `猫 ${i}`, scene: 'Game', capturedAt: '', timestamp: i, rowid: i,
      }));
      invoke.mockImplementation(async (channel, options) => {
        if (channel === 'reader.history') {
          return { lines: options.allMatches ? history : history.slice(-40), hasMore: false };
        }
        return {};
      });
      await act(async () => {
        root.render(<ReadingPane active focus={false} gameName="Game" onToggleFocus={() => {}} onOpenBrowser={() => {}} />);
      });
      await act(async () => container.querySelector<HTMLButtonElement>('.reading-tools button')!.click());
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      const enter = async (value: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      };
      const transcript = container.querySelector<HTMLDivElement>('.reading-transcript')!;
      const items = () => [...container.querySelectorAll('.reading-text')].map(el => el.textContent);
      Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 2000 });
      await enter('猫');
      expect(invoke).toHaveBeenCalledWith('reader.history', expect.objectContaining({ scene: 'Game', query: '猫', allMatches: true }));
      expect(items()).toEqual(history.slice(-40).map(line => line.text));
      expect(transcript.scrollTop).toBe(2000);
      for (let i = 0; i < 3; i++) {
        transcript.scrollTop = 0;
        await act(async () => transcript.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 })));
      }
      expect(items()).toEqual(history.map(line => line.text));
      await enter('');
      expect(items()).toEqual(history.slice(-40).map(line => line.text));
      expect(transcript.scrollTop).toBe(2000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps history-only rows free of unusable media controls while preserving live controls and clean session dividers', async () => {
    invoke.mockImplementation(async (channel: string, arg?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.history') {
        return {
          lines: [
            { id: 'old-1', sessionId: 'prev', text: '前のセッション', scene: 'Steins;Gate', capturedAt: '2026-01-01T10:00:00.000Z', timestamp: 1000, rowid: 1 },
          ],
          hasMore: false,
          nextCursor: null,
        };
      }
      if (channel === 'reader.request' && arg === 'state') {
        return { session_id: 'live', selected_ids: [], timed_out_ids: [] };
      }
      return {};
    });

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });
    await act(async () => {
      Socket.instances[0].onopen?.();
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'live-1', session_id: 'live', text: '現在のセッション', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'provisional' },
      });
      await flush();
    });

    const rows = Array.from(container.querySelectorAll('.reading-line'));
    expect(rows).toHaveLength(2);
    // History row: no checkbox or dead media buttons; translate + copy stay available.
    expect(rows[0].querySelector('input[type="checkbox"]')).toBeNull();
    expect(rows[0].querySelector('button[data-action="play"]')).toBeNull();
    expect(rows[0].querySelector('button[data-action="copy"]')).toBeInstanceOf(HTMLButtonElement);
    expect(rows[0].querySelector('button[data-action="translate"]')).toBeInstanceOf(HTMLButtonElement);
    // Live row: checkbox and all media actions are available.
    expect(rows[1].querySelector('input[type="checkbox"]')).toBeInstanceOf(HTMLInputElement);
    expect(rows[1].querySelector('button[data-action="play"]')).toBeInstanceOf(HTMLButtonElement);
    expect(rows[1].querySelector('button[data-action="screenshot"]')).toBeInstanceOf(HTMLButtonElement);
    expect(rows[1].querySelector('button[data-action="saveClip"]')).toBeInstanceOf(HTMLButtonElement);
    // Session dividers show cleanly without redundantly repeating the active game name.
    const dividers = Array.from(container.querySelectorAll('.reading-session')).map(el => el.textContent);
    expect(dividers).toEqual(['Previous session · Text only', 'Current session']);
    // Reading toolbar controls should not show hover tooltips.
    for (const btn of Array.from(container.querySelectorAll<HTMLButtonElement>('.reading-tools button'))) {
      expect(btn.hasAttribute('data-tip')).toBe(false);
    }
  });

  it('keeps romaji and hiragana search matches on kanji lines using their stored readings', async () => {
    invoke.mockImplementation(async (channel: string, arg?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.history') {
        if (arg?.query === 'tekitou' || arg?.query === 'てきとう') {
          return {
            lines: [
              {
                id: 'k1',
                text: 'それは適当に選んだ',
                reading: 'それはてきとうにえらんだ',
                scene: 'Steins;Gate',
                capturedAt: '2026-01-01T10:00:00.000Z',
                timestamp: 1000,
                rowid: 1,
              },
            ],
            hasMore: false,
            nextCursor: null,
          };
        }
        return {
          lines: [
            {
              id: 'k1',
              text: 'それは適当に選んだ',
              reading: 'それはてきとうにえらんだ',
              scene: 'Steins;Gate',
              capturedAt: '2026-01-01T10:00:00.000Z',
              timestamp: 1000,
              rowid: 1,
            },
            {
              id: 'k2',
              text: '全然違う文',
              reading: 'ぜんぜんちがうぶん',
              scene: 'Steins;Gate',
              capturedAt: '2026-01-01T10:01:00.000Z',
              timestamp: 1060,
              rowid: 2,
            },
          ],
          hasMore: false,
          nextCursor: null,
        };
      }
      if (channel === 'reader.request' && arg === 'state') {
        return { session_id: 'live', selected_ids: [], timed_out_ids: [] };
      }
      return {};
    });

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });

    const searchBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Find in textfeed"]');
    expect(searchBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      searchBtn!.click();
      await flush();
    });

    const input = container.querySelector<HTMLInputElement>('.reading-search input[type="search"]');
    expect(input).toBeInstanceOf(HTMLInputElement);
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(input!, 'tekitou');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 200));
      await flush();
    });

    const matched = Array.from(container.querySelectorAll('.reading-text')).map(el => el.textContent);
    expect(matched).toEqual(['それは適当に選んだ']);
  });

  it('keeps the hover toolbar in flow beside or below text and supports full-height draggable checkbox selection', async () => {
    let serverSelected = new Set<string>();
    const selectCalls: Array<{ updates: Array<{ id: string; checked: boolean }> }> = [];
    invoke.mockImplementation(async (channel: string, arg?: any, payload?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.attachDictionary') return null;
      if (channel === 'reader.history') return { lines: [], hasMore: false, nextCursor: null };
      if (channel === 'reader.request' && arg === 'state') {
        return { session_id: 'live', selected_ids: [...serverSelected], timed_out_ids: [] };
      }
      if (channel === 'reader.request' && arg === 'select') {
        selectCalls.push(payload);
        for (const update of payload.updates) {
          if (update.checked) serverSelected.add(update.id);
          else serverSelected.delete(update.id);
        }
        return { selected_ids: [...serverSelected] };
      }
      return {};
    });

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });
    await act(async () => {
      Socket.instances[0].onopen?.();
      for (let i = 1; i <= 4; i++) {
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: {
            id: `l${i}`,
            session_id: 'live',
            text: `台詞 ${i}`,
            scene: 'Steins;Gate',
            stream_sequence: i,
            revision: 1,
            state: 'provisional',
          },
        });
      }
      await flush();
    });

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.reading-line'));
    expect(rows).toHaveLength(4);

    // Toolbar lives in flow inside .reading-line-body > .reading-line-controls (sibling of .reading-text-block).
    const firstBody = rows[0].querySelector('.reading-line-body')!;
    expect(firstBody.querySelector(':scope > .reading-text-block')).not.toBeNull();
    expect(firstBody.querySelector(':scope > .reading-line-controls > .reading-line-toolbar')).not.toBeNull();

    // Checkbox is wrapped in a full-height .reading-line-select label cell.
    const selectCells = rows.map(row => row.querySelector<HTMLLabelElement>(':scope > label.reading-line-select')!);
    expect(selectCells.every(cell => cell instanceof HTMLLabelElement)).toBe(true);
    const checkboxes = selectCells.map(cell => cell.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
    const list = container.querySelector<HTMLOListElement>('.reading-lines')!;

    // Drag across rows 1 -> 3 then back to 2 before releasing: live preview updates, single IPC commit on release.
    await act(async () => {
      selectCells[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 10 }));
    });
    expect(list.classList.contains('is-drag-selecting')).toBe(true);
    expect(checkboxes.map(cb => cb.checked)).toEqual([true, false, false, false]);
    expect(selectCalls).toHaveLength(0);

    await act(async () => {
      rows[2].dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 110 }));
    });
    expect(checkboxes.map(cb => cb.checked)).toEqual([true, true, true, false]);
    expect(container.querySelector('.reading-selection')?.textContent).toContain('3');

    // Dragging back up to row 2 reverts row 3 before committing.
    await act(async () => {
      rows[1].dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 60 }));
    });
    expect(checkboxes.map(cb => cb.checked)).toEqual([true, true, false, false]);

    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientY: 60 }));
      // Trailing click from the pointer gesture must not double-toggle.
      selectCells[0].click();
      await flush();
    });

    expect(list.classList.contains('is-drag-selecting')).toBe(false);
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0].updates).toEqual([
      { id: 'l1', checked: true },
      { id: 'l2', checked: true },
    ]);
    expect(checkboxes.map(cb => cb.checked)).toEqual([true, true, false, false]);

    // Drag starting on an already-selected cell deselects the dragged range, even when pointer drifts off rows.
    const listItems = Array.from(list.children) as HTMLElement[];
    listItems.forEach((item, index) => {
      item.getBoundingClientRect = () =>
        ({
          top: index * 50,
          bottom: (index + 1) * 50,
          left: 0,
          right: 400,
          width: 400,
          height: 50,
          x: 0,
          y: index * 50,
          toJSON: () => ({}),
        }) as DOMRect;
    });

    await act(async () => {
      selectCells[0].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 20 }));
    });
    await act(async () => {
      // Dispatched on window (target is not a row) so Y-coordinate bounds resolve row 2.
      window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 75 }));
    });
    expect(checkboxes.map(cb => cb.checked)).toEqual([false, false, false, false]);

    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientY: 75 }));
      await flush();
    });
    expect(selectCalls).toHaveLength(2);
    expect(selectCalls[1].updates).toEqual([
      { id: 'l1', checked: false },
      { id: 'l2', checked: false },
    ]);

    // Pointer cancel aborts drag without sending a select request.
    await act(async () => {
      selectCells[2].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 120 }));
    });
    expect(checkboxes[2].checked).toBe(true);
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
      await flush();
    });
    expect(selectCalls).toHaveLength(2);
    expect(checkboxes[2].checked).toBe(false);

    // Wait a macrotask for trailing-click suppression to clear, then verify keyboard/direct checkbox click still works.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      checkboxes[3].click();
      await flush();
    });
    expect(selectCalls).toHaveLength(3);
    expect(selectCalls[2].updates).toEqual([{ id: 'l4', checked: true }]);
    expect(checkboxes[3].checked).toBe(true);
  });
});
