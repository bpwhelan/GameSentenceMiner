import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { startVisiblePolling } from "../../lib/visiblePolling";
import { useTranslation } from "../../i18n";
import type { StatsView } from "../../types/models";
import { NativeStats } from "./NativeStats";
import { normalizeStatsEndpoint, resolveStatsPort, statsBaseUrl, webStatsUrl } from "./statsApi";
import { prefetchNativeWave1, resetNativePrefetch } from "./statsCache";
import "./StatsTab.css";

export const STATS_ENDPOINT_OPTIONS = [
  { value: "overview", labelKey: "settings.workspace.statsOverview" },
  { value: "stats", labelKey: "settings.workspace.statsReading" },
  { value: "goals", labelKey: "settings.workspace.statsGoals" },
  { value: "anki_stats", labelKey: "settings.workspace.statsAnki" },
  { value: "search", labelKey: "settings.workspace.statsSearch" },
];

interface StatsSettings {
  port: number;
  endpoint: string;
  view: StatsView;
}

export function normalizeStatsView(value: unknown): StatsView {
  return value === "webapp" ? "webapp" : "native";
}

function WebStatsFrame({
  url,
  reloadKey,
  isServerReady,
  onServerReady,
}: {
  url: string;
  reloadKey: number;
  isServerReady: () => boolean;
  onServerReady: () => void;
}) {
  const t = useTranslation();
  const [ready, setReady] = useState<string | null>(() => (isServerReady() ? url : null));
  const [loaded, setLoaded] = useState(false);
  const isServerReadyRef = useRef(isServerReady);
  isServerReadyRef.current = isServerReady;
  const onServerReadyRef = useRef(onServerReady);
  onServerReadyRef.current = onServerReady;

  // Probe until the server answers so the frame never shows a browser error page.
  useEffect(() => {
    setLoaded(false);
    if (isServerReadyRef.current()) {
      setReady(url);
      return;
    }
    setReady(null);
    let settled = false;
    let controller: AbortController | undefined;
    let stop = () => {};
    stop = startVisiblePolling(async () => {
      if (settled) return;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 5000);
      try {
        const response = await fetch(url, { method: "HEAD", signal: controller.signal });
        if (!settled && response.ok) {
          settled = true;
          onServerReadyRef.current();
          setReady(url);
          stop();
        }
      } finally {
        clearTimeout(timeout);
      }
    }, 2000);
    return () => { settled = true; stop(); controller?.abort(); };
  }, [url, reloadKey]);

  return (
    <div className="stats-panel">
      {!loaded && <div className="stats-loading"><div className="spinner" /><div>{t("app.stats.loading")}</div></div>}
      {ready && (
        <iframe
          key={reloadKey}
          className="legacy-frame"
          src={ready}
          title={t("app.tabs.stats")}
          allow="clipboard-read; clipboard-write"
          onLoad={() => setLoaded(true)}
        />
      )}
    </div>
  );
}

function SettingsPopover({
  settings,
  onChange,
  onClose,
}: {
  settings: StatsSettings;
  onChange: (patch: Partial<Pick<StatsSettings, "view" | "endpoint">>) => void;
  onClose: () => void;
}) {
  const t = useTranslation();
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (ref.current && !ref.current.contains(target) && !(target as HTMLElement).closest?.(".stats-settings-toggle")) onClose();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div className="stats-settings" ref={ref} role="dialog" aria-label={t("stats.settings.title")}>
      <h3>{t("stats.settings.title")}</h3>
      <fieldset>
        <legend>{t("stats.settings.defaultView")}</legend>
        {(["native", "webapp"] as const).map((view) => (
          <label key={view} className="stats-settings-option">
            <input
              type="radio"
              name="stats-default-view"
              checked={settings.view === view}
              onChange={() => onChange({ view })}
            />
            <span>
              <strong>{t(view === "native" ? "stats.settings.desktopOption" : "stats.settings.webOption")}</strong>
              <small>{t(view === "native" ? "stats.settings.desktopHint" : "stats.settings.webHint")}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="stats-settings-field">
        <span>{t("stats.settings.webPage")}</span>
        <select value={settings.endpoint} onChange={(event) => onChange({ endpoint: event.target.value })}>
          {STATS_ENDPOINT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function StatsTab({
  active,
  prefetchRef,
}: {
  active: boolean;
  prefetchRef?: MutableRefObject<(() => void) | null>;
}) {
  const t = useTranslation();
  const [settings, setSettings] = useState<StatsSettings | null>(null);
  /** Temporary override of the saved default; cleared when the tab is left. */
  const [override, setOverride] = useState<StatsView | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [nativeMounted, setNativeMounted] = useState(false);
  const mountedRef = useRef(false);
  const serverReadyRef = useRef(new Set<string>());

  useEffect(() => {
    const off = onIpc("gsm-initialized", () => {
      serverReadyRef.current.clear();
      resetNativePrefetch();
      setReloadKey((value) => value + 1);
    });
    return () => { off(); };
  }, []);

  // Preload settings once at startup so clicking Stats doesn't wait on IPC,
  // and silently refresh whenever the tab becomes active.
  useEffect(() => {
    if (!active) {
      setOverride(null);
      setSettingsOpen(false);
      if (mountedRef.current) return;
    }
    mountedRef.current = true;
    let disposed = false;
    void invokeIpc<{ statsEndpoint?: string; singlePort?: number; statsView?: string }>("settings.getSettings")
      .then((value) => {
        if (disposed) return;
        setSettings({
          port: resolveStatsPort(value?.singlePort),
          endpoint: normalizeStatsEndpoint(value?.statsEndpoint),
          view: normalizeStatsView(value?.statsView),
        });
      })
      .catch(() => {
        if (!disposed) setSettings((current) => current ?? { port: resolveStatsPort(undefined), endpoint: "overview", view: "native" });
      });
    return () => { disposed = true; };
  }, [active]);

  const updateSettings = useCallback((patch: Partial<Pick<StatsSettings, "view" | "endpoint">>) => {
    setSettings((current) => (current ? { ...current, ...patch } : current));
    if (patch.view) setOverride(null);
    const payload: Record<string, string> = {};
    if (patch.view) payload.statsView = patch.view;
    if (patch.endpoint) payload.statsEndpoint = patch.endpoint;
    void invokeIpc("settings.saveSettings", payload).catch((error) => {
      console.error("Failed to save stats settings:", error);
    });
  }, []);

  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  const view = override ?? settings?.view ?? "native";
  const webUrl = settings ? webStatsUrl(settings.port, settings.endpoint) : null;
  const base = settings ? statsBaseUrl(settings.port) : null;
  const nativeActive = active && Boolean(settings) && view === "native" && Boolean(base);

  // Keep NativeStats mounted once opened (its polling pauses while inactive)
  // so repeat visits are instant; release it if the user switched default to webapp.
  useEffect(() => {
    if (nativeActive) {
      setNativeMounted(true);
    } else if (!active && settings?.view === "webapp") {
      setNativeMounted(false);
    }
  }, [nativeActive, active, settings?.view]);

  useEffect(() => {
    if (!prefetchRef) return;
    prefetchRef.current = () => {
      if (active || nativeMounted || !base || view !== "native") return;
      prefetchNativeWave1(base);
    };
    return () => { prefetchRef.current = null; };
  }, [prefetchRef, active, nativeMounted, base, view]);

  const isServerReady = useCallback(() => Boolean(base && serverReadyRef.current.has(base)), [base]);
  const markServerReady = useCallback(() => {
    if (base) serverReadyRef.current.add(base);
  }, [base]);

  const handleRefresh = useCallback(() => {
    if (base) serverReadyRef.current.delete(base);
    resetNativePrefetch();
    setReloadKey((value) => value + 1);
  }, [base]);

  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div className="stats-tab">
        <header className="stats-toolbar">
          <div className="stats-segmented" role="group" aria-label={t("stats.toolbar.view")}>
            {(["native", "webapp"] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={view === option ? "is-active" : ""}
                aria-pressed={view === option}
                onClick={() => setOverride(option === settings?.view ? null : option)}
              >
                {t(option === "native" ? "stats.toolbar.desktop" : "stats.toolbar.web")}
              </button>
            ))}
          </div>
          {override && settings && (
            <span className="stats-toolbar-note">
              {t("stats.toolbar.temporary")}{" "}
              <button type="button" className="stats-link-button" onClick={() => updateSettings({ view: override })}>
                {t("stats.toolbar.makeDefault")}
              </button>
            </span>
          )}
          <div className="stats-toolbar-actions">
            <button
              type="button"
              className="stats-icon-button"
              title={t("stats.toolbar.refresh")}
              aria-label={t("stats.toolbar.refresh")}
              onClick={handleRefresh}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className="stats-text-button"
              disabled={!webUrl}
              title={webUrl ?? undefined}
              onClick={() => webUrl && void invokeIpc("open-external-link", webUrl)}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              {t("stats.toolbar.openBrowser")}
            </button>
            <button
              type="button"
              className={`stats-icon-button stats-settings-toggle${settingsOpen ? " is-active" : ""}`}
              title={t("stats.settings.title")}
              aria-label={t("stats.settings.title")}
              aria-expanded={settingsOpen}
              disabled={!settings}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
                <circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
                <path d="M8 1.5v1.8M8 12.7v1.8M14.5 8h-1.8M3.3 8H1.5M12.6 3.4l-1.3 1.3M4.7 11.3l-1.3 1.3M12.6 12.6l-1.3-1.3M4.7 4.7 3.4 3.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            {settingsOpen && settings && (
              <SettingsPopover settings={settings} onChange={updateSettings} onClose={closeSettings} />
            )}
          </div>
        </header>
        <div className="stats-content">
          {active && settings && view === "webapp" && webUrl && (
            <WebStatsFrame
              url={webUrl}
              reloadKey={reloadKey}
              isServerReady={isServerReady}
              onServerReady={markServerReady}
            />
          )}
          {(nativeMounted || nativeActive) && base && (
            <div className="stats-native-scroll" hidden={view !== "native"}>
              <NativeStats
                base={base}
                active={nativeActive}
                refreshKey={reloadKey}
                onServerReady={markServerReady}
              />
            </div>
          )}
          {active && !settings && (
            <div className="stats-native-status" role="status"><div className="spinner" /><div>{t("stats.loading")}</div></div>
          )}
        </div>
      </div>
    </div>
  );
}
