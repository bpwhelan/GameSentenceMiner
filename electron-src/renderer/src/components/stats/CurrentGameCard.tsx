import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invokeIpc } from "../../lib/ipc";
import { useTranslation } from "../../i18n";
import { menuSelection, menuTarget, useContextMenu } from "../ContextMenu";
import { linkActions } from "../DesktopContextMenu";
import { BarChart } from "./StatsCharts";
import {
  displayTitle,
  gameCoverSrc,
  linkLabel,
  linkUrl,
  type GameStatsResponse,
  type TodayStatsResponse,
} from "./statsApi";
import { addDays, formatCompact, formatDate, formatDuration, formatNumber, isDateKey } from "./statsData";

export function CurrentGameCard({
  gameId,
  game,
  today,
  todayKey,
  isLive,
  locale,
  loading = false,
}: {
  gameId: string | null;
  game: GameStatsResponse | null;
  today: TodayStatsResponse | null;
  todayKey: string;
  isLive: boolean;
  locale: string;
  loading?: boolean;
}) {
  const t = useTranslation();
  const { menu, showMenu } = useContextMenu();
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const description = useRef<HTMLParagraphElement>(null);
  const [coverFailed, setCoverFailed] = useState(false);
  const meta = game?.game;
  const coverSrc = gameCoverSrc(meta?.image);
  useLayoutEffect(() => { setExpanded(false); }, [gameId]);
  useLayoutEffect(() => {
    const text = description.current;
    if (!text || expanded) return;
    const measure = () => setTruncated(text.scrollHeight > text.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [expanded, gameId, meta?.description]);
  useEffect(() => { setCoverFailed(false); }, [gameId, coverSrc]);

  const stats = game?.stats;
  const title = displayTitle(meta) || t("stats.game.unknown");
  const altTitles = [meta?.title_english, meta?.title_romaji]
    .filter((name, i, all): name is string => Boolean(name && name !== title && all.indexOf(name) === i));
  const totalChars = stats?.total_characters ?? 0;
  const totalSeconds = (stats?.total_time_hours ?? 0) * 3600;
  const target = meta?.character_count ?? 0;
  const progress = stats && target > 0 ? Math.min(100, (totalChars / target) * 100) : null;
  const links = (meta?.links ?? [])
    .map(linkUrl)
    .filter((url, i, all): url is string => Boolean(url) && all.indexOf(url) === i)
    .slice(0, 6);
  const chips = [...(meta?.genres ?? []), ...(meta?.tags ?? [])]
    .filter((chip, i, all) => chip && all.indexOf(chip) === i)
    .slice(0, 10);

  const recent = useMemo(() => {
    const labels = game?.dailySpeed?.labels ?? [];
    const chars = game?.dailySpeed?.charsData ?? [];
    const byDate = new Map<string, number>();
    labels.forEach((label, i) => {
      if (isDateKey(label)) byDate.set(label, (byDate.get(label) ?? 0) + (Number(chars[i]) || 0));
    });
    const days = Array.from({ length: 30 }, (_, i) => addDays(todayKey, i - 29));
    return { days, values: days.map((day) => byDate.get(day) ?? 0) };
  }, [game, todayKey]);
  const hasRecent = recent.values.some((v) => v > 0);

  const todayChars = today?.todayTotalChars ?? 0;
  const todaySeconds = (today?.todayTotalHours ?? 0) * 3600;

  if (!gameId || !game) {
    return (
      <section className="stats-card stats-game stats-game-empty">
        <h2 className="stats-card-title">{t("stats.game.lastPlayed")}</h2>
        <p className="stats-muted">{loading ? t("stats.loading") : t("stats.game.none")}</p>
      </section>
    );
  }

  const statItems: Array<{ label: string; value: string }> = [
    { label: t("stats.game.characters"), value: stats ? formatNumber(totalChars, locale) : "—" },
    { label: t("stats.game.time"), value: stats ? formatDuration(totalSeconds, t) : "—" },
    { label: t("stats.game.speed"), value: stats?.reading_speed ? t("stats.units.perHour", { value: formatNumber(stats.reading_speed, locale) }) : "—" },
    { label: t("stats.game.cards"), value: stats ? formatNumber(stats.total_cards_mined ?? 0, locale) : "—" },
    { label: t("stats.game.started"), value: isDateKey(stats?.first_date) ? formatDate(stats!.first_date!, locale, true) : "—" },
    { label: t("stats.game.lastRead"), value: isDateKey(stats?.last_date) ? formatDate(stats!.last_date!, locale, true) : "—" },
  ];

  return (
    <section className="stats-card stats-game" aria-label={t("stats.game.current")} onContextMenu={event => {
      if (event.defaultPrevented || !(event.target instanceof Element) || menuSelection(event.target)) return;
      showMenu({
        target: menuTarget(event, event.currentTarget), heading: title,
        groups: [[
          { icon: "copy", label: t("app.context.copyGame"), run: () => window.clipboard.writeText(title) },
          { icon: "stats", label: t("app.context.copyStats"), run: () =>
            window.clipboard.writeText([title, ...statItems.map(item => item.label + "\t" + item.value)].join("\n")) },
        ]],
      });
    }}>
      {menu}
      <div className="stats-game-cover">
        {coverSrc && !coverFailed ? (
          <img
            src={coverSrc}
            alt=""
            onError={() => setCoverFailed(true)}
          />
        ) : (
          <div className="stats-game-cover-placeholder" aria-hidden="true">{title.slice(0, 1)}</div>
        )}
      </div>
      <div className="stats-game-body">
        <div className="stats-game-heading">
          <div className="stats-game-titles">
            <span className="stats-eyebrow">
              {isLive ? t("stats.game.current") : t("stats.game.lastPlayed")}
            </span>
            <h2 className="stats-game-title">{title}</h2>
            {altTitles.length > 0 && <p className="stats-game-alt">{altTitles.join(" · ")}</p>}
          </div>
          <div className="stats-game-badges">
            {meta?.type && <span className="stats-badge">{meta.type}</span>}
            {meta?.completed && <span className="stats-badge is-success">{t("stats.game.completed")}</span>}
          </div>
        </div>

        {progress !== null && (
          <div className="stats-progress" aria-label={t("stats.game.completion")}>
            <div className="stats-progress-label">
              <span>{t("stats.game.completion")}</span>
              <span>
                {t("stats.game.completionValue", {
                  percent: progress.toFixed(progress >= 10 ? 0 : 1),
                  read: formatCompact(totalChars, locale),
                  total: formatCompact(target, locale),
                })}
              </span>
            </div>
            <div className="stats-progress-track">
              <div className="stats-progress-fill" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}

        <dl className="stats-game-stats">
          {statItems.map((item) => (
            <div key={item.label}>
              <dt>{item.label}</dt>
              <dd>{item.value}</dd>
            </div>
          ))}
        </dl>

        {meta?.description && (
          <div className="stats-game-description">
            <p ref={description} className={expanded ? "is-expanded" : ""}>{meta.description}</p>
            {(expanded || truncated) && (
              <button type="button" className="stats-link-button" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
                {expanded ? t("stats.game.showLess") : t("stats.game.showMore")}
              </button>
            )}
          </div>
        )}

        {(chips.length > 0 || links.length > 0) && (
          <div className="stats-game-meta">
            {links.map((url) => (
              <button
                key={url}
                type="button"
                className="stats-chip is-link"
                onContextMenu={event => showMenu({ target: menuTarget(event, event.currentTarget), groups: [linkActions(t, url)] })}
                onClick={() => void invokeIpc("open-external-link", url)}
                title={url}
              >
                {linkLabel(url)} ↗
              </button>
            ))}
            {chips.map((chip) => <span key={chip} className="stats-chip">{chip}</span>)}
          </div>
        )}
      </div>

      <aside className="stats-game-side">
        <div className="stats-today">
          <span className="stats-eyebrow">{t("stats.today.title")}</span>
          <dl>
            <div><dt>{t("stats.today.characters")}</dt><dd>{today ? formatNumber(todayChars, locale) : "—"}</dd></div>
            <div><dt>{t("stats.today.time")}</dt><dd>{todaySeconds > 0 ? formatDuration(todaySeconds, t) : "—"}</dd></div>
            <div><dt>{t("stats.today.speed")}</dt><dd>{today?.todayCharsPerHour ? t("stats.units.perHour", { value: formatNumber(today.todayCharsPerHour, locale) }) : "—"}</dd></div>
            <div><dt>{t("stats.today.sessions")}</dt><dd>{today ? formatNumber(today.todaySessions ?? 0, locale) : "—"}</dd></div>
          </dl>
        </div>
        {hasRecent && (
          <div className="stats-game-recent">
            <span className="stats-eyebrow">{t("stats.game.recent")}</span>
            <BarChart
              values={recent.values}
              titles={recent.days.map((day, i) => t("stats.charts.barTitle", {
                label: formatDate(day, locale),
                value: t("stats.units.characters", { value: formatNumber(recent.values[i], locale) }),
              }))}
              highlightLast
              height={56}
              ariaLabel={t("stats.game.recent")}
            />
          </div>
        )}
      </aside>
    </section>
  );
}
