/**
 * Lightweight stale-while-revalidate snapshot cache and hover-prefetch helper
 * for the desktop Stats view. Keeps first-open paint near-instant without any
 * background polling or hidden iframes.
 */
import {
  fetchStatsJson,
  type GameMetadata,
  type GameStatsResponse,
  type LibraryGame,
  type LibraryResponse,
  type TodaySession,
  type TodayStatsResponse,
} from "./statsApi";
import { isDateKey, type DayTotals } from "./statsData";

const STORAGE_KEY = "gsm.stats.nativeSnapshot.v1";
const MAX_CACHED_IMAGE_CHARS = 48 * 1024;
const PREFETCH_TTL_MS = 10_000;

export interface SlimBreakdownDashboard {
  totalCharsPerGame?: { labels?: string[]; totals?: number[] };
  readingTimePerGame?: { labels?: string[]; totals?: number[] };
  hourlyActivityData?: number[];
}

export interface BreakdownState {
  key: string;
  dashboard: unknown;
}

export interface OverviewData {
  days: DayTotals;
  today: TodayStatsResponse | null;
  library: LibraryResponse | null;
  gameId: string | null;
  isLive: boolean;
  game: GameStatsResponse | null;
  todayKey: string;
}

interface StoredSnapshot {
  version: 1;
  base: string;
  todayKey: string;
  days: Array<[string, number, number]>;
  today: TodayStatsResponse | null;
  library: LibraryResponse | null;
  gameId: string | null;
  isLive: boolean;
  game: GameStatsResponse | null;
  breakdown: { key: string; dashboard: SlimBreakdownDashboard } | null;
}

function slimImage(image: string | undefined): string | undefined {
  if (typeof image !== "string" || !image) return undefined;
  return image.length <= MAX_CACHED_IMAGE_CHARS ? image : undefined;
}

function slimGameMetadata(meta: GameMetadata | null | undefined): GameMetadata | undefined {
  if (!meta) return undefined;
  return {
    id: meta.id,
    game_id: meta.game_id,
    title_original: meta.title_original,
    title_romaji: meta.title_romaji,
    title_english: meta.title_english,
    type: meta.type,
    description: meta.description,
    image: slimImage(meta.image),
    genres: meta.genres,
    tags: meta.tags,
    links: meta.links,
    completed: meta.completed,
    status: meta.status,
    character_count: meta.character_count,
    obs_scene_name: meta.obs_scene_name,
  };
}

function slimToday(today: TodayStatsResponse | null): TodayStatsResponse | null {
  if (!today) return null;
  const sessions: TodaySession[] | undefined = today.sessions?.map((session) => ({
    startTime: session.startTime,
    endTime: session.endTime,
    gameName: session.gameName,
    gameId: session.gameId,
    gameMetadata: session.gameMetadata
      ? {
          id: session.gameMetadata.id,
          game_id: session.gameMetadata.game_id,
          title_original: session.gameMetadata.title_original,
          title_romaji: session.gameMetadata.title_romaji,
          title_english: session.gameMetadata.title_english,
          obs_scene_name: session.gameMetadata.obs_scene_name,
        }
      : session.gameMetadata,
    totalChars: session.totalChars,
    totalSeconds: session.totalSeconds,
    charsPerHour: session.charsPerHour,
  }));
  return {
    todayTotalChars: today.todayTotalChars,
    todayCharsPerHour: today.todayCharsPerHour,
    todayTotalHours: today.todayTotalHours,
    todaySessions: today.todaySessions,
    sessions,
  };
}

function slimLibrary(library: LibraryResponse | null): LibraryResponse | null {
  if (!library?.games) return null;
  const games: LibraryGame[] = library.games.map((game) => ({
    id: game.id,
    title_original: game.title_original,
    title_romaji: game.title_romaji,
    title_english: game.title_english,
    obs_scene_name: game.obs_scene_name,
    game_names: game.game_names,
    last_played: game.last_played,
  }));
  return { games };
}

function slimGameStats(game: GameStatsResponse | null): GameStatsResponse | null {
  if (!game) return null;
  return {
    game: slimGameMetadata(game.game),
    stats: game.stats,
    dailySpeed: game.dailySpeed,
  };
}

function slimBreakdown(breakdown: BreakdownState | null): StoredSnapshot["breakdown"] {
  if (!breakdown || !breakdown.dashboard || typeof breakdown.dashboard !== "object") return null;
  const raw = breakdown.dashboard as Record<string, unknown>;
  const dashboard: SlimBreakdownDashboard = {};
  if (raw.totalCharsPerGame && typeof raw.totalCharsPerGame === "object") {
    const s = raw.totalCharsPerGame as { labels?: unknown; totals?: unknown };
    if (Array.isArray(s.labels) && Array.isArray(s.totals)) {
      dashboard.totalCharsPerGame = {
        labels: s.labels.filter((x): x is string => typeof x === "string"),
        totals: s.totals.map((x) => Number(x) || 0),
      };
    }
  }
  if (raw.readingTimePerGame && typeof raw.readingTimePerGame === "object") {
    const s = raw.readingTimePerGame as { labels?: unknown; totals?: unknown };
    if (Array.isArray(s.labels) && Array.isArray(s.totals)) {
      dashboard.readingTimePerGame = {
        labels: s.labels.filter((x): x is string => typeof x === "string"),
        totals: s.totals.map((x) => Number(x) || 0),
      };
    }
  }
  if (Array.isArray(raw.hourlyActivityData)) {
    dashboard.hourlyActivityData = raw.hourlyActivityData.slice(0, 24).map((x) => Number(x) || 0);
  }
  return { key: breakdown.key, dashboard };
}

export function readCachedNativeStats(
  base: string,
  currentTodayKey: string,
): { overview: OverviewData; breakdown: BreakdownState | null } | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSnapshot>;
    if (parsed.version !== 1 || parsed.base !== base || !Array.isArray(parsed.days)) return null;
    const days: DayTotals = new Map();
    for (const tuple of parsed.days) {
      if (!Array.isArray(tuple) || tuple.length < 3 || !isDateKey(tuple[0])) continue;
      const characters = Number(tuple[1]) || 0;
      const seconds = Number(tuple[2]) || 0;
      days.set(tuple[0], { date: tuple[0], characters, seconds });
    }
    const sameDay = parsed.todayKey === currentTodayKey;
    const overview: OverviewData = {
      days,
      today: sameDay ? (parsed.today ?? null) : null,
      library: parsed.library ?? null,
      gameId: typeof parsed.gameId === "string" ? parsed.gameId : null,
      isLive: sameDay ? Boolean(parsed.isLive) : false,
      game: parsed.game ?? null,
      todayKey: currentTodayKey,
    };
    const breakdown = sameDay && parsed.breakdown?.key ? parsed.breakdown : null;
    return { overview, breakdown };
  } catch {
    return null;
  }
}

export function writeCachedNativeStats(
  base: string,
  overview: OverviewData,
  breakdown: BreakdownState | null,
): void {
  try {
    const days: Array<[string, number, number]> = [];
    for (const day of overview.days.values()) {
      days.push([day.date, day.characters, day.seconds]);
    }
    const payload: StoredSnapshot = {
      version: 1,
      base,
      todayKey: overview.todayKey,
      days,
      today: slimToday(overview.today),
      library: slimLibrary(overview.library),
      gameId: overview.gameId,
      isLive: overview.isLive,
      game: slimGameStats(overview.game),
      breakdown: slimBreakdown(breakdown),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota / disabled storage errors; caching is purely best-effort.
  }
}

export function clearCachedNativeStats(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore unavailable storage.
  }
}

export interface Wave1Result {
  daily: unknown;
  today: TodayStatsResponse | null;
}

interface PrefetchEntry {
  base: string;
  startedAt: number;
  promise: Promise<Wave1Result>;
}

let pendingPrefetch: PrefetchEntry | null = null;

/**
 * Starts the two lightweight initial overview fetches ahead of a click (e.g.
 * on Stats tab hover/pointerdown). Deduplicated and never polls.
 */
export function prefetchNativeWave1(base: string): void {
  const now = Date.now();
  if (pendingPrefetch && pendingPrefetch.base === base && now - pendingPrefetch.startedAt < PREFETCH_TTL_MS) {
    return;
  }
  const promise: Promise<Wave1Result> = Promise.all([
    fetchStatsJson<unknown>(base, "/api/stats/all-lines-data"),
    fetchStatsJson<TodayStatsResponse>(base, "/api/today-stats").catch(() => null),
  ]).then(([daily, today]) => ({ daily, today }));
  const entry: PrefetchEntry = { base, startedAt: now, promise };
  pendingPrefetch = entry;
  void promise.catch(() => {
    if (pendingPrefetch === entry) pendingPrefetch = null;
  });
}

export function consumePrefetchedWave1(base: string): Promise<Wave1Result> | null {
  if (!pendingPrefetch || pendingPrefetch.base !== base) return null;
  const fresh = Date.now() - pendingPrefetch.startedAt < PREFETCH_TTL_MS;
  const entry = pendingPrefetch;
  pendingPrefetch = null;
  return fresh ? entry.promise : null;
}

export function resetNativePrefetch(): void {
  pendingPrefetch = null;
}
