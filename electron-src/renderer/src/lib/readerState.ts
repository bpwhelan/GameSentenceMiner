import type {
  ReaderHistoryCursor,
  ReaderHistoryLine,
  ReaderLine,
  ReaderScanModifier,
  ReaderSessionStats,
  ReaderState,
} from '../../../shared/reader';
import { matchesJapaneseSearch, parseJapaneseQuery, type ParsedJapaneseQuery } from './japaneseSearch';

export const READER_PAGE_SIZE = 40;
export const READER_FOLLOW_TRIM_THRESHOLD = 50;
export const READER_FOLLOW_IDLE_RESUME_MS = 4000;
export const READER_LIVE_SNAPSHOT_LIMIT = 50;
export const READER_OVERFLOW_LIMIT = 200;
export const READER_HISTORY_LIMIT = 1000;
export const READER_HISTORY_CHARACTER_LIMIT = 1_000_000;

export const emptyReaderState = (): ReaderState => ({ sessionId: '', lines: [] });
export const readerLineKey = (line: ReaderLine): string => `${line.sessionId}/${line.id}`;

const VALID_SCAN_MODIFIERS = new Set<ReaderScanModifier>(['shift', 'ctrl', 'alt', 'meta', 'none']);

export function normalizeScanModifier(value: unknown): ReaderScanModifier {
  return typeof value === 'string' && VALID_SCAN_MODIFIERS.has(value as ReaderScanModifier)
    ? (value as ReaderScanModifier)
    : 'shift';
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const text = (value: unknown, max = 100000): string =>
  typeof value === 'string' ? value.slice(0, max) : '';
const number = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback;

function lineTimestamp(line: ReaderLine): number {
  if (typeof line.timestamp === 'number' && Number.isFinite(line.timestamp) && line.timestamp > 0) {
    return line.timestamp;
  }
  if (line.capturedAt) {
    const ms = Date.parse(line.capturedAt);
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  }
  return 0;
}

function boundHistory(lines: ReaderLine[], maxLines = READER_HISTORY_LIMIT): ReaderLine[] {
  let characters = 0;
  let start = lines.length;
  while (start > 0 && lines.length - start < maxLines) {
    const line = lines[start - 1];
    const size =
      line.text.length +
      line.id.length +
      line.sessionId.length +
      line.scene.length +
      line.source.length +
      line.capturedAt.length;
    if (characters + size > READER_HISTORY_CHARACTER_LIMIT) break;
    characters += size;
    start--;
  }
  return start ? lines.slice(start) : lines;
}

function readLine(value: unknown, sessionId = ''): ReaderLine | null {
  const raw = record(value);
  if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.text !== 'string') return null;
  const capturedAt = text(raw.captured_at || raw.capturedAt, 100);
  const parsedMs = capturedAt ? Date.parse(capturedAt) : NaN;
  const timestamp =
    typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : Number.isFinite(parsedMs)
        ? parsedMs / 1000
        : undefined;
  const rowid =
    typeof raw.rowid === 'number' && Number.isSafeInteger(raw.rowid) ? raw.rowid : undefined;
  const translation = typeof raw.translation === 'string' && raw.translation ? raw.translation : undefined;
  const reading = typeof raw.reading === 'string' && raw.reading ? raw.reading : undefined;
  return {
    id: text(raw.id, 500),
    sessionId: text(raw.session_id || raw.sessionId || sessionId, 500),
    text: text(raw.text),
    sequence: number(raw.stream_sequence ?? raw.sequence),
    revision: number(raw.revision, 1),
    state: raw.state === 'expired' ? 'expired' : raw.state === 'frozen' ? 'frozen' : 'provisional',
    source: text(raw.source_display_name || raw.source, 100),
    scene: text(raw.scene, 500),
    capturedAt,
    excludedFromStats: Boolean(raw.excluded_from_stats ?? raw.excludedFromStats),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(rowid !== undefined ? { rowid } : {}),
    ...(translation !== undefined ? { translation } : {}),
    ...(reading !== undefined ? { reading } : {}),
  };
}

export function historyLineToReaderLine(item: ReaderHistoryLine): ReaderLine {
  return {
    id: text(item.id, 500),
    sessionId: '',
    text: text(item.text),
    sequence: 0,
    revision: 1,
    state: 'expired',
    source: '',
    scene: text(item.scene, 500),
    capturedAt: text(item.capturedAt, 100),
    excludedFromStats: false,
    timestamp: Number.isFinite(item.timestamp) ? item.timestamp : 0,
    rowid: item.rowid,
    ...(item.translation ? { translation: item.translation } : {}),
    ...(item.reading ? { reading: item.reading } : {}),
  };
}

export function restoreReaderState(serialized: string | null): ReaderState {
  try {
    const raw = record(JSON.parse(serialized || 'null'));
    if (!raw || !Array.isArray(raw.lines)) return emptyReaderState();
    return {
      sessionId: '',
      lines: boundHistory(
        raw.lines
          .slice(-READER_HISTORY_LIMIT)
          .map(item => readLine(item))
          .filter((item): item is ReaderLine => Boolean(item))
          .map(item => ({ ...item, state: 'expired' })),
      ),
    };
  } catch {
    return emptyReaderState();
  }
}

export function matchesReaderScene(lineScene: string, activeGame: string | undefined): boolean {
  if (activeGame === undefined) return true;
  const target = activeGame.trim();
  if (!target) return false;
  return lineScene === target || lineScene.trim() === target;
}

export function matchesReaderQuery(
  lineText: string,
  query: string | ParsedJapaneseQuery,
  lineReading?: string,
): boolean {
  return matchesJapaneseSearch(lineText, query, lineReading);
}

// Incoming lines are fresh objects from readLine. Keep existing rows by reference
// when a repeated snapshot or update has no visible or playback metadata changes.
function mergeLiveLine(item: ReaderLine, current?: ReaderLine, db?: ReaderLine): ReaderLine {
  if (current && item.revision < current.revision) return current;
  if (db?.rowid !== undefined && item.rowid === undefined) item.rowid = db.rowid;
  if (db?.translation && !item.translation) item.translation = db.translation;
  if (!item.reading) {
    if (db?.reading && db.text === item.text) item.reading = db.reading;
    else if (current?.reading && current.text === item.text) item.reading = current.reading;
  }
  if (
    current &&
    current.revision === item.revision &&
    current.state === item.state &&
    current.id === item.id &&
    current.sessionId === item.sessionId &&
    current.text === item.text &&
    current.sequence === item.sequence &&
    current.source === item.source &&
    current.scene === item.scene &&
    current.capturedAt === item.capturedAt &&
    current.excludedFromStats === item.excludedFromStats &&
    current.timestamp === item.timestamp &&
    current.rowid === item.rowid &&
    current.translation === item.translation &&
    current.reading === item.reading
  ) return current;
  return item;
}

// Most events edit one row or refresh the current end of the ordered history.
// Keep the general merge for session transitions, DB upgrades and reordering.
function applyOrderedLines(
  previous: ReaderState,
  incoming: ReaderLine[],
  sceneFilter: string | undefined,
  snapshotSequence?: number,
): ReaderState | undefined {
  const { sessionId, lines } = previous;
  const scene = sceneFilter?.trim();
  const item = incoming[0];
  let start = -1;
  let snapshotIds: Set<string> | undefined;
  if (snapshotSequence !== undefined) {
    start = lines.length - incoming.length;
    if (start < 0) return;
    snapshotIds = new Set();
    for (let i = 0; i < incoming.length; i++) {
      const row = lines[start + i];
      const update = incoming[i];
      if (
        row.sessionId !== sessionId || update.sessionId !== sessionId ||
        row.id !== update.id || row.sequence !== update.sequence || snapshotIds.has(row.id)
      ) return;
      snapshotIds.add(row.id);
    }
  }

  let next = lines;
  let sequence = -1;
  for (let i = 0; i < lines.length; i++) {
    const row = lines[i];
    if (scene !== undefined && (!scene || (row.scene !== scene && row.scene.trim() !== scene))) return;
    if (row.sessionId !== sessionId) {
      if (sequence >= 0 || row.state !== 'expired') return;
      if (!row.sessionId && (snapshotIds ? snapshotIds.has(row.id) : row.id === item.id)) return;
      continue;
    }
    if (row.sequence < sequence) return;
    sequence = row.sequence;
    if (snapshotSequence !== undefined) {
      if (i >= start) continue;
      if (snapshotIds?.has(row.id)) return;
      if (row.state === 'expired' || row.sequence > snapshotSequence) continue;
      if (next === lines) next = lines.slice();
      next[i] = { ...row, state: 'expired' };
    } else if (row.id === item.id) {
      if (start >= 0 || row.sequence !== item.sequence) return;
      start = i;
    }
  }
  if (start < 0) {
    if (item.sequence < sequence) return;
    return { sessionId, lines: lines.concat(item) };
  }
  for (let i = 0; i < incoming.length; i++) {
    const row = lines[start + i];
    const merged = mergeLiveLine(incoming[i], row);
    if (merged === row) continue;
    if (next === lines) next = lines.slice();
    next[start + i] = merged;
  }
  if (snapshotIds) next = boundHistory(next);
  return next === lines ? previous : { sessionId, lines: next };
}

export function applyReaderEvent(
  previous: ReaderState,
  value: unknown,
  sceneFilter?: string,
  searchQuery = '',
): ReaderState {
  const message = record(value);
  if (!message) return previous;
  const snapshot = message.event === 'text_v2_snapshot';
  if (
    !snapshot &&
    !['text_v2_append', 'text_v2_update', 'text_v2_freeze', 'text_v2_expire'].includes(
      String(message.event),
    )
  ) {
    return previous;
  }

  const messageSession = text(message.session_id);
  const rawIncoming: ReaderLine[] = [];
  let maxSequence = 0;
  if (snapshot) {
    const rows = Array.isArray(message.lines) ? message.lines : [];
    for (let i = Math.max(0, rows.length - READER_HISTORY_LIMIT); i < rows.length; i++) {
      const row = readLine(rows[i], messageSession);
      if (row) {
        rawIncoming.push(row);
        maxSequence = Math.max(maxSequence, row.sequence);
      }
    }
  } else {
    const row = readLine(message.data, messageSession);
    if (row) rawIncoming.push(row);
  }

  const sessionId = messageSession || rawIncoming[0]?.sessionId || previous.sessionId;
  const query = searchQuery ? parseJapaneseQuery(searchQuery) : undefined;
  let knownReadings: Map<string, ReaderLine> | undefined;
  if (query?.readingHiragana && rawIncoming.some(line => !line.reading)) {
    knownReadings = new Map();
    for (const existing of previous.lines) {
      if (existing.reading) knownReadings.set(existing.id, existing);
    }
  }
  const incoming = rawIncoming.filter(item => {
    if (!matchesReaderScene(item.scene, sceneFilter)) return false;
    if (!query?.raw) return true;
    const known = knownReadings?.get(item.id);
    const effectiveReading =
      item.reading ?? (known && known.text === item.text ? known.reading : undefined);
    return matchesReaderQuery(item.text, query, effectiveReading);
  });

  const snapshotSequence = number(message.snapshot_sequence, maxSequence);
  if (
    (!snapshot || !searchQuery) &&
    sessionId && sessionId === previous.sessionId && incoming[0]?.sessionId === sessionId
  ) {
    const next = applyOrderedLines(previous, incoming, sceneFilter, snapshot ? snapshotSequence : undefined);
    if (next) return next;
  }

  // If this is a single-line event that doesn't belong to the linked game (or query)
  // and isn't already tracked in our view, avoid rebuilding state at all.
  if (!snapshot && incoming.length === 0) {
    const rawFirst = rawIncoming[0];
    if (!rawFirst || !previous.lines.some(item => item.id === rawFirst.id)) {
      return sessionId === previous.sessionId ? previous : { ...previous, sessionId };
    }
  }

  const snapshotIds = snapshot ? new Set(incoming.map(readerLineKey)) : undefined;

  const lines = new Map<string, ReaderLine>();
  const dbIdToKey = new Map<string, string>();

  for (const item of previous.lines) {
    if (!matchesReaderScene(item.scene, sceneFilter)) continue;
    const key = readerLineKey(item);
    const expired =
      item.sessionId !== sessionId ||
      (snapshotIds &&
        item.sequence <= snapshotSequence &&
        !snapshotIds.has(key));
    lines.set(key, expired && item.state !== 'expired' ? { ...item, state: 'expired' } : item);
    if (!item.sessionId) dbIdToKey.set(item.id, key);
  }

  // If an update changed text so it no longer matches an active search query, drop it.
  if (!snapshot && incoming.length === 0 && rawIncoming[0]) {
    const removedKey = readerLineKey(rawIncoming[0]);
    lines.delete(removedKey);
  }

  for (const item of incoming) {
    const key = readerLineKey(item);
    // If a DB history row with the same line ID already exists, upgrade it in-place
    // so live playback/selection metadata is preserved without duplicating the row.
    const dbKey = dbIdToKey.get(item.id);
    const db = dbKey && dbKey !== key ? lines.get(dbKey) : undefined;
    if (dbKey && dbKey !== key) {
      lines.delete(dbKey);
      dbIdToKey.delete(item.id);
    }
    lines.set(key, mergeLiveLine(item, lines.get(key), db));
  }

  const combined: ReaderLine[] = [];
  const current: ReaderLine[] = [];
  for (const item of lines.values()) {
    (item.sessionId === sessionId ? current : combined).push(item);
  }
  current.sort((a, b) => a.sequence - b.sequence);
  for (const item of current) combined.push(item);
  const next = snapshot && !searchQuery ? boundHistory(combined) : combined;
  if (
    previous.sessionId === sessionId &&
    previous.lines.length === next.length &&
    next.every((item, index) => item === previous.lines[index])
  ) return previous;
  return { sessionId, lines: next };
}

export function mergeHistoryPage(
  previous: ReaderState,
  historyLines: readonly ReaderHistoryLine[],
): ReaderState {
  if (!historyLines.length) return previous;
  const existingById = new Map(previous.lines.map(line => [line.id, line]));
  const prepended: ReaderLine[] = [];
  let updatedExisting = false;
  const translationPatches = new Map<
    string,
    { translation?: string; rowid?: number; reading?: string }
  >();

  for (const item of historyLines) {
    const existing = existingById.get(item.id);
    if (existing) {
      const canPatchReading = Boolean(item.reading && !existing.reading && existing.text === item.text);
      if (
        (item.translation && !existing.translation) ||
        (existing.rowid === undefined && Number.isSafeInteger(item.rowid)) ||
        canPatchReading
      ) {
        translationPatches.set(item.id, {
          translation: item.translation || existing.translation,
          rowid: existing.rowid ?? item.rowid,
          reading: canPatchReading ? item.reading : existing.reading,
        });
        updatedExisting = true;
      }
      continue;
    }
    prepended.push(historyLineToReaderLine(item));
  }

  if (!prepended.length && !updatedExisting) return previous;

  const existingLines = updatedExisting
    ? previous.lines.map(line => {
        const patch = translationPatches.get(line.id);
        return patch ? { ...line, ...patch } : line;
      })
    : previous.lines;

  return {
    sessionId: previous.sessionId,
    lines: [...prepended, ...existingLines],
  };
}

export function trimLinesToLatest(
  lines: ReaderLine[],
  keepCount = READER_PAGE_SIZE,
): {
  kept: ReaderLine[];
  droppedDbCursor: ReaderHistoryCursor | null;
  droppedLiveOnly: ReaderLine[];
} {
  if (lines.length <= keepCount) {
    return { kept: lines, droppedDbCursor: null, droppedLiveOnly: [] };
  }
  const split = lines.length - keepCount;
  const dropped = lines.slice(0, split);
  const kept = lines.slice(split);

  // Build an exact DB cursor just after the newest dropped DB-backed line so the
  // next scroll-up page fetches that line and everything older without gaps/dupes.
  let droppedDbCursor: ReaderHistoryCursor | null = null;
  for (let i = dropped.length - 1; i >= 0; i--) {
    const candidate = dropped[i];
    if (candidate.rowid !== undefined) {
      droppedDbCursor = {
        beforeTimestamp: lineTimestamp(candidate),
        beforeRowid: candidate.rowid + 1,
      };
      break;
    }
  }
  if (!droppedDbCursor && kept.length > 0) {
    const oldestKept = kept[0];
    if (oldestKept.rowid !== undefined) {
      droppedDbCursor = {
        beforeTimestamp: lineTimestamp(oldestKept),
        beforeRowid: oldestKept.rowid,
      };
    }
  }

  const droppedLiveOnly = dropped.filter(line => line.rowid === undefined);
  return { kept, droppedDbCursor, droppedLiveOnly };
}

export function countCodePoints(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

export function selectReaderRange(
  initial: ReadonlySet<string>,
  order: readonly string[],
  anchor: string,
  end: string,
  checked: boolean,
): Set<string> {
  const selected = new Set(initial);
  const first = order.indexOf(anchor);
  const last = order.indexOf(end);
  if (first < 0 || last < 0) return selected;
  for (const id of order.slice(Math.min(first, last), Math.max(first, last) + 1)) {
    checked ? selected.add(id) : selected.delete(id);
  }
  return selected;
}

const nonNegativeNumber = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
};

const nullableTimestamp = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

export function parseReaderSessionStats(raw: unknown): ReaderSessionStats | null {
  const data = record(raw);
  if (!data) return null;
  const values = record(data.values) ?? data;
  return {
    gameName: text(data.game_name ?? data.gameName, 500),
    sessionActive: Boolean(data.session_active ?? data.sessionActive),
    sessionStartTime: nullableTimestamp(data.session_start_time ?? data.sessionStartTime),
    lastLineTime: nullableTimestamp(data.last_line_time ?? data.lastLineTime),
    totalCharacters: Math.round(nonNegativeNumber(values.total_characters ?? values.totalCharacters)),
    charsPerHour: Math.round(nonNegativeNumber(values.chars_per_hour ?? values.charsPerHour)),
    activeReadingTime: nonNegativeNumber(values.active_reading_time ?? values.activeReadingTime),
    rawReadingTime: nonNegativeNumber(values.raw_reading_time ?? values.rawReadingTime),
    cardsMined: Math.round(nonNegativeNumber(values.cards_mined ?? values.cardsMined)),
  };
}

export function sameReaderSessionStats(
  a: ReaderSessionStats | null,
  b: ReaderSessionStats | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.gameName === b.gameName &&
    a.sessionActive === b.sessionActive &&
    a.sessionStartTime === b.sessionStartTime &&
    a.lastLineTime === b.lastLineTime &&
    a.totalCharacters === b.totalCharacters &&
    a.charsPerHour === b.charsPerHour &&
    a.activeReadingTime === b.activeReadingTime &&
    a.rawReadingTime === b.rawReadingTime &&
    a.cardsMined === b.cardsMined
  );
}

export function formatSessionDuration(seconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}
