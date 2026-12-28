import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { intlLocale, useLocale, useTranslation } from "../../i18n";
import { startVisiblePolling } from "../../lib/visiblePolling";
import { ActivityHeatmap } from "./ActivityHeatmap";
import { CurrentGameCard } from "./CurrentGameCard";
import { RangeStats } from "./RangeStats";
import {
  fetchStatsJson,
  sessionGameId,
  sessionSample,
  type GameMetadata,
  type GameStatsResponse,
  type LibraryResponse,
  type TodayStatsResponse,
} from "./statsApi";
import {
  consumePrefetchedWave1,
  readCachedNativeStats,
  writeCachedNativeStats,
  type BreakdownState,
  type OverviewData,
} from "./statsCache";
import {
  firstReadingDate,
  gameRowsFromDashboard,
  hourlyFromDashboard,
  mergeSessionsIntoGames,
  mergeSessionsIntoHours,
  normalizeDailyTotals,
  rangeToTimestamps,
  resolveRange,
  toDateKey,
  type DateRange,
  type RangePreset,
} from "./statsData";

const REFRESH_MS = 60_000;
const RETRY_MS = 3_000;

export { intlLocale };

export function NativeStats({
  base,
  active,
  loading,
  onOpenReader,
  refreshKey,
  onServerReady,
}: {
  base: string;
  active: boolean;
  loading: React.ReactNode;
  onOpenReader?: () => void;
  refreshKey: number;
  onServerReady?: () => void;
}) {
  const t = useTranslation();
  const [locale] = useLocale();
  const intl = intlLocale(locale);
  const [initialCache] = useState(() => readCachedNativeStats(base, toDateKey(new Date())));
  const [data, setData] = useState<OverviewData | null>(() => initialCache?.overview ?? null);
  const [failed, setFailed] = useState(false);
  const [gameLoading, setGameLoading] = useState(false);
  const [preset, setPreset] = useState<RangePreset>("30d");
  const [custom, setCustom] = useState<DateRange | null>(null);
  const [breakdown, setBreakdown] = useState<BreakdownState | null>(() => initialCache?.breakdown ?? null);
  const [breakdownError, setBreakdownError] = useState(false);

  const gameCache = useRef<{ id: string; game: GameStatsResponse } | null>(
    initialCache?.overview.gameId && initialCache.overview.game
      ? { id: initialCache.overview.gameId, game: initialCache.overview.game }
      : null,
  );
  const dataRef = useRef<OverviewData | null>(data);
  dataRef.current = data;
  const defaultBreakdownRef = useRef<BreakdownState | null>(initialCache?.breakdown ?? null);
  const onServerReadyRef = useRef(onServerReady);
  onServerReadyRef.current = onServerReady;
  const prevBaseRef = useRef(base);

  useEffect(() => {
    if (prevBaseRef.current === base) return;
    prevBaseRef.current = base;
    const cached = readCachedNativeStats(base, toDateKey(new Date()));
    gameCache.current = cached?.overview.gameId && cached.overview.game
      ? { id: cached.overview.gameId, game: cached.overview.game }
      : null;
    dataRef.current = cached?.overview ?? null;
    defaultBreakdownRef.current = cached?.breakdown ?? null;
    setData(cached?.overview ?? null);
    setBreakdown(cached?.breakdown ?? null);
    setFailed(false);
    setBreakdownError(false);
    setGameLoading(false);
  }, [base]);

  const hasData = data !== null;

  const loadOverview = useCallback(async (signal: AbortSignal, allowPrefetch: boolean) => {
    const todayKey = toDateKey(new Date());
    const prefetched = allowPrefetch ? consumePrefetchedWave1(base) : null;
    let daily: unknown;
    let today: TodayStatsResponse | null;
    if (prefetched) {
      ({ daily, today } = await prefetched);
    } else {
      [daily, today] = await Promise.all([
        fetchStatsJson<unknown>(base, "/api/stats/all-lines-data", signal),
        fetchStatsJson<TodayStatsResponse>(base, "/api/today-stats", signal).catch(() => null),
      ]);
    }
    if (signal.aborted) return;
    onServerReadyRef.current?.();

    const days = normalizeDailyTotals(daily);
    const sessions = today?.sessions ?? [];
    let liveGameId: string | null = null;
    let liveMeta: GameMetadata | null = null;
    for (let i = sessions.length - 1; i >= 0 && !liveGameId; i -= 1) {
      const id = sessionGameId(sessions[i]);
      if (id) {
        liveGameId = id;
        liveMeta = sessions[i]?.gameMetadata ?? null;
      }
    }
    const isLive = liveGameId !== null;

    // Publish Wave 1 immediately so the heatmap, range summary, charts, and
    // today panel paint without waiting for slower library/game queries.
    const previous = dataRef.current;
    const initialGameId = liveGameId ?? previous?.gameId ?? null;
    const cachedGame = initialGameId && gameCache.current?.id === initialGameId
      ? gameCache.current.game
      : null;
    const provisionalGame = cachedGame
      ?? (previous && previous.gameId === initialGameId ? previous.game : null)
      ?? (liveMeta ? { game: liveMeta } : null);
    if (!provisionalGame) setGameLoading(true);

    const wave1: OverviewData = {
      days,
      today,
      library: previous?.library ?? null,
      gameId: initialGameId,
      isLive,
      game: provisionalGame,
      todayKey,
    };
    dataRef.current = wave1;
    setData(wave1);
    setFailed(false);

    const fetchGame = async (id: string): Promise<GameStatsResponse | null> => {
      try {
        const fetched = await fetchStatsJson<GameStatsResponse>(
          base,
          `/api/game/${encodeURIComponent(id)}/stats?include_tokenization=false`,
          signal,
        );
        gameCache.current = { id, game: fetched };
        return fetched;
      } catch (error) {
        if (signal.aborted) throw error;
        return gameCache.current?.id === id ? gameCache.current.game : null;
      }
    };

    const fetchLibrary = () =>
      fetchStatsJson<LibraryResponse>(base, "/api/games-management?sort=last_played", signal).catch(() => null);

    if (liveGameId) {
      // Fit within the 2 report slots: fetch visible game stats first alongside
      // `/api/stats`, then backfill `/api/games-management` for table dates.
      const game = await fetchGame(liveGameId);
      if (signal.aborted) return;
      setGameLoading(false);
      const withGame: OverviewData = { ...wave1, gameId: liveGameId, game };
      dataRef.current = withGame;
      setData(withGame);
      writeCachedNativeStats(base, withGame, defaultBreakdownRef.current);

      const library = await fetchLibrary();
      if (signal.aborted) return;
      if (library) {
        const withLibrary: OverviewData = { ...withGame, library };
        dataRef.current = withLibrary;
        setData(withLibrary);
        writeCachedNativeStats(base, withLibrary, defaultBreakdownRef.current);
      }
      return;
    }

    // No live session today: fetch library to resolve the most recently played game.
    const library = await fetchLibrary();
    if (signal.aborted) return;
    const resolvedLibrary = library ?? previous?.library ?? null;
    const recent = resolvedLibrary?.games?.find((g) => typeof g.id === "string" && g.id);
    const resolvedGameId = recent?.id ?? null;
    const game = resolvedGameId ? await fetchGame(resolvedGameId) : null;
    if (signal.aborted) return;
    setGameLoading(false);
    const finalData: OverviewData = {
      days,
      today,
      library: resolvedLibrary,
      gameId: resolvedGameId,
      isLive: false,
      game,
      todayKey,
    };
    dataRef.current = finalData;
    setData(finalData);
    writeCachedNativeStats(base, finalData, defaultBreakdownRef.current);
  }, [base]);

  // Overview polling: quick retries until the stats server answers, then once a minute.
  useEffect(() => {
    if (!active) return;
    let controller: AbortController | undefined;
    let loadedAt = 0;
    let firstAttempt = true;
    const stop = startVisiblePolling(async () => {
      if (loadedAt && performance.now() - loadedAt < REFRESH_MS) return;
      controller?.abort();
      controller = new AbortController();
      const allowPrefetch = firstAttempt && refreshKey === 0;
      firstAttempt = false;
      try {
        await loadOverview(controller.signal, allowPrefetch);
        loadedAt = performance.now();
      } catch {
        if (!controller.signal.aborted) {
          setGameLoading(false);
          setFailed(true);
        }
      }
    }, RETRY_MS);
    return () => { stop(); controller?.abort(); };
  }, [active, loadOverview, refreshKey]);

  const todayKey = data?.todayKey ?? toDateKey(new Date());
  const firstDate = useMemo(() => (data ? firstReadingDate(data.days) : null), [data]);
  const range = useMemo(
    () => resolveRange(preset, todayKey, { custom, firstDate }),
    [preset, todayKey, custom, firstDate],
  );
  const breakdownKey = preset === "all" ? "all" : `${range.start}|${range.end}`;

  // Per-game and time-of-day breakdowns come from the report server per range.
  useEffect(() => {
    if (!active || !hasData) return;
    const controller = new AbortController();
    setBreakdownError(false);
    const params = new URLSearchParams({ include_tokenization: "false", include_current_game: "false" });
    if (preset !== "all") {
      const { start, end } = rangeToTimestamps(range);
      params.set("start", String(start));
      params.set("end", String(end));
    }
    fetchStatsJson<unknown>(base, `/api/stats?${params}`, controller.signal)
      .then((dashboard) => {
        if (controller.signal.aborted) return;
        const next: BreakdownState = { key: breakdownKey, dashboard };
        setBreakdown(next);
        if (preset === "30d") {
          defaultBreakdownRef.current = next;
          if (dataRef.current) writeCachedNativeStats(base, dataRef.current, next);
        }
      })
      .catch(() => { if (!controller.signal.aborted) setBreakdownError(true); });
    return () => controller.abort();
    // `range` is represented by breakdownKey; data.todayKey refreshes the rolling ranges.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, hasData, base, breakdownKey, refreshKey, todayKey]);

  const todaySessions = useMemo(() => {
    if (!data || range.end < todayKey || range.start > todayKey) return [];
    return (data.today?.sessions ?? []).map(sessionSample).filter((s) => s.characters > 0 || s.seconds > 0);
  }, [data, range, todayKey]);
  const currentBreakdown = breakdown?.key === breakdownKey ? breakdown.dashboard : null;
  const games = useMemo(
    () => mergeSessionsIntoGames(gameRowsFromDashboard(currentBreakdown), todaySessions),
    [currentBreakdown, todaySessions],
  );
  const hours = useMemo(
    () => mergeSessionsIntoHours(hourlyFromDashboard(currentBreakdown), todaySessions),
    [currentBreakdown, todaySessions],
  );

  const selectDay = useCallback((date: string) => {
    setCustom({ start: date, end: date });
    setPreset(date === todayKey ? "today" : "custom");
  }, [todayKey]);

  if (!data) return loading;

  // Only claim the history is empty when all sources agree. A failed or
  // unfinished library request must never hide the player's reading totals.
  if (!failed && !gameLoading && !data.gameId && !firstDate && data.library?.games?.length === 0 &&
      data.today && !data.today.todaySessions && !data.today.sessions?.length && !data.today.todayTotalChars &&
      !data.today.todayTotalHours && !games.length && currentBreakdown) {
    return (
      <div className="stats-native-status">
        <h2>{t("stats.emptyTitle")}</h2>
        <p>{t("stats.emptyHint")}</p>
        {onOpenReader && <button type="button" className="stats-text-button" onClick={onOpenReader}>
          {t("stats.openReader")}
        </button>}
      </div>
    );
  }

  const selectedDate = range.start === range.end ? range.start : null;

  return (
    <div className="stats-native">
      {failed && <div className="stats-stale" role="status">{t("stats.stale")}</div>}
      <CurrentGameCard
        gameId={data.gameId}
        game={data.game}
        today={data.today}
        todayKey={todayKey}
        isLive={data.isLive}
        locale={intl}
        loading={gameLoading}
      />
      <ActivityHeatmap
        days={data.days}
        todayKey={todayKey}
        locale={intl}
        selectedDate={selectedDate}
        onSelectDate={selectDay}
      />
      <RangeStats
        days={data.days}
        todayKey={todayKey}
        locale={intl}
        preset={preset}
        range={range}
        onPresetChange={(next) => { setPreset(next); }}
        onCustomRange={(next) => { setCustom(next); setPreset("custom"); }}
        games={games}
        hours={hours}
        library={data.library?.games ?? []}
        breakdownLoading={!currentBreakdown && !breakdownError}
        breakdownError={breakdownError && !currentBreakdown}
      />
    </div>
  );
}
