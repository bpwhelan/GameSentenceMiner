// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadingPane } from './ReadingPane';
import { choose, openMenu } from '../../../test/contextMenu';
import { READER_FOLLOW_IDLE_RESUME_MS, READER_PAGE_SIZE } from '../../lib/readerState';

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
      if (channel === 'reader.attachJiten') return { attached: true, extensionId: 'jiten-ext' };
      if (channel === 'dictionary.openJitenSettings') return null;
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
    window.getSelection()?.removeAllRanges();
    vi.unstubAllGlobals();
  });

  async function renderDialogue() {
    const fallback = invoke.getMockImplementation()!;
    const ids = new Set<string>();
    invoke.mockImplementation(async (channel, name, payload) => {
      if (channel.startsWith('textprocess.exclusions.')) return { success: true, games: {} };
      if (channel === 'reader.history') return { lines: [
        { id: 'previous', text: '以前の行', scene: 'Game', timestamp: 1000, rowid: 1 },
      ] };
      if (channel === 'reader.request' && name === 'translate') return { TL: 'I like cats.' };
      if (channel === 'reader.request' && name === 'state') {
        return { session_id: 'live', selected_ids: [...ids], timed_out_ids: [] };
      }
      if (channel === 'reader.request' && name === 'select') {
        for (const update of payload.updates) update.checked ? ids.add(update.id) : ids.delete(update.id);
        return { selected_ids: [...ids] };
      }
      return fallback(channel, name, payload);
    });
    vi.stubGlobal('clipboard', { writeText: vi.fn() });
    await act(async () => root.render(<ReadingPane active focus={false} gameName="Game"
      onToggleFocus={() => {}} onOpenBrowser={() => {}} />));
    await act(async () => {
      Socket.instances[0].onopen?.();
      for (const [i, text] of ['猫が好き。', '君は？'].entries()) {
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'line-' + i, session_id: 'live', text, scene: 'Game', stream_sequence: i + 1, revision: 1, state: 'provisional' },
        });
      }
    });
    return Array.from(container.querySelectorAll<HTMLElement>('.reading-text'));
  }

  it('preserves sentence context for dictionary and textfeed searches without collecting furigana', async () => {
    const [, first] = await renderDialogue();
    const span = first.querySelector('span')!;
    span.innerHTML = '<span class="jiten-word"><ruby>猫<rt>ねこ</rt></ruby></span>が好き。';
    const token = span.querySelector('.jiten-word')!;
    await openMenu(token.querySelector('rt')!);
    await choose('Look up “猫”');
    expect(invoke).toHaveBeenCalledWith('reader.openDictionary', { text: '猫', context: '猫が好き。' });
    await openMenu(token);
    await choose('Copy word');
    expect(window.clipboard.writeText).toHaveBeenCalledWith('猫');
    vi.mocked(window.clipboard.writeText).mockClear();
    window.getSelection()!.selectAllChildren(token);
    await openMenu(token);
    await choose('Copy selection');
    expect(window.clipboard.writeText).toHaveBeenCalledWith('猫');
    invoke.mockClear();
    window.getSelection()!.selectAllChildren(token);
    await openMenu(token);
    await choose('Open dictionary and mine');
    expect(invoke).toHaveBeenCalledWith('reader.openDictionary', { text: '猫', context: '猫が好き。' });
    await openMenu(token);
    await choose('Find in textfeed');
    const search = container.querySelector<HTMLInputElement>('.reading-search input')!;
    expect(search.value).toBe('猫');
    expect(document.activeElement).toBe(search);
    expect(container.querySelectorAll('.reading-text')).toHaveLength(1);
  });

  it('copies a selection across sentences without timestamps or row controls', async () => {
    const [, first, second] = await renderDialogue();
    const range = document.createRange();
    range.setStart(first.querySelector('span')!.firstChild!, 1);
    range.setEnd(second.querySelector('span')!.firstChild!, 2);
    window.getSelection()!.addRange(range);
    await openMenu(second);
    await choose('Copy selection');
    expect(window.clipboard.writeText).toHaveBeenCalledWith('が好き。\n君は');
  });

  it('uses raw text for history, translation and per-game exclusions and omits expired media', async () => {
    const [history, line] = await renderDialogue();
    const menu = await openMenu(history);
    expect(menu.textContent).not.toMatch(/Replay audio|screenshot|Save clip|Select for mining|Create media/);
    await choose('Copy sentence');
    expect(invoke).toHaveBeenCalledWith('reader.copy', '以前の行');
    await openMenu(line);
    await choose('Show translation');
    expect(invoke).toHaveBeenCalledWith('reader.request', 'translate', { text: '猫が好き。', id: 'line-0' });
    await openMenu(container.querySelector('.reading-translation')!);
    await choose('Copy translation');
    expect(window.clipboard.writeText).toHaveBeenCalledWith('I like cats.');
    await openMenu(line);
    await choose('Hide translation');
    expect(container.querySelector('.reading-translation')).toBeNull();
    await openMenu(line);
    await choose('Exclude this sentence for this game');
    expect(invoke).toHaveBeenCalledWith('textprocess.exclusions.add', { game: 'Game', text: '猫が好き。' });
    expect(container.querySelector('.reading-notice')?.textContent).toContain('Sentence excluded for Game');
    await act(async () => root.render(<ReadingPane active focus={false} gameName="Other game"
      onToggleFocus={() => {}} onOpenBrowser={() => {}} />));
    expect(container.querySelector('.reading-notice')).toBeNull();
  });

  it('targets the clicked live line and uses checked lines in transcript order for batch actions', async () => {
    const [, first, second] = await renderDialogue();
    await openMenu(second);
    expect(invoke).not.toHaveBeenCalledWith('reader.request', 'select', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('reader.request', 'audio', expect.anything());
    await choose('Use this screenshot');
    expect(invoke).toHaveBeenCalledWith('reader.request', 'screenshot', { text: '君は？', id: 'line-1' });
    await openMenu(first);
    await choose('Create media');
    expect(invoke).toHaveBeenCalledWith('reader.request', 'createMedia', { ids: ['line-0'] });
    for (const line of [second, first]) {
      await openMenu(line);
      await choose('Select for mining');
    }
    expect(container.querySelectorAll('.reading-line.selected')).toHaveLength(2);
    await openMenu(first);
    await choose('Copy selected lines (2)');
    expect(window.clipboard.writeText).toHaveBeenCalledWith('猫が好き。\n君は？');
    await openMenu(second);
    await choose('Create media from 2 lines');
    expect(invoke).toHaveBeenCalledWith('reader.request', 'createMedia', { ids: ['line-0', 'line-1'] });
    await openMenu(first);
    await choose('Deselect sentence');
    expect(container.querySelectorAll('.reading-line.selected')).toHaveLength(1);
  });

  it('dismisses stale actions when a line changes and preserves the native search field menu', async () => {
    const [, first] = await renderDialogue();
    await openMenu(first);
    await act(async () => Socket.instances[0].emit({
      event: 'text_v2_update',
      data: { id: 'line-0', session_id: 'live', text: 'Revised', scene: 'Game', stream_sequence: 3, revision: 2, state: 'frozen' },
    }));
    expect(document.querySelector('#reader-line-menu')).toBeNull();
    expect(container.querySelector('[data-menu-open]')).toBeNull();
    await openMenu(container.querySelector('.reading-toolbar')!);
    await choose('Find in textfeed');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    await act(async () => { container.querySelector('.reading-search input')!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector('.gsm-context-menu')).toBeNull();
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

  it('provides an empty action and offers to clear a search instead of changing capture', async () => {
    const openCapture = vi.fn();
    await act(async () => root.render(<ReadingPane active focus={false} gameName="Game"
      onToggleFocus={() => {}} onOpenBrowser={() => {}} onEmptyAction={openCapture} />));
    const action = () => container.querySelector<HTMLButtonElement>('.reading-empty-action')!;
    expect(action().textContent).toBe('Check text capture');
    await act(async () => action().click());
    expect(openCapture).toHaveBeenCalledOnce();
    const dialog = document.body.appendChild(document.createElement('dialog'));
    try {
      dialog.showModal();
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })); });
      expect(container.querySelector('.reading-search')).toBeNull();
    } finally { dialog.close(); dialog.remove(); }
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })); });
    const search = container.querySelector<HTMLInputElement>('.reading-search input')!;
    expect(document.activeElement).toBe(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'missing dialogue');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(action().textContent).toBe('Clear search');
    await act(async () => action().click());
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
    expect(openCapture).toHaveBeenCalledOnce();
  });

  it('resumes paused intake directly, keeping retry available after a failure', async () => {
    const fallback = invoke.getMockImplementation()!;
    let retry = false;
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'reader.request' && args[0] === 'state') return { text_intake_paused: true };
      if (channel === 'reader.request' && args[0] === 'pauseIntake') {
        if (!retry) throw new Error('offline');
        return { paused: false };
      }
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<ReadingPane active focus={false} gameName="Game"
      onToggleFocus={() => {}} onOpenBrowser={() => {}} onEmptyAction={() => {}} />));
    const resume = container.querySelector<HTMLButtonElement>('.reading-paused button')!;
    expect(resume.textContent).toBe('Resume');
    expect(container.querySelector('.reading-empty-action')).toBeNull();
    await act(async () => resume.click());
    expect(invoke).toHaveBeenCalledWith('reader.request', 'pauseIntake', { paused: false });
    expect(container.querySelector('.reading-paused [role="alert"]')).not.toBeNull();
    retry = true;
    await act(async () => resume.click());
    expect(container.querySelector('.reading-paused')).toBeNull();
    expect(container.querySelector('.reading-empty-action')).not.toBeNull();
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
    // Reading toolbar and line action buttons should not show hover tooltips.
    for (const btn of Array.from(
      container.querySelectorAll<HTMLButtonElement>('.reading-tools button, .reading-line-actions button'),
    )) {
      expect(btn.hasAttribute('data-tip')).toBe(false);
    }
  });

  it('keeps romaji and hiragana search matches on kanji lines and highlights matched words', async () => {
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
              {
                id: 'k3',
                text: 'てきとうにやる',
                scene: 'Steins;Gate',
                capturedAt: '2026-01-01T10:02:00.000Z',
                timestamp: 1120,
                rowid: 3,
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
            {
              id: 'k3',
              text: 'てきとうにやる',
              scene: 'Steins;Gate',
              capturedAt: '2026-01-01T10:02:00.000Z',
              timestamp: 1120,
              rowid: 3,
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

    // No highlights before searching
    expect(container.querySelectorAll('.reading-search-highlight')).toHaveLength(0);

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
    expect(matched).toEqual(['それは適当に選んだ', 'てきとうにやる']);
    const marks = Array.from(container.querySelectorAll('.reading-text mark.reading-search-highlight')).map(
      el => el.textContent,
    );
    expect(marks).toEqual(['適当', 'てきとう']);

    // Clearing the query removes all highlights
    await act(async () => {
      nativeSetter.call(input!, '');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 200));
      await flush();
    });
    expect(container.querySelectorAll('.reading-search-highlight')).toHaveLength(0);
  });

  it('keeps line controls condensed without source metadata and supports full-height draggable checkbox selection', async () => {
    let serverSelected = new Set<string>();
    const selectCalls: Array<{ updates: Array<{ id: string; checked: boolean }> }> = [];
    invoke.mockImplementation(async (channel: string, arg?: any, payload?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.attachDictionary') return null;
      if (channel === 'reader.attachJiten') return { attached: true, extensionId: 'jiten-ext' };
      if (channel === 'dictionary.openJitenSettings') return null;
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
            source_display_name: 'Agent · Steins;Gate',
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

    // Controls live in a compact right-side gutter with a subtle trigger cue and action-only floating toolbar.
    const firstBody = rows[0].querySelector('.reading-line-body')!;
    expect(firstBody.querySelector(':scope > .reading-text-block')).not.toBeNull();
    const firstControls = firstBody.querySelector(':scope > .reading-line-controls')!;
    expect(firstControls).not.toBeNull();
    expect(firstControls.querySelector(':scope > .reading-line-trigger')).not.toBeNull();
    const firstToolbar = firstControls.querySelector(':scope > .reading-line-toolbar')!;
    expect(firstToolbar).not.toBeNull();
    expect(firstToolbar.querySelector('.reading-line-toolbar__meta')).toBeNull();
    expect(firstToolbar.textContent).toBe('');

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
    expect(container.querySelector('.reading-selection-copy')?.textContent).toBe(
      'Create a card with Yomitan to mine 1 line',
    );
    expect(selectCalls).toHaveLength(0);

    await act(async () => {
      rows[2].dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientY: 110 }));
    });
    expect(checkboxes.map(cb => cb.checked)).toEqual([true, true, true, false]);
    expect(container.querySelector('.reading-selection-copy')?.textContent).toBe(
      'Create a card with Yomitan to mine 3 lines',
    );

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

  it('keeps bottom pinned on resize, omits Follow latest, and yanks to bottom on next line after scroll inactivity', async () => {
    vi.useFakeTimers();
    try {
      const callbacks: Array<() => void> = [];
      class MockResizeObserver {
        private cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
          callbacks.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      vi.stubGlobal('ResizeObserver', MockResizeObserver);

      await act(async () => {
        root.render(
          <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
        );
        await flush();
      });

      // No redundant Textfeed heading and no Follow latest button.
      expect(container.querySelector('.reading-title h2')).toBeNull();
      expect(container.querySelector('.reading-follow-btn')).toBeNull();

      await act(async () => {
        Socket.instances[0].onopen?.();
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'r1', session_id: 'live', text: '最初の行', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'provisional' },
        });
        await flush();
      });

      const transcript = container.querySelector<HTMLDivElement>('.reading-transcript')!;
      let scrollHeight = 1000;
      let clientHeight = 500;
      Object.defineProperty(transcript, 'scrollHeight', { configurable: true, get: () => scrollHeight });
      Object.defineProperty(transcript, 'clientHeight', { configurable: true, get: () => clientHeight });
      transcript.scrollTop = 500;

      // Resizing shorter/narrower while following adjusts scrollTop to keep the bottom line visible.
      scrollHeight = 1200;
      clientHeight = 360;
      await act(async () => {
        for (const cb of callbacks) cb();
        await flush();
      });
      expect(transcript.scrollTop).toBe(840);
      expect(container.querySelector('.reading-follow-btn')).toBeNull();

      // Resizing taller/wider shrinks max scroll and adjusts bottom cleanly without overshooting.
      scrollHeight = 900;
      clientHeight = 520;
      await act(async () => {
        for (const cb of callbacks) cb();
        await flush();
      });
      expect(transcript.scrollTop).toBe(380);
      expect(container.querySelector('.reading-follow-btn')).toBeNull();

      // User scrolls up away from the bottom -> still no Follow latest button.
      transcript.scrollTop = 100;
      await act(async () => {
        transcript.dispatchEvent(new Event('scroll'));
        await flush();
      });
      expect(container.querySelector('.reading-follow-btn')).toBeNull();

      // New line before the inactivity timer expires stays at the user's reading position.
      await act(async () => {
        vi.advanceTimersByTime(READER_FOLLOW_IDLE_RESUME_MS - 1000);
        scrollHeight = 960;
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'r2', session_id: 'live', text: '新しい行', scene: 'Steins;Gate', stream_sequence: 2, revision: 1, state: 'provisional' },
        });
        await flush();
      });
      expect(transcript.scrollTop).toBe(100);
      expect(container.querySelector('.reading-follow-btn')).toBeNull();

      // Scrolling again resets the inactivity timer.
      transcript.scrollTop = 140;
      await act(async () => {
        transcript.dispatchEvent(new Event('scroll'));
        await flush();
      });
      await act(async () => {
        vi.advanceTimersByTime(READER_FOLLOW_IDLE_RESUME_MS - 1000);
        scrollHeight = 1020;
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'r3', session_id: 'live', text: 'さらに新しい行', scene: 'Steins;Gate', stream_sequence: 3, revision: 1, state: 'provisional' },
        });
        await flush();
      });
      expect(transcript.scrollTop).toBe(140);

      // Letting the full idle duration elapse without a new line does not jump unexpectedly.
      await act(async () => {
        vi.advanceTimersByTime(READER_FOLLOW_IDLE_RESUME_MS);
        await flush();
      });
      expect(transcript.scrollTop).toBe(140);

      // The next incoming line yanks cleanly to the bottom and resumes following.
      await act(async () => {
        scrollHeight = 1080;
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'r4', session_id: 'live', text: '最新に戻る行', scene: 'Steins;Gate', stream_sequence: 4, revision: 1, state: 'provisional' },
        });
        await flush();
      });
      expect(transcript.scrollTop).toBe(560);

      // Subsequent lines keep following at the bottom automatically.
      await act(async () => {
        scrollHeight = 1140;
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'r5', session_id: 'live', text: '追従中の行', scene: 'Steins;Gate', stream_sequence: 5, revision: 1, state: 'provisional' },
        });
        await flush();
      });
      expect(transcript.scrollTop).toBe(620);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shifts transcript text up when the mining selection bar shrinks the viewport at the bottom and resumes following when cleared', async () => {
    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });

    const transcript = container.querySelector<HTMLDivElement>('.reading-transcript')!;
    let scrollHeight = 1000;
    const baseClientHeight = 500;
    const selectionBarHeight = 44;
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(transcript, 'clientHeight', {
      configurable: true,
      get: () => (container.querySelector('.reading-selection') ? baseClientHeight - selectionBarHeight : baseClientHeight),
    });

    await act(async () => {
      Socket.instances[0].onopen?.();
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'l1', session_id: 'live', text: '最後の行', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'provisional' },
      });
      await flush();
    });
    expect(transcript.scrollTop).toBe(500);

    // Selecting a line mounts the selection bar (shrinking clientHeight by 44px) and shifts text up by 44px.
    const selectCell = container.querySelector<HTMLLabelElement>('label.reading-line-select')!;
    await act(async () => {
      selectCell.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 460 }));
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientY: 460 }));
      await flush();
    });

    expect(container.querySelector('.reading-follow-btn')).toBeNull();
    expect(container.querySelector('.reading-selection-copy')?.textContent).toBe(
      'Create a card with Yomitan to mine 1 line',
    );
    expect(transcript.scrollTop).toBe(544);

    // Clearing selection unmounts the bar and immediately resumes following at the bottom.
    invoke.mockImplementationOnce(async () => ({ selected_ids: [] }));
    const clearBtn = container.querySelector<HTMLButtonElement>('.reading-selection-actions button')!;
    await act(async () => {
      clearBtn.click();
      await flush();
    });
    expect(container.querySelector('.reading-selection')).toBeNull();
    expect(transcript.scrollTop).toBe(500);

    await act(async () => {
      scrollHeight = 1060;
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'l2', session_id: 'live', text: '次の行', scene: 'Steins;Gate', stream_sequence: 2, revision: 1, state: 'provisional' },
      });
      await flush();
    });
    expect(transcript.scrollTop).toBe(560);
  });

  it('tracks scroll-aware top/bottom edge fades and scrollbar width without obstructing non-overflowing or edge-aligned content', async () => {
    const callbacks: Array<() => void> = [];
    class MockResizeObserver {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });

    const wrap = container.querySelector<HTMLDivElement>('.reading-transcript-wrap')!;
    const transcript = container.querySelector<HTMLDivElement>('.reading-transcript')!;
    let scrollHeight = 300;
    let clientHeight = 500;
    let offsetWidth = 608;
    let clientWidth = 600;
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, get: () => scrollHeight });
    Object.defineProperty(transcript, 'clientHeight', { configurable: true, get: () => clientHeight });
    Object.defineProperty(transcript, 'offsetWidth', { configurable: true, get: () => offsetWidth });
    Object.defineProperty(transcript, 'clientWidth', { configurable: true, get: () => clientWidth });

    // Non-overflowing transcript shows no top or bottom fade.
    await act(async () => {
      for (const cb of callbacks) cb();
      await flush();
    });
    expect(wrap.style.getPropertyValue('--reading-fade-top')).toBe('0');
    expect(wrap.style.getPropertyValue('--reading-fade-bottom')).toBe('0');
    expect(wrap.style.getPropertyValue('--reading-scrollbar-width')).toBe('8px');

    // Overflowing live transcript pinned to bottom fades only the top edge.
    scrollHeight = 1200;
    await act(async () => {
      Socket.instances[0].onopen?.();
      Socket.instances[0].emit({
        event: 'text_v2_append',
        data: { id: 'f1', session_id: 'live', text: '新しい台詞', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'provisional' },
      });
      await flush();
    });
    expect(transcript.scrollTop).toBe(700);
    expect(wrap.style.getPropertyValue('--reading-fade-top')).toBe('1');
    expect(wrap.style.getPropertyValue('--reading-fade-bottom')).toBe('0');

    // Scrolled into history shows both top and bottom fades.
    transcript.scrollTop = 300;
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'));
      await flush();
    });
    expect(wrap.style.getPropertyValue('--reading-fade-top')).toBe('1');
    expect(wrap.style.getPropertyValue('--reading-fade-bottom')).toBe('1');

    // Partial scroll near the top ramps the top fade proportionally.
    transcript.scrollTop = 10;
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'));
      await flush();
    });
    expect(wrap.style.getPropertyValue('--reading-fade-top')).toBe('0.500');
    expect(wrap.style.getPropertyValue('--reading-fade-bottom')).toBe('1');

    // At the very top, the top fade disappears so the first line / load-older banner stays crisp.
    transcript.scrollTop = 0;
    await act(async () => {
      transcript.dispatchEvent(new Event('scroll'));
      await flush();
    });
    expect(wrap.style.getPropertyValue('--reading-fade-top')).toBe('0');
    expect(wrap.style.getPropertyValue('--reading-fade-bottom')).toBe('1');

    // Overlay scrollbar (0px gutter) updates the right inset cleanly on resize.
    offsetWidth = 600;
    clientWidth = 600;
    scrollHeight = 400;
    clientHeight = 500;
    await act(async () => {
      for (const cb of callbacks) cb();
      await flush();
    });
    expect(wrap.style.getPropertyValue('--reading-scrollbar-width')).toBe('0px');
    expect(wrap.style.getPropertyValue('--reading-fade-top')).toBe('0');
    expect(wrap.style.getPropertyValue('--reading-fade-bottom')).toBe('0');
  });

  it('re-attaches the dictionary reader when switching completes while active', async () => {
    const listeners = new Map<string, Set<(_event: unknown, ...args: unknown[]) => void>>();
    const emit = (channel: string, ...args: unknown[]) => {
      for (const listener of listeners.get(channel) ?? []) listener({}, ...args);
    };
    window.ipcRenderer = {
      invoke,
      on: (channel: string, listener: (_event: unknown, ...args: unknown[]) => void) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(listener);
        listeners.set(channel, set);
        return () => set.delete(listener);
      },
    } as any;

    await act(async () => {
      root.render(
        <ReadingPane active focus={false} gameName="Steins;Gate" onToggleFocus={() => {}} onOpenBrowser={() => {}} />,
      );
      await flush();
    });

    const attachCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'reader.attachDictionary').length;
    expect(attachCalls()).toBe(1);

    await act(async () => {
      emit('dictionary-reader-switching', true);
      await flush();
    });
    expect(attachCalls()).toBe(1);

    await act(async () => {
      emit('dictionary-reader-switching', false);
      await flush();
    });
    expect(attachCalls()).toBe(2);
  });

  it('attaches Jiten behind the proxy before marking Japanese lines and supports extra options', async () => {
    let bridgeReply: Record<string, unknown> = { hasApiKey: true, parsingPaused: false };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'gsm-jiten-settings-request') {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: window,
            data: {
              type: 'gsm-jiten-settings-response',
              requestId: event.data.requestId,
              data: bridgeReply,
            },
          }),
        );
      }
    };
    window.addEventListener('message', onMessage);
    invoke.mockImplementation(async (channel: string, arg?: any) => {
      if (channel === 'reader.connection') {
        return { websocketUrl: 'ws://localhost:9000', baseUrl: 'http://localhost:9000', storageKey: 'reader-test' };
      }
      if (channel === 'reader.attachDictionary') return null;
      if (channel === 'reader.attachJiten') return { attached: true, extensionId: 'jiten-ext' };
      if (channel === 'dictionary.openJitenSettings') return null;
      if (channel === 'reader.history') {
        return {
          lines: [
            { id: 'h-1', text: '過去のセリフ', scene: 'Steins;Gate', capturedAt: '2026-01-01T00:00:00Z', timestamp: 1, rowid: 1 },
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

    try {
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
          data: { id: 'l-jp', session_id: 'live', text: '日本語のセリフ', scene: 'Steins;Gate', stream_sequence: 1, revision: 1, state: 'frozen' },
        });
        Socket.instances[0].emit({
          event: 'text_v2_append',
          data: { id: 'l-en', session_id: 'live', text: 'English only line', scene: 'Steins;Gate', stream_sequence: 2, revision: 1, state: 'frozen' },
        });
        await flush();
      });

      // Off by default: no lines marked, feed disabled.
      expect(container.querySelectorAll('[data-gsm-jiten-line="true"]')).toHaveLength(0);
      expect(document.documentElement.dataset.gsmJitenFeed).toBe('disabled');

      // Open Jiten options popover and enable highlighting.
      const trigger = container.querySelector<HTMLButtonElement>('.reading-jiten-trigger')!;
      await act(async () => {
        trigger.click();
        await flush();
      });
      const popover = container.querySelector('.reading-jiten-popover')!;
      const checkboxes = Array.from(popover.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
      const [enableBox, popupBox, statusBarBox, historyBox] = checkboxes;

      await act(async () => {
        enableBox.click();
        await flush();
        await new Promise(resolve => setTimeout(resolve, 10));
        await flush();
      });

      expect(invoke).toHaveBeenCalledWith('reader.attachJiten');
      expect(document.documentElement.dataset.gsmJitenFeed).toBe('enabled');
      expect(document.documentElement.dataset.gsmJitenPopup).toBe('off');
      expect(document.documentElement.dataset.gsmJitenStatusBar).toBe('off');

      // Both Japanese lines (history + live) are marked; English line is skipped.
      const markedTexts = Array.from(container.querySelectorAll('[data-gsm-jiten-line="true"]')).map(el => el.textContent);
      expect(markedTexts).toEqual(['過去のセリフ', '日本語のセリフ']);

      // Extra options: furigana mode, hover popup, coverage status bar, and history filter.
      const furiganaSelect = popover.querySelector<HTMLSelectElement>('select')!;
      await act(async () => {
        setSelectValue(furiganaSelect, 'hover');
        popupBox.click();
        statusBarBox.click();
        historyBox.click();
        await flush();
      });

      expect(container.querySelector('.reading-pane')?.getAttribute('data-jiten-furigana')).toBe('hover');
      expect(document.documentElement.dataset.gsmJitenPopup).toBe('on');
      expect(document.documentElement.dataset.gsmJitenStatusBar).toBe('on');
      // With highlightHistory disabled, only the current session Japanese line stays marked.
      const liveOnlyMarked = Array.from(container.querySelectorAll('[data-gsm-jiten-line="true"]')).map(el => el.textContent);
      expect(liveOnlyMarked).toEqual(['日本語のセリフ']);

      // Simulate Jiten Reader mutating the inner DOM into .jiten-word spans, then toggling off cleanly.
      const parsedWrapper = container.querySelector<HTMLElement>('[data-gsm-jiten-line="true"] > span')!;
      parsedWrapper.innerHTML = '<span class="jiten-word new" ajb="true">日本語</span><span class="jiten-word unparsed" ajb="true">のセリフ</span>';
      await act(async () => {
        enableBox.click();
        await flush();
      });
      expect(document.documentElement.dataset.gsmJitenFeed).toBe('disabled');
      expect(container.querySelectorAll('[data-gsm-jiten-line="true"]')).toHaveLength(0);
      expect(container.textContent).toContain('日本語のセリフ');

      // Missing API key shows guidance and does not activate feed parsing.
      bridgeReply = { hasApiKey: false, parsingPaused: false };
      await act(async () => {
        enableBox.click();
        await flush();
        await new Promise(resolve => setTimeout(resolve, 10));
        await flush();
      });
      expect(document.documentElement.dataset.gsmJitenFeed).toBe('disabled');
      expect(container.querySelectorAll('[data-gsm-jiten-line="true"]')).toHaveLength(0);
      expect(popover.querySelector('.reading-jiten-status')).not.toBeNull();

      // Open Jiten Reader settings button invokes dictionary.openJitenSettings.
      const settingsBtn = popover.querySelector<HTMLButtonElement>('.reading-jiten-settings-btn')!;
      await act(async () => {
        settingsBtn.click();
        await flush();
      });
      expect(invoke).toHaveBeenCalledWith('dictionary.openJitenSettings');
    } finally {
      window.removeEventListener('message', onMessage);
      delete document.documentElement.dataset.gsmJitenFeed;
      delete document.documentElement.dataset.gsmJitenPopup;
      delete document.documentElement.dataset.gsmJitenStatusBar;
    }
  });
});
