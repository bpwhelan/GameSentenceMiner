import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBufferedState } from "../../lib/useBufferedState";
import type {
  ActivityCategory,
  ActivityEvent,
  ActivitySnapshot,
  ActivityText,
  ActivityTone,
  ActivityTrackStatus,
} from "../../../../shared/activity";
import { useLocale, useTranslation } from "../../i18n";
import { invokeIpc, onIpc } from "../../lib/ipc";
import type { GsmStatus } from "../../types/models";
import { WorkspaceIcon } from "../Workspace";

type ActivityFilter = "all" | "ocr" | "text" | "mining" | "system";

const FILTER_OPTIONS: Array<{ id: ActivityFilter; labelKey: string }> = [
  { id: "all", labelKey: "home.activity.filterAll" },
  { id: "ocr", labelKey: "home.activity.categories.ocr" },
  { id: "text", labelKey: "home.activity.categories.intake" },
  { id: "mining", labelKey: "home.activity.categories.mining" },
  { id: "system", labelKey: "home.activity.categories.system" },
];

function isValidSnapshot(value: unknown): value is ActivitySnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const tracks = candidate.tracks as Record<string, unknown> | undefined;
  return Boolean(
    tracks &&
      typeof tracks === "object" &&
      tracks.ocr &&
      tracks.texthook &&
      tracks.intake &&
      tracks.mining &&
      Array.isArray(candidate.events),
  );
}

function buildFallbackSnapshot(gsmStatus: GsmStatus | null): ActivitySnapshot {
  const now = Date.now();
  const wsEntries = Object.entries(gsmStatus?.websockets_connected ?? {});
  const clipEnabled = gsmStatus?.clipboard_enabled === true;
  const ankiOk =
    gsmStatus?.anki_connected === true || gsmStatus?.anki_beacon_connected === true;
  const wordsProcessing = Array.isArray(gsmStatus?.words_being_processed)
    ? gsmStatus.words_being_processed
    : gsmStatus?.words_being_processed
      ? [gsmStatus.words_being_processed]
      : [];

  let intakeStatus: ActivityText;
  let intakeTone: ActivityTone = "neutral";
  let intakeActive = false;
  if (wsEntries.length > 0) {
    const source = wsEntries.map(([, name]) => name).join(", ");
    intakeTone = gsmStatus?.last_line_received ? "ok" : "active";
    intakeActive = true;
    intakeStatus = gsmStatus?.last_line_received
      ? {
          key: "home.activity.status.intakeReceivingSource",
          params: { source },
          fallback: `Receiving text (${source})`,
        }
      : {
          key: "home.activity.status.intakeWaitingSource",
          params: { source },
          fallback: `Waiting for text (${source})`,
        };
  } else if (clipEnabled) {
    intakeTone = "active";
    intakeActive = true;
    intakeStatus = {
      key: "home.activity.status.intakeListeningClipboard",
      fallback: "Listening (Clipboard)",
    };
  } else {
    intakeStatus = {
      key: "home.activity.status.intakeWaiting",
      fallback: "Waiting for text",
    };
  }

  let miningStatus: ActivityText;
  let miningTone: ActivityTone;
  let miningActive = false;
  let miningDetail: string | null = null;
  if (wordsProcessing.length > 0) {
    const word = wordsProcessing[0];
    const more = wordsProcessing.length - 1;
    miningTone = "active";
    miningActive = true;
    miningStatus = word
      ? {
          key: "home.activity.status.miningStarting",
          params: more > 0 ? { word, more } : { word },
          fallback: more > 0 ? `Mining ${word}… (+${more})` : `Mining ${word}…`,
        }
      : {
          key: "home.activity.status.miningStartingUnnamed",
          fallback: "Mining card…",
        };
    if (more > 0) miningDetail = `+${more}`;
  } else if (ankiOk) {
    miningTone = "ok";
    miningStatus = {
      key: "home.activity.status.miningReady",
      fallback: "Ready",
    };
  } else {
    miningTone = "neutral";
    miningStatus = {
      key: "home.activity.status.miningWaitingAnki",
      fallback: "Waiting for Anki",
    };
  }

  return {
    tracks: {
      ocr: {
        id: "ocr",
        category: "ocr",
        tone: "neutral",
        status: { key: "home.activity.status.ocrOff", fallback: "Off" },
        detail: null,
        active: false,
        updatedAt: now,
      },
      texthook: {
        id: "texthook",
        category: "texthook",
        tone: "neutral",
        status: { key: "home.activity.status.texthookOff", fallback: "Off" },
        detail: null,
        active: false,
        updatedAt: now,
      },
      intake: {
        id: "intake",
        category: "intake",
        tone: intakeTone,
        status: intakeStatus,
        detail: null,
        active: intakeActive,
        updatedAt: now,
      },
      mining: {
        id: "mining",
        category: "mining",
        tone: miningTone,
        status: miningStatus,
        detail: miningDetail,
        active: miningActive,
        updatedAt: now,
      },
    },
    events: [],
    totalRecorded: 0,
  };
}

function resolveActivityText(
  text: ActivityText,
  t: ReturnType<typeof useTranslation>,
): string {
  const translated = t(text.key, text.params);
  const base = translated === text.key ? text.fallback : translated;
  const more = text.params?.more;
  if (typeof more === "number" && more > 0 && text.key.startsWith("home.activity.status.mining")) {
    return t("home.activity.status.miningQueued", { status: base, more });
  }
  return base;
}

function matchesFilter(category: ActivityCategory, filter: ActivityFilter): boolean {
  if (filter === "all") return true;
  if (filter === "ocr") return category === "ocr";
  if (filter === "text") return category === "texthook" || category === "intake";
  if (filter === "mining") return category === "mining" || category === "anki";
  return category === "obs" || category === "overlay" || category === "system";
}

function categoryLabel(
  category: ActivityCategory,
  t: ReturnType<typeof useTranslation>,
): string {
  const key = `home.activity.categories.${category}`;
  const label = t(key);
  return label === key ? category : label;
}

function trackLabel(
  track: ActivityTrackStatus,
  t: ReturnType<typeof useTranslation>,
): string {
  const key = `home.activity.tracks.${track.id}`;
  const label = t(key);
  return label === key ? track.id : label;
}

export function useHomeActivity(active: boolean, gsmStatus: GsmStatus | null) {
  const [snapshot, setSnapshot] = useBufferedState<ActivitySnapshot | null>(null, active);

  useEffect(() => {
    let disposed = false;
    let revision = 0;

    const off = onIpc("activity.changed", (_event, payload) => {
      if (isValidSnapshot(payload)) {
        revision += 1;
        setSnapshot(payload);
      }
    });

    if (active) {
      const requestRevision = revision;
      void invokeIpc<unknown>("activity.getSnapshot")
        .then((payload) => {
          if (!disposed && revision === requestRevision && isValidSnapshot(payload)) {
            setSnapshot(payload);
          }
        })
        .catch(() => {});
    }

    return () => {
      disposed = true;
      off();
    };
  }, [active]);

  const clearHistory = useCallback(async () => {
    try {
      await invokeIpc("activity.clear");
      setSnapshot((current) => (current ? { ...current, events: [] } : current));
    } catch {
      /* swallow */
    }
  }, []);

  const resolved = useMemo(
    () => snapshot ?? buildFallbackSnapshot(gsmStatus),
    [snapshot, gsmStatus],
  );

  return { snapshot: resolved, clearHistory };
}

interface HomeActivityCardProps {
  snapshot: ActivitySnapshot;
  historyOpen: boolean;
  onOpenHistory: (trigger: HTMLButtonElement) => void;
}

export function HomeActivityCard({
  snapshot,
  historyOpen,
  onOpenHistory,
}: HomeActivityCardProps) {
  const t = useTranslation();
  const [locale] = useLocale();
  const shortTimeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale === "ukr" ? "uk" : locale, {
        hour: "2-digit",
        minute: "2-digit",
      }),
    [locale],
  );

  const { ocr, texthook, intake, mining } = snapshot.tracks;
  const rows: ActivityTrackStatus[] = [ocr];
  if (texthook.active) {
    rows.push(texthook);
    if (intake.tone === "warning") {
      rows.push(intake);
    }
  } else {
    rows.push(intake);
  }
  rows.push(mining);

  const latestEvent: ActivityEvent | undefined = snapshot.events[0];
  const eventCount = snapshot.events.length;

  return (
    <section
      className="home-card home-activity-card"
      aria-label={t("home.activity.title")}
    >
      <button
        type="button"
        className="home-activity-trigger"
        aria-haspopup="dialog"
        aria-expanded={historyOpen}
        aria-controls={historyOpen ? "home-activity-history-dialog" : undefined}
        onClick={(event) => onOpenHistory(event.currentTarget)}
      >
        <span className="home-activity-trigger__header">
          <span className="home-activity-trigger__title">
            <WorkspaceIcon name="activity" />
            <span>{t("home.activity.title")}</span>
          </span>
          <span className="home-activity-trigger__meta">
            <span>{t("home.activity.historyButton")}</span>
            {eventCount > 0 ? (
              <span className="home-activity-count">{eventCount}</span>
            ) : null}
            <span className="home-activity-chevron" aria-hidden="true">›</span>
          </span>
        </span>

        <span className="home-activity-rows">
          {rows.map((track) => (
            <span
              key={track.id}
              className={`home-activity-row home-activity-row--${track.tone}`}
            >
              <span
                className={`home-activity-dot home-activity-dot--${track.tone}`}
                aria-hidden="true"
              />
              <span className="home-activity-row__label">
                {trackLabel(track, t)}
              </span>
              <span className="home-activity-row__value">
                {resolveActivityText(track.status, t)}
              </span>
            </span>
          ))}
        </span>

        <span className="home-activity-latest">
          {latestEvent ? (
            <>
              <span
                className={`home-activity-dot home-activity-dot--${latestEvent.tone}`}
                aria-hidden="true"
              />
              <span className="home-activity-latest__text">
                {resolveActivityText(latestEvent.title, t)}
              </span>
              <span className="home-activity-latest__time">
                {shortTimeFormat.format(new Date(latestEvent.ts))}
              </span>
            </>
          ) : (
            <span className="home-activity-latest__empty">
              {t("home.activity.emptyHint")}
            </span>
          )}
        </span>
      </button>
    </section>
  );
}

interface ActivityHistoryDialogProps {
  snapshot: ActivitySnapshot;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  onClear: () => void;
  onNavigateTab?: (tab: "ocr" | "texthook" | "launcher" | "settings") => void;
}

export function ActivityHistoryDialog({
  snapshot,
  returnFocus,
  onClose,
  onClear,
  onNavigateTab,
}: ActivityHistoryDialogProps) {
  const t = useTranslation();
  const [locale] = useLocale();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);

  const timeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale === "ukr" ? "uk" : locale, {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    [locale],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const previousFocus = returnFocus ?? document.activeElement;
    const closeBtn = dialog.querySelector<HTMLElement>(".home-activity-dialog__close");
    (closeBtn ?? dialog).focus();

    return () => {
      if (
        previousFocus instanceof HTMLElement &&
        previousFocus.isConnected &&
        (document.activeElement === document.body || dialog.contains(document.activeElement))
      ) {
        previousFocus.focus();
      }
    };
  }, [returnFocus]);

  const filteredEvents = useMemo(
    () => snapshot.events.filter((event) => matchesFilter(event.category, filter)),
    [snapshot.events, filter],
  );

  const overviewTracks: ActivityTrackStatus[] = [
    snapshot.tracks.ocr,
    snapshot.tracks.texthook,
    snapshot.tracks.intake,
    snapshot.tracks.mining,
  ];

  const handleJumpTab = (tab: "ocr" | "texthook") => {
    onClose();
    onNavigateTab?.(tab);
  };

  return (
    <div
      className="home-modal-backdrop home-activity-backdrop"
      onPointerDownCapture={(event) => {
        backdropPressRef.current =
          event.button === 0 && event.target === event.currentTarget;
      }}
      onPointerUpCapture={(event) => {
        if (event.target !== event.currentTarget) backdropPressRef.current = false;
      }}
      onPointerCancelCapture={() => {
        backdropPressRef.current = false;
      }}
      onClick={(event) => {
        const pressedBackdrop = backdropPressRef.current;
        backdropPressRef.current = false;
        if (pressedBackdrop && event.target === event.currentTarget) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        id="home-activity-history-dialog"
        className="home-modal home-activity-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="home-activity-dialog-title"
        tabIndex={-1}
      >
        <div className="home-activity-dialog__header">
          <div>
            <h3 id="home-activity-dialog-title">
              <WorkspaceIcon name="activity" />
              <span>{t("home.activity.dialogTitle")}</span>
            </h3>
            <p className="home-activity-dialog__subtitle">
              {t("home.activity.dialogSubtitle")}
            </p>
          </div>
          <div className="home-activity-dialog__header-actions">
            <button
              type="button"
              className="secondary"
              disabled={snapshot.events.length === 0}
              onClick={onClear}
            >
              {t("home.activity.clear")}
            </button>
            <button
              type="button"
              className="secondary home-activity-dialog__close"
              aria-label={t("home.activity.close")}
              onClick={onClose}
            >
              <span aria-hidden="true">×</span>
            </button>
          </div>
        </div>

        <div className="home-activity-overview">
          {overviewTracks.map((track) => (
            <div
              key={track.id}
              className={`home-activity-overview-item home-activity-overview-item--${track.tone}`}
            >
              <div className="home-activity-overview-item__head">
                <span
                  className={`home-activity-dot home-activity-dot--${track.tone}`}
                  aria-hidden="true"
                />
                <span className="home-activity-overview-item__label">
                  {trackLabel(track, t)}
                </span>
                {onNavigateTab && track.id === "ocr" ? (
                  <button
                    type="button"
                    className="home-activity-jump-btn"
                    onClick={() => handleJumpTab("ocr")}
                  >
                    {t("home.activity.openOcr")}
                  </button>
                ) : null}
                {onNavigateTab && track.id === "texthook" ? (
                  <button
                    type="button"
                    className="home-activity-jump-btn"
                    onClick={() => handleJumpTab("texthook")}
                  >
                    {t("home.activity.openTextHook")}
                  </button>
                ) : null}
              </div>
              <div className="home-activity-overview-item__value">
                {resolveActivityText(track.status, t)}
              </div>
              {track.detail ? (
                <div className="home-activity-overview-item__detail">
                  {track.detail}
                </div>
              ) : null}
            </div>
          ))}
        </div>

        <div
          className="home-activity-filters"
          role="group"
          aria-label={t("home.activity.dialogTitle")}
        >
          {FILTER_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`home-activity-filter-btn ${filter === option.id ? "is-active" : ""}`}
              aria-pressed={filter === option.id}
              onClick={() => setFilter(option.id)}
            >
              {t(option.labelKey)}
            </button>
          ))}
        </div>

        <div className="home-activity-list-wrap">
          {filteredEvents.length === 0 ? (
            <p className="home-activity-empty" role="status">
              {t(
                snapshot.events.length === 0
                  ? "home.activity.empty"
                  : "home.activity.emptyFiltered",
              )}
            </p>
          ) : (
            <ol className="home-activity-timeline">
              {filteredEvents.map((item) => (
                <li
                  key={item.id}
                  className={`home-activity-event home-activity-event--${item.tone}`}
                >
                  <span
                    className={`home-activity-dot home-activity-dot--${item.tone}`}
                    aria-hidden="true"
                  />
                  <time
                    className="home-activity-event__time"
                    dateTime={new Date(item.ts).toISOString()}
                  >
                    {timeFormat.format(new Date(item.ts))}
                  </time>
                  <span className="home-activity-event__badge">
                    {categoryLabel(item.category, t)}
                  </span>
                  <div className="home-activity-event__body">
                    <span className="home-activity-event__title">
                      {resolveActivityText(item.title, t)}
                    </span>
                    {item.detail ? (
                      <span className="home-activity-event__detail">
                        {item.detail}
                      </span>
                    ) : null}
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      </div>
    </div>
  );
}
