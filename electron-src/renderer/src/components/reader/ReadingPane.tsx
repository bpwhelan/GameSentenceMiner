import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { ReaderLine, ReaderScanModifier } from '../../../../shared/reader';
import { intlLocale, useLocale, useTranslation } from '../../i18n';
import { invokeIpc, onIpc } from '../../lib/ipc';
import {
  findJapaneseSearchHighlights,
  parseJapaneseQuery,
  type ParsedJapaneseQuery,
} from '../../lib/japaneseSearch';
import {
  READER_FOLLOW_IDLE_RESUME_MS,
  READER_FOLLOW_TRIM_THRESHOLD,
  READER_PAGE_SIZE,
  formatSessionDuration,
  matchesReaderQuery,
  normalizeScanModifier,
  readerLineKey,
  selectReaderRange,
} from '../../lib/readerState';
import { useReader } from '../../lib/useReader';
import {
  hasJapaneseScript,
  normalizeFuriganaMode,
  useHomeJiten,
} from '../../lib/useHomeJiten';
import { useDocumentVisible } from '../../lib/useDocumentVisible';
import { ContextMenu, handlesOwnMenu, menuTarget, type MenuGroup, type MenuTarget } from '../ContextMenu';
import { dictionaryAction, selectionActions } from '../DesktopContextMenu';
import { SentenceMenu } from '../SentenceMenu';
import { readerMenuText } from './readerMenuText';
import './ReadingPane.css';

const NOOP = () => {};
const TOP_LOAD_THRESHOLD_PX = 120;
const BOTTOM_FOLLOW_THRESHOLD_PX = 70;
const SCROLL_FADE_DISTANCE_PX = 20;
const DRAG_AUTOSCROLL_EDGE_PX = 36;
const DRAG_AUTOSCROLL_MAX_STEP_PX = 14;
const DRAG_MOVE_THRESHOLD_PX = 4;
const SEARCH_DEBOUNCE_MS = 150;
const MIN_FONT_SIZE = 16;
const MAX_FONT_SIZE = 40;
const DEFAULT_FONT_SIZE = 24;
const IS_MAC = (window.gsmEnv?.platform ?? '') === 'darwin';

const ICON_PATHS: Record<string, string> = {
  book: 'M12 5c-3-2-7-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1Zm0 0v15',
  play: 'm8 4 12 8-12 8V4Z',
  stop: 'M6 6h12v12H6Z',
  copy: 'M8 8h12v13H8ZM4 16H2V2h12v2',
  camera: 'M3 6h4l2-3h6l2 3h4v15H3V6Zm9 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  search: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6',
  close: 'm6 6 12 12M6 18 18 6',
  focus: 'M3 3h18v18H3ZM8 3v18',
  external: 'M14 3h7v7m0-7L10 14M10 3H3v18h18v-7',
  translate: 'M3 5h12M9 2v3M6 5c0 6 4 9 8 11M12 5c0 6-4 9-9 11m12 5 4-12 4 12m-6-4h4',
  clip: 'm13 7-7 7a3 3 0 0 0 4 4l9-9a5 5 0 0 0-7-7L3 11a7 7 0 0 0 10 10l8-8',
  more: 'M6 12h.01M12 12h.01M18 12h.01',
  jiten: 'm12 3 1.9 4.7L18.5 9.5l-4.6 1.8L12 16l-1.9-4.7-4.6-1.8 4.6-1.8L12 3Zm6.5 11.5.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9.9-2.1Z',
  settings: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Zm7.4 4.5a7.5 7.5 0 0 0 0-2l2-1.5-2-3.4-2.4.9a7.3 7.3 0 0 0-1.7-1L15 3.5h-6l-.3 2.5a7.3 7.3 0 0 0-1.7 1l-2.4-.9-2 3.4 2 1.5a7.5 7.5 0 0 0 0 2l-2 1.5 2 3.4 2.4-.9a7.3 7.3 0 0 0 1.7 1l.3 2.5h6l.3-2.5a7.3 7.3 0 0 0 1.7-1l2.4.9 2-3.4-2-1.5Z',
};

const Icon = memo(function Icon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICON_PATHS[name] || ICON_PATHS.book} />
    </svg>
  );
});

function clampFontSize(size: number): number {
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, size));
}

function loadSize(): number {
  try {
    return clampFontSize(Number(localStorage.getItem('gsm-reader-font-size')) || DEFAULT_FONT_SIZE);
  } catch {
    return DEFAULT_FONT_SIZE;
  }
}

function loadScanModifier(): ReaderScanModifier {
  try {
    return normalizeScanModifier(localStorage.getItem('gsm-reader-scan-modifier'));
  } catch {
    return 'shift';
  }
}

interface RowLabels {
  selectPrefix: string;
  stop: string;
  preparingAudio: string;
  replay: string;
  translate: string;
  screenshot: string;
  saveClip: string;
  copy: string;
}

interface ReadingLineRowProps {
  lineKey: string;
  line: ReaderLine;
  checked: boolean;
  menuOpen: boolean;
  usable: boolean;
  isLatest: boolean;
  selecting: boolean;
  isPlaying: boolean;
  isPreparing: boolean;
  pendingAction: string | null;
  translationText: string | null;
  timeText: string;
  showSession: boolean;
  sessionDividerLabel: string;
  isHistorySession: boolean;
  scanModifier: ReaderScanModifier;
  highlightQuery: ParsedJapaneseQuery | null;
  jitenEnabled: boolean;
  labels: RowLabels;
}

const ReadingLineText = memo(function ReadingLineText({
  text,
  reading,
  highlightQuery,
  jitenEnabled,
}: {
  text: string;
  reading?: string;
  highlightQuery: ParsedJapaneseQuery | null;
  jitenEnabled: boolean;
}) {
  const renderedText = useMemo(
    () => renderHighlightedText(text, highlightQuery, reading),
    [text, highlightQuery, reading],
  );
  const parseable = jitenEnabled && hasJapaneseScript(text);
  // Key changes whenever text, search highlights, or Jiten mode changes so React
  // cleanly replaces the wrapper instead of reconciling text nodes mutated by Jiten.
  const contentKey = `${parseable ? 'j' : 'p'}:${highlightQuery?.raw ?? ''}:${text}`;
  if (parseable) {
    return (
      <span key={contentKey} className="reading-text-jiten" data-gsm-jiten-line="true">
        <span>{renderedText}</span>
      </span>
    );
  }
  return <span key={contentKey}>{renderedText}</span>;
});

function renderHighlightedText(
  text: string,
  query: ParsedJapaneseQuery | null,
  reading?: string,
): ReactNode {
  if (!query) return text;
  const ranges = findJapaneseSearchHighlights(text, query, reading);
  if (!ranges.length) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i++) {
    const { start, end } = ranges[i];
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(
      <mark key={`${start}-${end}`} className="reading-search-highlight">
        {text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/**
 * Memoized transcript row with zero per-line event listeners.
 * All clicks and text-selection mouseups are handled via event delegation on `<ol className="reading-lines">`.
 */
const ReadingLineRow = memo(function ReadingLineRow({
  lineKey,
  line,
  checked,
  menuOpen,
  usable,
  isLatest,
  selecting,
  isPlaying,
  isPreparing,
  pendingAction,
  translationText,
  timeText,
  showSession,
  sessionDividerLabel,
  isHistorySession,
  scanModifier,
  highlightQuery,
  jitenEnabled,
  labels,
}: ReadingLineRowProps) {
  const replayLabel = isPlaying ? labels.stop : isPreparing ? labels.preparingAudio : labels.replay;
  const isAudioActive = isPlaying || isPreparing;
  return (
    <li data-line-key={lineKey}>
      {showSession && (
        <div className={`reading-session ${isHistorySession ? 'reading-session--history' : ''}`}>
          <span>{sessionDividerLabel}</span>
        </div>
      )}
      <article
        data-menu-open={menuOpen || undefined}
        className={`reading-line ${checked ? 'selected' : ''} ${isAudioActive ? 'is-active' : ''} ${isLatest ? 'is-latest' : ''} ${!usable ? 'is-history' : ''}`}
      >
        {usable && (
          <label className="reading-line-select" data-action="select-cell">
            <input
              type="checkbox"
              className="reading-line-check"
              data-action="select"
              checked={checked}
              disabled={selecting}
              aria-label={labels.selectPrefix.replace('{text}', line.text)}
              onChange={NOOP}
            />
          </label>
        )}
        <div className="reading-line-body">
          <div className="reading-text-block">
            <p className="reading-text" data-gsm-reader-scan={scanModifier}>
              <ReadingLineText
                text={line.text}
                reading={line.reading}
                highlightQuery={highlightQuery}
                jitenEnabled={jitenEnabled}
              />
            </p>
            {translationText && (
              <p className="reading-translation" data-gsm-reader-scan={scanModifier}>
                {translationText}
              </p>
            )}
          </div>
          <div className="reading-line-controls">
            {timeText && (
              <time className="reading-line-time" dateTime={line.capturedAt || undefined}>
                {timeText}
              </time>
            )}
            <span className="reading-line-trigger" aria-hidden="true">
              <Icon name="more" />
            </span>
            <div className="reading-line-toolbar">
              <div className="reading-line-actions">
                {usable && (
                  <button
                    type="button"
                    className={isAudioActive ? 'is-active' : undefined}
                    data-action="play"
                    aria-label={replayLabel}
                  >
                    <Icon name={isPlaying ? 'stop' : 'play'} />
                    {isPreparing && <span className="reading-spinner" />}
                  </button>
                )}
                <button
                  type="button"
                  className={translationText ? 'is-active' : undefined}
                  data-action="translate"
                  disabled={pendingAction === 'translate'}
                  aria-label={labels.translate}
                >
                  <Icon name="translate" />
                </button>
                {usable && (
                  <button
                    type="button"
                    data-action="screenshot"
                    disabled={pendingAction === 'screenshot'}
                    aria-label={labels.screenshot}
                  >
                    <Icon name="camera" />
                  </button>
                )}
                {usable && (
                  <button
                    type="button"
                    data-action="saveClip"
                    disabled={pendingAction === 'saveClip'}
                    aria-label={labels.saveClip}
                  >
                    <Icon name="clip" />
                  </button>
                )}
                <button
                  type="button"
                  data-action="copy"
                  aria-label={labels.copy}
                >
                  <Icon name="copy" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </article>
    </li>
  );
});

export const ReadingPane = memo(function ReadingPane({
  active,
  focus,
  gameName,
  emptyHint,
  onToggleFocus,
  onOpenBrowser,
  onEmptyAction,
}: {
  active: boolean;
  focus: boolean;
  gameName?: string;
  emptyHint?: string;
  onToggleFocus: () => void;
  onOpenBrowser: () => void;
  onEmptyAction?: () => void;
}) {
  const t = useTranslation();
  const [locale] = useLocale();
  const timeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale === 'ukr' ? 'uk' : locale, {
        hour: '2-digit',
        minute: '2-digit',
      }),
    [locale],
  );
  const formattedTimeCacheRef = useRef<{
    locale: string;
    map: Map<string, string>;
  }>({ locale, map: new Map() });
  if (formattedTimeCacheRef.current.locale !== locale) {
    formattedTimeCacheRef.current = { locale, map: new Map() };
  }
  const formatCapturedTime = (capturedAt?: string) => {
    if (!capturedAt) return '';
    const cache = formattedTimeCacheRef.current.map;
    const cached = cache.get(capturedAt);
    if (cached !== undefined) return cached;
    const date = new Date(capturedAt);
    const formatted = Number.isFinite(date.getTime()) ? timeFormat.format(date) : '';
    if (cache.size > 4096) cache.clear();
    cache.set(capturedAt, formatted);
    return formatted;
  };
  const numberFormat = useMemo(
    () => new Intl.NumberFormat(locale === 'ukr' ? 'uk' : locale),
    [locale],
  );
  const [fontSize, setFontSize] = useState(loadSize);
  const stepFontSize = useCallback((direction: -1 | 1) => {
    setFontSize(size => clampFontSize(size + direction * 2));
  }, []);
  const [scanModifier, setScanModifier] = useState<ReaderScanModifier>(loadScanModifier);
  const [followEnabled, setFollowing] = useState(true);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchStart, setSearchStart] = useState<number | null>(null);
  const [translations, setTranslations] = useState<
    Record<string, { source: string; text: string; visible: boolean }>
  >({});
  const [pending, setPending] = useState<string | null>(null);
  const [menu, setMenu] = useState<{
    target: MenuTarget;
    line?: { key: string; text: string; selection: string; word: string; translated: boolean };
  } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  // Keep the targeted sentence still, then resume the user's previous follow mode on dismissal.
  const following = followEnabled && !menu?.line;
  const [dragSelection, setDragSelection] = useState<Set<string> | null>(null);
  const [isDraggingSelection, setIsDraggingSelection] = useState(false);
  const [jitenMenuOpen, setJitenMenuOpen] = useState(false);
  const jitenWrapRef = useRef<HTMLDivElement>(null);

  const visible = useDocumentVisible();
  const presenting = active && visible;
  const jiten = useHomeJiten(presenting);

  useEffect(() => {
    if (!jitenMenuOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && jitenWrapRef.current?.contains(target)) return;
      setJitenMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setJitenMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [jitenMenuOpen]);

  useEffect(() => {
    if (!presenting) {
      setJitenMenuOpen(false);
      setMenu(null);
    }
  }, [presenting]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const id = window.setTimeout(() => setDebouncedQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [query]);

  const reader = useReader(active, {
    gameName,
    searchQuery: debouncedQuery,
    following,
  });

  const pane = useRef<HTMLElement>(null);
  const transcriptWrap = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const savedScrollTop = useRef(0);
  const scrollEdgeState = useRef({ top: '', bottom: '', scrollbar: '' });
  const followingRef = useRef(following);
  followingRef.current = following;
  const effectiveSelectedSizeRef = useRef(0);
  const lastViewport = useRef({ height: 0, scrollHeight: 0 });
  const prependAnchor = useRef<{ scrollHeight: number; scrollTop: number; firstKey: string } | null>(
    null,
  );
  const search = useRef<HTMLInputElement>(null);
  const anchor = useRef<string | null>(null);
  const previousLines = useRef<readonly ReaderLine[]>([]);
  const prevHasSelectionRef = useRef(false);
  const followIdleTimer = useRef<number | null>(null);
  const resumeOnNextLineRef = useRef(false);
  const selectionFocus = useRef<HTMLInputElement | null>(null);
  const dragRef = useRef<{
    base: Set<string>;
    anchorId: string;
    currentId: string;
    targetChecked: boolean;
    next: Set<string>;
    startX: number;
    startY: number;
    hasMoved: boolean;
  } | null>(null);
  const dragCommitVersion = useRef(0);
  const suppressSelectClick = useRef(false);
  const suppressSelectClickTimer = useRef<number | null>(null);
  const dragPointerY = useRef<number | null>(null);
  const autoScrollFrame = useRef<number | null>(null);
  const stopDragListenersRef = useRef<(() => void) | null>(null);

  const trimmedGameName = (gameName ?? '').trim();
  const hasLinkedGame = gameName === undefined || Boolean(trimmedGameName);

  const parsedQuery = useMemo(() => parseJapaneseQuery(query), [query]);
  const highlightQuery = parsedQuery.raw ? parsedQuery : null;

  const filtered = useMemo(
    () =>
      highlightQuery
        ? reader.lines.filter(line => matchesReaderQuery(line.text, highlightQuery, line.reading))
        : reader.lines,
    [reader.lines, highlightQuery],
  );
  const searching = Boolean(query.trim() || debouncedQuery);
  const firstVisible = searching ? searchStart ?? Math.max(0, filtered.length - READER_PAGE_SIZE) : 0;
  const visibleLines = useMemo(() => firstVisible ? filtered.slice(firstVisible) : filtered, [filtered, firstVisible]);

  const syncScrollEdges = useCallback((el: HTMLDivElement | null) => {
    const wrap = transcriptWrap.current;
    if (!wrap || !el) return;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const canScroll = maxScrollTop > 1;
    const topRatio = canScroll ? Math.min(1, Math.max(0, el.scrollTop / SCROLL_FADE_DISTANCE_PX)) : 0;
    const bottomRatio = canScroll
      ? Math.min(1, Math.max(0, (maxScrollTop - el.scrollTop) / SCROLL_FADE_DISTANCE_PX))
      : 0;
    const scrollbarWidth = Math.max(0, el.offsetWidth - el.clientWidth);

    const top = topRatio < 0.01 ? '0' : topRatio >= 0.99 ? '1' : topRatio.toFixed(3);
    const bottom = bottomRatio < 0.01 ? '0' : bottomRatio >= 0.99 ? '1' : bottomRatio.toFixed(3);
    const scrollbar = `${scrollbarWidth}px`;

    const prev = scrollEdgeState.current;
    if (prev.top !== top) {
      prev.top = top;
      wrap.style.setProperty('--reading-fade-top', top);
    }
    if (prev.bottom !== bottom) {
      prev.bottom = bottom;
      wrap.style.setProperty('--reading-fade-bottom', bottom);
    }
    if (prev.scrollbar !== scrollbar) {
      prev.scrollbar = scrollbar;
      wrap.style.setProperty('--reading-scrollbar-width', scrollbar);
    }
  }, []);

  const clearFollowIdleTimer = useCallback(() => {
    if (followIdleTimer.current !== null) {
      window.clearTimeout(followIdleTimer.current);
      followIdleTimer.current = null;
    }
    resumeOnNextLineRef.current = false;
  }, []);

  const markUserNavigation = useCallback(() => {
    followingRef.current = false;
    setFollowing(false);
    resumeOnNextLineRef.current = false;
    if (followIdleTimer.current !== null) {
      window.clearTimeout(followIdleTimer.current);
    }
    followIdleTimer.current = window.setTimeout(() => {
      followIdleTimer.current = null;
      resumeOnNextLineRef.current = true;
    }, READER_FOLLOW_IDLE_RESUME_MS);
  }, []);

  const trimToLatest = reader.trimToLatest;
  const resumeFollowing = useCallback(
    (trim: boolean) => {
      clearFollowIdleTimer();
      followingRef.current = true;
      setFollowing(true);
      if (trim) {
        trimToLatest();
      }
    },
    [clearFollowIdleTimer, trimToLatest],
  );
  const resumeFollowingRef = useRef(resumeFollowing);
  resumeFollowingRef.current = resumeFollowing;

  function changeQuery(value: string) {
    prependAnchor.current = null;
    setSearchStart(null);
    clearFollowIdleTimer();
    followingRef.current = true;
    setFollowing(true);
    setQuery(value);
  }

  const lineByKey = useMemo(() => {
    const map = new Map<string, ReaderLine>();
    for (const line of filtered) map.set(readerLineKey(line), line);
    return map;
  }, [filtered]);

  useEffect(() => {
    if (menu?.line && lineByKey.get(menu.line.key)?.text !== menu.line.text) closeMenu();
  }, [menu, lineByKey, closeMenu]);

  const canUseMedia = useCallback(
    (line: ReaderLine) =>
      reader.connection === 'live' &&
      Boolean(reader.sessionId) &&
      line.sessionId === reader.sessionId &&
      line.state !== 'expired',
    [reader.connection, reader.sessionId],
  );

  const effectiveSelected = dragSelection ?? reader.selected;
  const hasSelection = effectiveSelected.size > 0;
  effectiveSelectedSizeRef.current = effectiveSelected.size;
  const hasNotice = Boolean(reader.notice);
  const hasError = Boolean(reader.error);

  const selectedLines = useMemo(() => {
    if (!reader.sessionId || !effectiveSelected.size) return [];
    return reader.lines.filter(
      line => line.sessionId === reader.sessionId && effectiveSelected.has(line.id),
    );
  }, [reader.lines, reader.sessionId, effectiveSelected]);

  const usableOrder = useMemo(() => {
    const ids: string[] = [];
    for (const item of filtered) if (canUseMedia(item)) ids.push(item.id);
    return ids;
  }, [filtered, canUseMedia]);
  const lineByKeyRef = useRef(lineByKey);
  lineByKeyRef.current = lineByKey;
  const canUseMediaRef = useRef(canUseMedia);
  canUseMediaRef.current = canUseMedia;
  const usableOrderRef = useRef(usableOrder);
  usableOrderRef.current = usableOrder;
  const readerSelectRef = useRef(reader.select);
  readerSelectRef.current = reader.select;

  const sessionStats = useMemo(() => {
    const raw = reader.sessionStats;
    if (!raw || !raw.sessionActive) return null;
    if (trimmedGameName && raw.gameName.trim() !== trimmedGameName) return null;
    return raw;
  }, [reader.sessionStats, trimmedGameName]);

  const sessionTooltip = useMemo(() => {
    if (!sessionStats) return t('reader.sessionStats.tooltipIdle');
    const parts = [
      t('reader.sessionStats.tooltipActive', {
        chars: t('reader.sessionStats.characters', {
          count: numberFormat.format(sessionStats.totalCharacters),
        }),
        activeTime: formatSessionDuration(sessionStats.activeReadingTime),
        rawTime: formatSessionDuration(sessionStats.rawReadingTime),
      }),
    ];
    if (sessionStats.charsPerHour > 0) {
      parts.push(
        t('reader.sessionStats.tooltipSpeed', {
          count: numberFormat.format(sessionStats.charsPerHour),
        }),
      );
    }
    if (sessionStats.cardsMined > 0) {
      parts.push(
        t(
          sessionStats.cardsMined === 1
            ? 'reader.sessionStats.tooltipCardOne'
            : 'reader.sessionStats.tooltipCards',
          { count: numberFormat.format(sessionStats.cardsMined) },
        ),
      );
    }
    return parts.join(' · ');
  }, [sessionStats, numberFormat, t]);

  const rowLabels = useMemo<RowLabels>(
    () => ({
      selectPrefix: t('reader.selectLine', { text: '{text}' }),
      stop: t('reader.stop'),
      preparingAudio: t('reader.preparingAudio'),
      replay: t('reader.replay'),
      translate: t('reader.translate'),
      screenshot: t('reader.screenshot'),
      saveClip: t('reader.saveClip'),
      copy: t('reader.copy'),
    }),
    [t],
  );

  useEffect(() => {
    try {
      localStorage.setItem('gsm-reader-font-size', String(fontSize));
    } catch {
      /* ignore storage quota errors */
    }
  }, [fontSize]);

  useEffect(() => {
    const element = pane.current;
    if (!presenting || !element) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      stepFontSize(event.deltaY < 0 ? 1 : -1);
    };
    element.addEventListener('wheel', handleWheel, { passive: false });
    return () => element.removeEventListener('wheel', handleWheel);
  }, [presenting, stepFontSize]);

  useEffect(() => {
    try {
      localStorage.setItem('gsm-reader-scan-modifier', scanModifier);
    } catch {
      /* ignore storage quota errors */
    }
  }, [scanModifier]);

  useEffect(() => {
    if (searchOpen) search.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    if (!active) return;
    const findInDialogue = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f' ||
          document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return;
      if (event.target instanceof HTMLElement && event.target !== search.current &&
          (event.target.isContentEditable || event.target.closest('textarea, input, select, [role="textbox"]'))) return;
      event.preventDefault();
      setSearchOpen(true);
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener('keydown', findInDialogue);
    return () => window.removeEventListener('keydown', findInDialogue);
  }, [active]);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollFrame.current !== null) {
      window.cancelAnimationFrame(autoScrollFrame.current);
      autoScrollFrame.current = null;
    }
  }, []);

  const clearSuppressSelectClick = useCallback(() => {
    if (suppressSelectClickTimer.current !== null) {
      window.clearTimeout(suppressSelectClickTimer.current);
      suppressSelectClickTimer.current = null;
    }
    suppressSelectClick.current = false;
  }, []);

  const cancelDragSelection = useCallback(() => {
    stopDragListenersRef.current?.();
    stopDragListenersRef.current = null;
    stopAutoScroll();
    dragPointerY.current = null;
    dragRef.current = null;
    setIsDraggingSelection(false);
    setDragSelection(null);
    clearSuppressSelectClick();
  }, [stopAutoScroll, clearSuppressSelectClick]);

  // Reset per-game UI state when switching games.
  useEffect(() => {
    dragCommitVersion.current++;
    cancelDragSelection();
    clearFollowIdleTimer();
    followingRef.current = true;
    setFollowing(true);
    setQuery('');
    setSearchStart(null);
    setDebouncedQuery('');
    setTranslations({});
    setPending(null);
    setMenu(null);
    reader.setNotice('');
    anchor.current = null;
    previousLines.current = [];
    prevHasSelectionRef.current = false;
    savedScrollTop.current = 0;
    prependAnchor.current = null;
  }, [gameName, cancelDragSelection, clearFollowIdleTimer, reader.setNotice]);

  useEffect(
    () => () => {
      cancelDragSelection();
      clearFollowIdleTimer();
    },
    [cancelDragSelection, clearFollowIdleTimer],
  );

  // Drop translations for lines no longer in memory so the map never leaks.
  useEffect(() => {
    setTranslations(before => {
      const entries = Object.entries(before);
      if (!entries.length) return before;
      // A search may hide a translated line that is still in memory.
      const live = filtered === reader.lines
        ? lineByKey
        : new Map(reader.lines.map(line => [readerLineKey(line), line]));
      const kept = entries.filter(
        ([key, translation]) => live.get(key)?.text === translation.source,
      );
      return kept.length === entries.length ? before : Object.fromEntries(kept);
    });
  }, [reader.lines, filtered, lineByKey]);

  // Preserve scroll position when prepending older pages, shift text up when
  // bottom bars shrink the viewport near the bottom, and resume following when
  // a new line arrives after scroll/navigation inactivity.
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!presenting || !el) return;

    const previous = previousLines.current;
    previousLines.current = reader.lines;
    const prevLastId = previous[previous.length - 1]?.id;
    let appendedAtEnd = false;
    if (
      !following && !menu?.line && resumeOnNextLineRef.current && !searching && !dragRef.current &&
      prevLastId && reader.lines.length && reader.lines[reader.lines.length - 1].id !== prevLastId
    ) {
      const previousIds = new Set(previous.map(line => line.id));
      let lastIndex = -1;
      for (let i = reader.lines.length - 1; i >= 0; i--) {
        if (reader.lines[i].id === prevLastId) {
          lastIndex = i;
          break;
        }
      }
      if (lastIndex >= 0) {
        for (let i = lastIndex + 1; i < reader.lines.length; i++) {
          if (!previousIds.has(reader.lines[i].id)) {
            appendedAtEnd = true;
            break;
          }
        }
      } else if (!previousIds.has(reader.lines[reader.lines.length - 1].id)) {
        appendedAtEnd = true;
      }
    }
    let effectiveFollowing = following;
    if (appendedAtEnd) {
      effectiveFollowing = true;
      followingRef.current = true;
      clearFollowIdleTimer();
      prependAnchor.current = null;
      setSearchStart(null);
      setFollowing(true);
      if (reader.lines.length > READER_FOLLOW_TRIM_THRESHOLD) {
        reader.trimToLatest();
      }
    }

    const savedAnchor = prependAnchor.current;
    const currentFirstKey = visibleLines.length ? readerLineKey(visibleLines[0]) : '';
    if (savedAnchor && currentFirstKey && currentFirstKey !== savedAnchor.firstKey) {
      const delta = el.scrollHeight - savedAnchor.scrollHeight;
      el.scrollTop = savedAnchor.scrollTop + Math.max(0, delta);
      savedScrollTop.current = el.scrollTop;
      prevHasSelectionRef.current = hasSelection;
      lastViewport.current = { height: el.clientHeight, scrollHeight: el.scrollHeight };
      prependAnchor.current = null;
      syncScrollEdges(el);
      return;
    }

    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (effectiveFollowing) {
      el.scrollTop = maxScrollTop;
      savedScrollTop.current = el.scrollTop;
    } else {
      const prev = lastViewport.current;
      const heightShrank = prev.height > 0 && el.clientHeight < prev.height;
      const prevDistanceFromBottom =
        prev.height > 0 ? prev.scrollHeight - savedScrollTop.current - prev.height : Infinity;
      const wasNearBottom = prevDistanceFromBottom < BOTTOM_FOLLOW_THRESHOLD_PX;

      if (heightShrank && wasNearBottom) {
        el.scrollTop = Math.max(0, maxScrollTop - Math.max(0, prevDistanceFromBottom));
      } else {
        el.scrollTop = Math.min(savedScrollTop.current, maxScrollTop);
        if (heightShrank && hasSelection && !prevHasSelectionRef.current) {
          const focusedRow = selectionFocus.current?.closest<HTMLElement>('[data-line-key]');
          if (focusedRow) {
            const rowRect = focusedRow.getBoundingClientRect();
            const containerRect = el.getBoundingClientRect();
            if (rowRect.height > 0 && containerRect.height > 0 && rowRect.bottom > containerRect.bottom) {
              el.scrollTop = Math.min(
                maxScrollTop,
                el.scrollTop + (rowRect.bottom - containerRect.bottom) + 6,
              );
            }
          }
        }
      }
      savedScrollTop.current = el.scrollTop;

      if (!hasSelection && prevHasSelectionRef.current && !dragRef.current) {
        const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD_PX;
        if (atEnd) {
          resumeFollowing(reader.lines.length > READER_FOLLOW_TRIM_THRESHOLD);
        }
      }
    }
    prevHasSelectionRef.current = hasSelection;
    lastViewport.current = { height: el.clientHeight, scrollHeight: el.scrollHeight };
    syncScrollEdges(el);
  }, [
    reader.lines,
    reader.trimToLatest,
    visibleLines,
    following,
    menu?.line,
    presenting,
    searching,
    fontSize,
    focus,
    searchOpen,
    hasSelection,
    hasNotice,
    hasError,
    reader.paused,
    clearFollowIdleTimer,
    resumeFollowing,
    syncScrollEdges,
  ]);

  // Keep the bottom pinned (or within bounds) when the pane or its wrapped lines resize.
  useEffect(() => {
    const el = scroll.current;
    if (!presenting || !el) return;
    const syncAfterResize = () => {
      if (prependAnchor.current) return;
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (followingRef.current) {
        if (Math.abs(el.scrollTop - maxScrollTop) > 1) {
          el.scrollTop = maxScrollTop;
        }
        savedScrollTop.current = el.scrollTop;
      } else {
        const prev = lastViewport.current;
        const heightShrank = prev.height > 0 && el.clientHeight < prev.height;
        const prevDistanceFromBottom =
          prev.height > 0 ? prev.scrollHeight - savedScrollTop.current - prev.height : Infinity;
        if (heightShrank && prevDistanceFromBottom < BOTTOM_FOLLOW_THRESHOLD_PX) {
          el.scrollTop = Math.max(0, maxScrollTop - Math.max(0, prevDistanceFromBottom));
        } else if (el.scrollTop > maxScrollTop) {
          el.scrollTop = maxScrollTop;
        }
        savedScrollTop.current = el.scrollTop;
        const atEnd =
          el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD_PX;
        if (atEnd && !effectiveSelectedSizeRef.current && !dragRef.current) {
          resumeFollowingRef.current(false);
        }
      }
      lastViewport.current = { height: el.clientHeight, scrollHeight: el.scrollHeight };
      syncScrollEdges(el);
    };

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncAfterResize) : null;
    observer?.observe(el);
    if (listRef.current) observer?.observe(listRef.current);
    window.addEventListener('resize', syncAfterResize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncAfterResize);
    };
  }, [presenting, syncScrollEdges]);

  useEffect(() => {
    if (!active) return;
    const attachDictionary = () => {
      void invokeIpc('reader.attachDictionary').catch(reason =>
        reader.setError(reason instanceof Error ? reason.message : String(reason)),
      );
    };
    const offLibrary = onIpc('dictionary-library-changed', attachDictionary);
    const offSwitch = onIpc('dictionary-reader-switching', (_event, switching) => {
      if (switching === false) attachDictionary();
    });
    attachDictionary();
    return () => {
      offLibrary();
      offSwitch();
      window.dispatchEvent(new Event('gsm-reader-feed-closed'));
    };
  }, [active]);

  const triggerLoadOlder = useCallback(() => {
    if ((!firstVisible && !reader.hasMore) || reader.loadingMore || reader.loadingInitial) return;
    const el = scroll.current;
    if (el && visibleLines.length) {
      prependAnchor.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstKey: readerLineKey(visibleLines[0]),
      };
    }
    markUserNavigation();
    if (firstVisible) {
      setSearchStart(Math.max(0, firstVisible - READER_PAGE_SIZE));
      return;
    }
    void reader.loadOlder().then(added => {
      if (!added) prependAnchor.current = null;
    });
  }, [reader, visibleLines, firstVisible, markUserNavigation]);

  const selectLine = useCallback(
    async (line: ReaderLine, checked: boolean, shift: boolean) => {
      const next =
        shift && anchor.current
          ? selectReaderRange(reader.selected, usableOrder, anchor.current, line.id, checked)
          : new Set(reader.selected);
      if (!shift || !anchor.current) checked ? next.add(line.id) : next.delete(line.id);
      anchor.current = line.id;
      const el = scroll.current;
      const atEnd =
        !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD_PX;
      if (next.size > 0 || !atEnd) {
        markUserNavigation();
      } else {
        resumeFollowing(reader.lines.length > READER_FOLLOW_TRIM_THRESHOLD);
      }
      try {
        await reader.select(next);
      } catch {
        /* The hook shows action errors. */
      }
    },
    [usableOrder, reader, markUserNavigation, resumeFollowing],
  );

  const action = useCallback(
    async (line: ReaderLine, name: 'translate' | 'screenshot' | 'saveClip' | 'copy') => {
      const key = readerLineKey(line);
      if (name === 'translate') {
        const cached = translations[key];
        if (cached?.source === line.text) {
          setTranslations(values => ({
            ...values,
            [key]: { ...values[key], visible: !values[key].visible },
          }));
          return;
        }
        if (line.translation) {
          setTranslations(values => ({
            ...values,
            [key]: { source: line.text, text: line.translation!, visible: true },
          }));
          return;
        }
      }
      setPending(`${key}/${name}`);
      reader.setError('');
      try {
        if (name === 'copy') {
          await invokeIpc('reader.copy', line.text);
          reader.setNotice('reader.copied');
        } else {
          const response = await reader.request<{ TL?: string; already_saved?: boolean }>(name, {
            id: line.id,
            text: line.text,
          });
          if (name === 'translate' && typeof response.TL === 'string') {
            setTranslations(values => ({
              ...values,
              [key]: { source: line.text, text: response.TL!, visible: true },
            }));
          } else {
            reader.setNotice(
              name === 'saveClip' && response.already_saved ? 'reader.clipSaved' : 'reader.requested',
            );
          }
        }
      } catch (reason) {
        reader.setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setPending(null);
      }
    },
    [translations, reader],
  );

  const resolveUsableLineId = useCallback((target: EventTarget | null, clientY: number): string | null => {
    const element = target instanceof Element ? target : null;
    const directRow = element?.closest<HTMLElement>('[data-line-key]');
    if (directRow?.dataset.lineKey) {
      const line = lineByKeyRef.current.get(directRow.dataset.lineKey);
      if (line && canUseMediaRef.current(line)) return line.id;
    }
    const list = listRef.current;
    if (!list) return null;
    const items = list.children;
    const n = items.length;
    if (n === 0) return null;

    const getUsable = (idx: number): ReaderLine | null => {
      const key = (items[idx] as HTMLElement | undefined)?.dataset.lineKey;
      if (!key) return null;
      const line = lineByKeyRef.current.get(key);
      return line && canUseMediaRef.current(line) ? line : null;
    };

    // Binary search vertically ordered rows so drag-selection avoids O(N) DOM layout reads.
    let lo = 0;
    let hi = n - 1;
    let pivot = -1;
    let hasGeometry = false;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const rect = (items[mid] as HTMLElement).getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) {
        // Fallback to linear scan when geometry is absent (e.g. unlaid-out jsdom).
        hasGeometry = false;
        pivot = -1;
        break;
      }
      hasGeometry = true;
      pivot = mid;
      if (clientY < rect.top) {
        hi = mid - 1;
      } else if (clientY > rect.bottom) {
        lo = mid + 1;
      } else {
        const line = getUsable(mid);
        if (line) return line.id;
        break;
      }
    }

    if (hasGeometry && pivot >= 0) {
      let bestId: string | null = null;
      let bestDist = Infinity;
      const consider = (idx: number): boolean => {
        const line = getUsable(idx);
        if (!line) return false;
        const rect = (items[idx] as HTMLElement).getBoundingClientRect();
        if (rect.height === 0 && rect.width === 0) return false;
        const dist =
          clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
        if (dist < bestDist) {
          bestDist = dist;
          bestId = line.id;
        }
        return true;
      };
      // Expand outward from the vertical pivot until we find the nearest usable row above and below.
      for (let i = pivot; i >= 0; i--) {
        if (consider(i)) break;
      }
      for (let i = pivot + 1; i < n; i++) {
        if (consider(i)) break;
      }
      if (bestId) return bestId;
    }

    let firstUsableId: string | null = null;
    let lastUsableId: string | null = null;
    let closestUsableId: string | null = null;
    let closestDistance = Infinity;
    for (let i = 0; i < n; i++) {
      const item = items[i] as HTMLElement;
      const line = getUsable(i);
      if (!line) continue;
      if (!firstUsableId) firstUsableId = line.id;
      lastUsableId = line.id;
      const rect = item.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) continue;
      if (clientY >= rect.top && clientY <= rect.bottom) {
        return line.id;
      }
      const distance = clientY < rect.top ? rect.top - clientY : clientY - rect.bottom;
      if (distance < closestDistance) {
        closestDistance = distance;
        closestUsableId = line.id;
      }
    }
    return closestUsableId ?? (clientY <= 0 ? firstUsableId : lastUsableId);
  }, []);

  const updateDragTarget = useCallback(
    (target: EventTarget | null, clientY: number) => {
      const drag = dragRef.current;
      if (!drag) return;
      const hoveredId = resolveUsableLineId(target, clientY);
      if (!hoveredId || hoveredId === drag.currentId) return;
      const next = selectReaderRange(
        drag.base,
        usableOrderRef.current,
        drag.anchorId,
        hoveredId,
        drag.targetChecked,
      );
      drag.currentId = hoveredId;
      drag.next = next;
      setDragSelection(next);
    },
    [resolveUsableLineId],
  );

  const scheduleAutoScroll = useCallback(() => {
    if (autoScrollFrame.current !== null) return;
    const tick = () => {
      autoScrollFrame.current = null;
      const container = scroll.current;
      const y = dragPointerY.current;
      if (!dragRef.current || !container || y === null) return;
      const rect = container.getBoundingClientRect();
      if (rect.height <= 0) return;
      let delta = 0;
      if (y < rect.top + DRAG_AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(1, (rect.top + DRAG_AUTOSCROLL_EDGE_PX - y) / DRAG_AUTOSCROLL_EDGE_PX);
        delta = -Math.max(2, Math.round(ratio * DRAG_AUTOSCROLL_MAX_STEP_PX));
      } else if (y > rect.bottom - DRAG_AUTOSCROLL_EDGE_PX) {
        const ratio = Math.min(1, (y - (rect.bottom - DRAG_AUTOSCROLL_EDGE_PX)) / DRAG_AUTOSCROLL_EDGE_PX);
        delta = Math.max(2, Math.round(ratio * DRAG_AUTOSCROLL_MAX_STEP_PX));
      }
      if (delta !== 0) {
        const before = container.scrollTop;
        container.scrollTop += delta;
        if (container.scrollTop !== before) {
          savedScrollTop.current = container.scrollTop;
          syncScrollEdges(container);
          updateDragTarget(null, y);
          autoScrollFrame.current = window.requestAnimationFrame(tick);
        }
      }
    };
    autoScrollFrame.current = window.requestAnimationFrame(tick);
  }, [updateDragTarget, syncScrollEdges]);

  const finishDragSelection = useCallback(
    (commit: boolean) => {
      stopDragListenersRef.current?.();
      stopDragListenersRef.current = null;
      stopAutoScroll();
      dragPointerY.current = null;
      const drag = dragRef.current;
      dragRef.current = null;
      setIsDraggingSelection(false);
      if (suppressSelectClickTimer.current !== null) {
        window.clearTimeout(suppressSelectClickTimer.current);
      }
      suppressSelectClickTimer.current = window.setTimeout(() => {
        suppressSelectClickTimer.current = null;
        suppressSelectClick.current = false;
      }, 0);
      if (!drag || !commit) {
        setDragSelection(null);
        return;
      }
      anchor.current = drag.currentId;
      const el = scroll.current;
      const atEnd =
        !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD_PX;
      if (drag.next.size > 0 || !atEnd) {
        markUserNavigation();
      } else {
        resumeFollowingRef.current(false);
      }
      const commitId = ++dragCommitVersion.current;
      void readerSelectRef
        .current(drag.next)
        .catch(() => {
          /* The hook shows action errors. */
        })
        .finally(() => {
          if (dragCommitVersion.current === commitId) {
            setDragSelection(null);
          }
        });
    },
    [stopAutoScroll, markUserNavigation],
  );

  const handleListPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLOListElement>) => {
      if (event.button !== 0 || event.isPrimary === false) return;
      const target = event.target as HTMLElement | null;
      const cell = target?.closest<HTMLElement>('[data-action="select-cell"]');
      if (!cell || reader.selecting) return;
      const row = cell.closest<HTMLElement>('[data-line-key]');
      const key = row?.dataset.lineKey;
      if (!key) return;
      const line = lineByKey.get(key);
      if (!line || !canUseMedia(line)) return;

      const base = new Set(reader.selected);
      const targetChecked = !base.has(line.id);
      const order = usableOrderRef.current;
      const anchorId =
        event.shiftKey && anchor.current && order.includes(anchor.current) ? anchor.current : line.id;
      const next = selectReaderRange(base, order, anchorId, line.id, targetChecked);

      if (suppressSelectClickTimer.current !== null) {
        window.clearTimeout(suppressSelectClickTimer.current);
        suppressSelectClickTimer.current = null;
      }
      suppressSelectClick.current = true;
      dragRef.current = {
        base,
        anchorId,
        currentId: line.id,
        targetChecked,
        next,
        startX: event.clientX,
        startY: event.clientY,
        hasMoved: false,
      };
      dragPointerY.current = event.clientY;
      setDragSelection(next);
      setIsDraggingSelection(true);
      markUserNavigation();

      const checkbox = cell.querySelector<HTMLInputElement>('input[data-action="select"]');
      if (checkbox) {
        selectionFocus.current = checkbox;
        checkbox.focus({ preventScroll: true });
      }

      const handlePointerMove = (moveEvent: PointerEvent) => {
        const activeDrag = dragRef.current;
        if (!activeDrag) return;
        if (!activeDrag.hasMoved) {
          if (
            Math.hypot(moveEvent.clientX - activeDrag.startX, moveEvent.clientY - activeDrag.startY) <
            DRAG_MOVE_THRESHOLD_PX
          ) {
            return;
          }
          activeDrag.hasMoved = true;
        }
        dragPointerY.current = moveEvent.clientY;
        updateDragTarget(moveEvent.target, moveEvent.clientY);
        scheduleAutoScroll();
      };
      const handlePointerUp = () => finishDragSelection(true);
      const handlePointerCancel = () => finishDragSelection(false);

      stopDragListenersRef.current?.();
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerCancel);
      window.addEventListener('blur', handlePointerUp);
      stopDragListenersRef.current = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerCancel);
        window.removeEventListener('blur', handlePointerUp);
      };
    },
    [
      reader.selecting,
      reader.selected,
      lineByKey,
      canUseMedia,
      markUserNavigation,
      updateDragTarget,
      scheduleAutoScroll,
      finishDragSelection,
    ],
  );

  const handleListMouseDown = useCallback((event: MouseEvent<HTMLOListElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-action="select-cell"]')) {
      event.preventDefault();
    }
  }, []);

  // Single delegated click handler for all transcript rows (checkboxes + action buttons).
  const handleListClick = useCallback(
    (event: MouseEvent<HTMLOListElement>) => {
      const target = event.target as HTMLElement | null;
      const control = target?.closest<HTMLElement>('[data-action]');
      if (!control) return;
      const act = control.dataset.action;
      if ((act === 'select' || act === 'select-cell') && suppressSelectClick.current) {
        event.preventDefault();
        return;
      }
      const row = control.closest<HTMLElement>('[data-line-key]');
      const key = row?.dataset.lineKey;
      if (!key) return;
      const line = lineByKey.get(key);
      if (!line) return;
      if (act === 'select' && control instanceof HTMLInputElement) {
        if (control.disabled) return;
        selectionFocus.current = control;
        void selectLine(line, control.checked, event.shiftKey);
      } else if (act === 'play') {
        if (canUseMedia(line)) void reader.play(line);
      } else if (
        act === 'translate' ||
        act === 'screenshot' ||
        act === 'saveClip' ||
        act === 'copy'
      ) {
        if ((act === 'screenshot' || act === 'saveClip') && !canUseMedia(line)) return;
        void action(line, act);
      }
    },
    [lineByKey, selectLine, canUseMedia, reader, action],
  );

  // Single delegated mouseup handler for text selection pausing auto-follow.
  const handleListMouseUp = useCallback(
    (event: MouseEvent<HTMLOListElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.reading-text') && window.getSelection()?.toString()) {
        markUserNavigation();
      }
    },
    [markUserNavigation],
  );

  const mediaDisabled = reader.selecting || isDraggingSelection || !selectedLines.length ||
    selectedLines.some(line => !canUseMedia(line));
  function createMedia(lines: ReaderLine[]) {
    void reader.request('createMedia', { ids: lines.map(line => line.id) })
      .then(() => reader.setNotice('reader.requested')).catch(() => {});
  }

  function clearSelection() {
    void reader.select(new Set())
      .then(() => selectionFocus.current?.focus({ preventScroll: true }))
      .catch(() => {});
  }

  function openMenu(event: MouseEvent<HTMLElement>) {
    if (handlesOwnMenu(event) || !(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>('.reading-line');
    const key = row?.closest<HTMLElement>('[data-line-key]')?.dataset.lineKey;
    const line = key && lineByKey.get(key);
    const button = event.target.closest<HTMLElement>('button, input');
    if (row && key && line) {
      const target = menuTarget(event, button ?? row.querySelector<HTMLButtonElement>('[data-action="copy"]')!);
      const text = readerMenuText(event, row, intlLocale(locale));
      setMenu({ target, line: { key, text: line.text, ...text, translated: !!event.target.closest('.reading-translation') } });
    } else {
      setMenu({ target: menuTarget(event, button ?? event.currentTarget) });
    }
  }

  function findText(text?: string) {
    if (text) changeQuery(text);
    setSearchOpen(true);
    search.current?.focus();
    search.current?.select();
  }

  function renderMenu() {
    if (!menu || !presenting) return null;
    const { line: clicked, target } = menu;
    const jumpLatest = (!followEnabled || searching) && !hasSelection && {
      icon: 'bottom', label: t('app.context.jumpLatest'), run: () => {
        changeQuery('');
        resumeFollowing(true);
      },
    };
    if (!clicked) {
      return <ContextMenu target={target} onClose={closeMenu} label={t('reader.title')} groups={[
        [{ icon: 'search', label: t('reader.search'), run: () => findText(),
          shortcut: t(IS_MAC ? 'app.context.findShortcutMac' : 'app.context.findShortcut') },
          searching && { icon: 'close', label: t('reader.clearSearch'), run: () => changeQuery('') },
          !searching && jumpLatest],
        [{ icon: 'layout', label: t(focus ? 'reader.showControls' : 'reader.focus'), run: onToggleFocus },
          fontSize !== DEFAULT_FONT_SIZE && { icon: 'updates', label: t('app.context.resetFont'),
            run: () => setFontSize(DEFAULT_FONT_SIZE) },
          { icon: 'external', label: t('reader.browser'), run: onOpenBrowser }],
      ]} />;
    }

    // Resolve the row against the latest feed, so an expired or revised line cannot run stale actions.
    const { key, selection, word } = clicked;
    const line = lineByKey.get(key);
    if (!line || line.text !== clicked.text) return null;
    const live = canUseMedia(line);
    const checked = live && effectiveSelected.has(line.id);
    const multiple = checked && selectedLines.length > 1;
    const playing = reader.playing === line.id || reader.preparing === line.id;
    const cached = translations[key];
    const translation = cached?.source === line.text && cached.visible ? cached.text : '';
    const context = clicked.translated ? translation : line.text;
    const term = (selection || word).trim();
    const lookup = dictionaryAction(t, word, context);
    const textActions: MenuGroup = [
      ...selectionActions(t, selection, context),
      lookup && { ...lookup, label: t('app.context.lookupWord', { word }) },
      lookup && { icon: 'copy', label: t('app.context.copyWord'), run: () => window.clipboard.writeText(word) },
      !!term && !clicked.translated && { icon: 'search', label: t('reader.search'), run: () => findText(term) },
      jumpLatest,
    ];
    const groups: MenuGroup[] = [
      textActions,
      [{ icon: 'copy', label: rowLabels.copy, run: () => void action(line, 'copy') },
        !!translation && { icon: 'copy', label: t('app.context.copyTranslation'), run: () => window.clipboard.writeText(translation) },
        multiple && { icon: 'copy', label: t('app.context.copyLines', { count: selectedLines.length }),
          run: () => window.clipboard.writeText(selectedLines.map(item => item.text).join('\n')) }],
      [live && { icon: playing ? 'stop' : 'play', label: playing ? rowLabels.stop : rowLabels.replay,
        run: () => void reader.play(line) },
        { icon: 'translate', label: t(translation ? 'app.context.hideTranslation' : 'app.context.translate'),
          disabled: pending === `${key}/translate`, run: () => void action(line, 'translate') }],
      [live && { icon: checked ? 'close' : 'mining', label: t(checked ? 'app.context.deselectLine' : 'app.context.selectLine'),
        disabled: reader.selecting || isDraggingSelection, run: () => void selectLine(line, !checked, false) },
        multiple && { icon: 'close', label: t('reader.clearSelection'), disabled: reader.selecting || isDraggingSelection,
          run: clearSelection },
        live && { icon: 'camera', label: rowLabels.screenshot, disabled: pending === `${key}/screenshot`,
          run: () => void action(line, 'screenshot') },
        live && { icon: 'clip', label: rowLabels.saveClip, disabled: pending === `${key}/saveClip`,
          run: () => void action(line, 'saveClip') },
        live && { icon: 'storage', label: multiple ? t('app.context.createMedia', { count: selectedLines.length }) : t('reader.createMedia'),
          disabled: multiple ? mediaDisabled : reader.selecting || isDraggingSelection,
          run: () => createMedia(multiple ? selectedLines : [line]) }],
    ];
    const game = line.scene || trimmedGameName;
    if (!game) return <ContextMenu target={target} onClose={closeMenu} groups={groups} label={t('sentenceExclusions.lineActions')} />;
    return <SentenceMenu key={key} id="reader-line-menu" target={target} text={line.text} game={game}
      groups={groups} onClose={closeMenu}
      onSaved={removed => reader.setNotice(removed ? 'sentenceExclusions.removed' : 'sentenceExclusions.added')} />;
  }

  const labelError = reader.error.startsWith('reader.') ? t(reader.error) : reader.error;

  return (
    <section
      ref={pane}
      className="reading-pane"
      onContextMenu={openMenu}
      aria-label={t('reader.title')}
      data-jiten-active={jiten.isActive ? 'true' : undefined}
      data-jiten-furigana={jiten.isActive ? jiten.options.furigana : undefined}
      style={{ '--reading-font-size': `${fontSize}px` } as CSSProperties}
      onKeyDown={event => {
        if (event.key === 'Escape' && searchOpen && !event.nativeEvent.isComposing) {
          event.preventDefault();
          setSearchOpen(false);
          changeQuery('');
        }
      }}
    >
      <header className="reading-toolbar">
        <div className="reading-title">
          {hasLinkedGame && (
            <div
              className={`reading-toolbar-stats ${sessionStats && !reader.paused ? 'is-active' : ''}`}
              aria-label={t('reader.sessionStats.ariaLabel')}
              title={sessionTooltip}
            >
              <span className="reading-toolbar-stats-indicator" aria-hidden="true" />
              <span className="reading-toolbar-stats-label">{t('reader.sessionStats.label')}</span>
              <span className="reading-toolbar-dot" aria-hidden="true">·</span>
              <span>
                {t('reader.sessionStats.characters', {
                  count: numberFormat.format(sessionStats?.totalCharacters ?? 0),
                })}
              </span>
              <span className="reading-toolbar-dot" aria-hidden="true">·</span>
              <span>{formatSessionDuration(sessionStats?.activeReadingTime ?? 0)}</span>
              {sessionStats && sessionStats.charsPerHour > 0 && (
                <>
                  <span className="reading-toolbar-dot" aria-hidden="true">·</span>
                  <span>
                    {t('reader.sessionStats.charsPerHour', {
                      count: numberFormat.format(sessionStats.charsPerHour),
                    })}
                  </span>
                </>
              )}
              {sessionStats && sessionStats.cardsMined > 0 && (
                <>
                  <span className="reading-toolbar-dot" aria-hidden="true">·</span>
                  <span>
                    {t(
                      sessionStats.cardsMined === 1
                        ? 'reader.sessionStats.cardMinedOne'
                        : 'reader.sessionStats.cardsMined',
                      { count: numberFormat.format(sessionStats.cardsMined) },
                    )}
                  </span>
                </>
              )}
            </div>
          )}
        </div>
        <div className="reading-tools">
          <label className="reading-scan-modifier">
            <select
              aria-label={t('reader.lookupModifier')}
              value={scanModifier}
              onChange={event => setScanModifier(normalizeScanModifier(event.target.value))}
            >
              <option value="shift">{t('reader.modifier.shift')}</option>
              <option value="ctrl">{t('reader.modifier.ctrl')}</option>
              <option value="alt">{t('reader.modifier.alt')}</option>
              {IS_MAC && <option value="meta">{t('reader.modifier.meta')}</option>}
              <option value="none">{t('reader.modifier.none')}</option>
            </select>
            <span>
              {t(
                scanModifier === 'none'
                  ? 'reader.lookupHintHoverOnly'
                  : 'reader.lookupHintWithModifier',
              )}
            </span>
          </label>
          <span className="reading-tools-divider" aria-hidden="true" />
          <button
            type="button"
            onClick={() => {
              if (searchOpen) changeQuery('');
              setSearchOpen(!searchOpen);
            }}
            aria-label={t('reader.search')}
            aria-pressed={searchOpen}
          >
            <Icon name="search" />
          </button>
          <div className="reading-font-group">
            <button
              type="button"
              onClick={() => stepFontSize(-1)}
              disabled={fontSize <= MIN_FONT_SIZE}
              aria-label={t('reader.smaller')}
            >
              {t('reader.smallerSymbol')}
            </button>
            <button
              type="button"
              onClick={() => stepFontSize(1)}
              disabled={fontSize >= MAX_FONT_SIZE}
              aria-label={t('reader.larger')}
            >
              {t('reader.largerSymbol')}
            </button>
          </div>
          <span className="reading-tools-divider" aria-hidden="true" />
          <div className="reading-jiten-wrap" ref={jitenWrapRef}>
            <button
              type="button"
              className={`reading-jiten-trigger ${jiten.isActive ? 'is-jiten-active' : ''} ${jiten.options.enabled && !jiten.isActive ? 'is-jiten-pending' : ''}`}
              onClick={() => setJitenMenuOpen(open => !open)}
              aria-haspopup="dialog"
              aria-expanded={jitenMenuOpen}
              aria-pressed={jiten.options.enabled}
              aria-label={t('reader.jiten.title')}
            >
              <Icon name="jiten" />
              <span>{t('reader.jiten.buttonLabel')}</span>
              {jiten.options.enabled && (
                <span className="reading-jiten-dot" aria-hidden="true" />
              )}
            </button>
            {jitenMenuOpen && (
              <div
                className="reading-jiten-popover"
                role="dialog"
                aria-label={t('reader.jiten.title')}
              >
                <div className="reading-jiten-header">
                  <label className="reading-jiten-toggle reading-jiten-toggle--master">
                    <span>{t('reader.jiten.enable')}</span>
                    <input
                      type="checkbox"
                      checked={jiten.options.enabled}
                      onChange={event =>
                        jiten.updateOptions({ enabled: event.target.checked })
                      }
                    />
                  </label>
                </div>
                {jiten.options.enabled && jiten.status !== 'ready' && (
                  <div
                    className={`reading-jiten-status ${jiten.status === 'attaching' ? 'is-info' : 'is-warning'}`}
                    role="status"
                  >
                    <span>
                      {jiten.status === 'attaching'
                        ? t('reader.jiten.statusAttaching')
                        : jiten.status === 'missing-key'
                          ? t('reader.jiten.statusMissingKey')
                          : jiten.status === 'paused'
                            ? t('reader.jiten.statusPaused')
                            : jiten.error || t('reader.jiten.statusUnavailable')}
                    </span>
                  </div>
                )}
                <div className="reading-jiten-options">
                  <label className="reading-jiten-select-row">
                    <span>{t('reader.jiten.furiganaLabel')}</span>
                    <select
                      aria-label={t('reader.jiten.furiganaLabel')}
                      value={jiten.options.furigana}
                      onChange={event =>
                        jiten.updateOptions({
                          furigana: normalizeFuriganaMode(event.target.value),
                        })
                      }
                    >
                      <option value="default">{t('reader.jiten.furiganaDefault')}</option>
                      <option value="off">{t('reader.jiten.furiganaOff')}</option>
                      <option value="hover">{t('reader.jiten.furiganaHover')}</option>
                    </select>
                  </label>
                  <label className="reading-jiten-toggle">
                    <span className="reading-jiten-toggle-copy">
                      <span>{t('reader.jiten.hoverPopup')}</span>
                      <small>{t('reader.jiten.hoverPopupHint')}</small>
                    </span>
                    <input
                      type="checkbox"
                      checked={jiten.options.hoverPopup}
                      onChange={event =>
                        jiten.updateOptions({ hoverPopup: event.target.checked })
                      }
                    />
                  </label>
                  <label className="reading-jiten-toggle">
                    <span className="reading-jiten-toggle-copy">
                      <span>{t('reader.jiten.statusBar')}</span>
                      <small>{t('reader.jiten.statusBarHint')}</small>
                    </span>
                    <input
                      type="checkbox"
                      checked={jiten.options.statusBar}
                      onChange={event =>
                        jiten.updateOptions({ statusBar: event.target.checked })
                      }
                    />
                  </label>
                  <label className="reading-jiten-toggle">
                    <span className="reading-jiten-toggle-copy">
                      <span>{t('reader.jiten.highlightHistory')}</span>
                      <small>{t('reader.jiten.highlightHistoryHint')}</small>
                    </span>
                    <input
                      type="checkbox"
                      checked={jiten.options.highlightHistory}
                      onChange={event =>
                        jiten.updateOptions({ highlightHistory: event.target.checked })
                      }
                    />
                  </label>
                </div>
                <div className="reading-jiten-footer">
                  <button
                    type="button"
                    className="reading-jiten-settings-btn"
                    onClick={() => {
                      setJitenMenuOpen(false);
                      jiten.openJitenSettings();
                    }}
                  >
                    <Icon name="settings" />
                    <span>{t('reader.jiten.openSettings')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
          <span className="reading-tools-divider" aria-hidden="true" />
          <button
            type="button"
            onClick={onToggleFocus}
            aria-pressed={focus}
            aria-label={t(focus ? 'reader.showControls' : 'reader.focus')}
          >
            <Icon name="focus" />
          </button>
          <button
            type="button"
            onClick={onOpenBrowser}
            aria-label={t('reader.browser')}
          >
            <Icon name="external" />
          </button>
        </div>
      </header>
      {searchOpen && (
        <div className="reading-search">
          <Icon name="search" />
          <input
            ref={search}
            type="search"
            value={query}
            onChange={event => changeQuery(event.target.value)}
            placeholder={t('reader.search')}
            aria-label={t('reader.search')}
          />
          {query.trim() && (
            <span className="reading-search-count">{filtered.length}</span>
          )}
          <button
            type="button"
            onClick={() => {
              setSearchOpen(false);
              changeQuery('');
            }}
            aria-label={t('reader.close')}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      {reader.paused && (
        <div className="reading-notice reading-paused">
          <span role={reader.resumeState === 'failed' ? 'alert' : 'status'}>
            {t(reader.resumeState === 'failed' ? 'reader.resumeFailed' : 'reader.intakePaused')}
          </span>
          <button type="button" disabled={reader.resumeState === 'pending'} onClick={reader.resumeIntake}>
            {t('reader.resume')}
          </button>
        </div>
      )}
      {reader.error && (
        <div className="reading-error" role="alert">
          <span>{labelError}</span>
          <button type="button" onClick={() => reader.setError('')} aria-label={t('reader.dismiss')}>
            <Icon name="close" />
          </button>
        </div>
      )}
      <div className="reading-transcript-wrap" ref={transcriptWrap}>
      <div
        className="reading-transcript"
        ref={scroll}
        onWheel={event => {
          if (event.ctrlKey) return;
          if (event.deltaY < 0 && event.currentTarget.scrollTop === 0) {
            triggerLoadOlder();
          }
          if (!followingRef.current && event.deltaY !== 0) {
            markUserNavigation();
          }
        }}
        onScroll={event => {
          if (!presenting) return;
          const element = event.currentTarget;
          const prev = lastViewport.current;
          const resizedWhileFollowing =
            followingRef.current &&
            prev.height > 0 &&
            (element.clientHeight !== prev.height || element.scrollHeight !== prev.scrollHeight);
          lastViewport.current = {
            height: element.clientHeight,
            scrollHeight: element.scrollHeight,
          };
          if (resizedWhileFollowing) {
            element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
            savedScrollTop.current = element.scrollTop;
            syncScrollEdges(element);
            return;
          }
          const scrollMoved = Math.abs(element.scrollTop - savedScrollTop.current) > 1;
          savedScrollTop.current = element.scrollTop;
          syncScrollEdges(element);
          const atEnd =
            element.scrollHeight - element.scrollTop - element.clientHeight <
            BOTTOM_FOLLOW_THRESHOLD_PX;
          if (!atEnd && element.scrollTop <= TOP_LOAD_THRESHOLD_PX && (reader.hasMore || firstVisible > 0)) {
            triggerLoadOlder();
            return;
          }
          if (!atEnd) {
            if (query.trim() && searchStart === null) setSearchStart(firstVisible);
            if (followingRef.current || scrollMoved) {
              markUserNavigation();
            }
          } else if (!effectiveSelected.size && !dragRef.current) {
            resumeFollowing(reader.lines.length > READER_FOLLOW_TRIM_THRESHOLD);
          } else if (scrollMoved) {
            markUserNavigation();
          }
        }}
      >
        {presenting && (reader.loadingMore || reader.hasMore) && filtered.length > 0 && (
          <div className="reading-history-banner">
            {reader.loadingMore ? (
              <span role="status">{t('reader.loadingOlder')}</span>
            ) : (
              <button type="button" className="reading-load-older" onClick={triggerLoadOlder}>
                {t('reader.loadOlder')}
              </button>
            )}
          </div>
        )}
        {!filtered.length && !reader.loadingInitial && (
          <div className="reading-empty">
            <span className="reading-empty-icon" aria-hidden="true">
              <Icon name="book" />
            </span>
            <h3>
              {t(
                !hasLinkedGame
                  ? 'reader.selectGameTitle'
                  : query
                    ? 'reader.noMatches'
                    : 'reader.emptyTitle',
              )}
            </h3>
            <p>
              {!hasLinkedGame
                ? t('reader.selectGameHint')
                : query
                  ? t('reader.noMatchesHint')
                  : reader.paused
                    ? t('reader.emptyPaused')
                    : emptyHint ?? t('reader.emptyHint')}
            </p>
            {hasLinkedGame && query.trim() ? (
              <button type="button" className="reading-empty-action"
                onClick={() => { changeQuery(''); search.current?.focus(); }}>
                {t('reader.clearSearch')}
              </button>
            ) : onEmptyAction && (!reader.paused || !hasLinkedGame) && (
              <button type="button" className="reading-empty-action" onClick={onEmptyAction}>
                {t(hasLinkedGame ? 'reader.checkCapture' : 'home.workspace.chooseGame')}
              </button>
            )}
          </div>
        )}
        <ol
          ref={listRef}
          className={`reading-lines ${effectiveSelected.size > 0 ? 'has-selection' : ''} ${isDraggingSelection ? 'is-drag-selecting' : ''}`}
          onPointerDown={handleListPointerDown}
          onMouseDown={handleListMouseDown}
          onClick={handleListClick}
          onMouseUp={handleListMouseUp}
        >
          {presenting &&
            (() => {
              const currentSessionLabel = t('reader.currentSession');
              const previousSessionLabel = t('reader.previousSession');
              const historyOnlyShortLabel = t('reader.historyOnlyShort');
              return visibleLines.map((line, index) => {
                const key = readerLineKey(line);
                const usable = canUseMedia(line);
                const checked =
                  Boolean(reader.sessionId) &&
                  line.sessionId === reader.sessionId &&
                  effectiveSelected.has(line.id);
                const translation = translations[key];
                const translationText =
                  translation?.source === line.text && translation.visible ? translation.text : null;
                const isCurrentSession =
                  Boolean(reader.sessionId) && line.sessionId === reader.sessionId;
                const sessionChanged = !index || visibleLines[index - 1].sessionId !== line.sessionId;
                const sceneDiffers = Boolean(line.scene && line.scene !== trimmedGameName);
                // Keep single live sessions clean; show dividers for previous-session history or transitions.
                const showSession = sessionChanged && (!isCurrentSession || index > 0 || sceneDiffers);
                const sessionStateLabel = isCurrentSession
                  ? currentSessionLabel
                  : previousSessionLabel;
                const dividerLabel = showSession
                  ? [
                      sceneDiffers ? line.scene : '',
                      sessionStateLabel,
                      !isCurrentSession ? historyOnlyShortLabel : '',
                    ].filter(Boolean).join(' · ')
                  : '';
                const timeText = formatCapturedTime(line.capturedAt);
                const pendingAction =
                  pending && pending.startsWith(`${key}/`) ? pending.slice(key.length + 1) : null;
                return (
                  <ReadingLineRow
                    key={key}
                    lineKey={key}
                    line={line}
                    menuOpen={menu?.line?.key === key}
                    checked={checked}
                    usable={usable}
                    isLatest={usable && index === visibleLines.length - 1}
                    selecting={reader.selecting}
                    isPlaying={reader.playing === line.id}
                    isPreparing={reader.preparing === line.id}
                    pendingAction={pendingAction}
                    translationText={translationText}
                    timeText={timeText}
                    showSession={showSession}
                    sessionDividerLabel={dividerLabel}
                    isHistorySession={!isCurrentSession}
                    scanModifier={scanModifier}
                    highlightQuery={highlightQuery}
                    jitenEnabled={
                      jiten.isActive && (jiten.options.highlightHistory || isCurrentSession)
                    }
                    labels={rowLabels}
                  />
                );
              });
            })()}
        </ol>
      </div>
      </div>
      {hasSelection && (
        <div className="reading-selection">
          <span className="reading-selection-copy" aria-live="polite">
            {t(effectiveSelected.size === 1 ? 'reader.selectedOne' : 'reader.selected', {
              count: effectiveSelected.size,
            })}
          </span>
          <div className="reading-selection-actions">
            <button
              type="button"
              disabled={reader.selecting || isDraggingSelection}
              onClick={clearSelection}
            >
              {t('reader.clearSelection')}
            </button>
            <button
              type="button"
              title={t('reader.createMediaTooltip')}
              disabled={mediaDisabled}
              onClick={() => createMedia(selectedLines)}
            >
              <Icon name="clip" />
              {t('reader.createMedia')}
            </button>
          </div>
        </div>
      )}
      {reader.notice && (
        <div className="reading-notice" role="status">
          <span>{t(reader.notice, { game: trimmedGameName })}</span>
          <button type="button" onClick={() => reader.setNotice('')} aria-label={t('reader.dismiss')}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {renderMenu()}
    </section>
  );
});
