import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { startVisiblePolling } from "../../lib/visiblePolling";
import { useTranslation } from "../../i18n";
import type { StatsView } from "../../types/models";
import type { StatsPreference } from "../../types/settings";
import { WorkspaceIcon } from "../Workspace";
import { handlesOwnMenu, menuSelection, menuTarget, useContextMenu } from "../ContextMenu";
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

interface PreferenceRequest {
  field: StatsPreference;
}

function StatsWaiting({ onRetry, onOpenLogs }: { onRetry: () => void; onOpenLogs?: () => void }) {
  const t = useTranslation();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 8000);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div className="stats-native-status" role="status">
      {slow ? (
        <>
          <h2>{t("stats.waiting")}</h2>
          <p>{t("stats.tryLater")}</p>
          <div className="stats-recovery-actions">
            <button type="button" className="stats-text-button" onClick={onRetry}>
              <WorkspaceIcon name="updates" />{t("stats.toolbar.refresh")}
            </button>
            {onOpenLogs && <button type="button" className="stats-text-button" onClick={onOpenLogs}>
              {t("stats.logs")}
            </button>}
          </div>
        </>
      ) : <><div className="spinner" /><div>{t("stats.loading")}</div></>}
    </div>
  );
}

function WebStatsFrame({
  url,
  loading,
  reloadKey,
  isServerReady,
  onServerReady,
}: {
  url: string;
  loading: ReactNode;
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
      {!loaded && <div className="stats-loading">{loading}</div>}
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
  request,
  saving,
  error,
  onChange,
  onClose,
}: {
  settings: StatsSettings;
  request: PreferenceRequest;
  saving: boolean;
  error: string | null;
  onChange: (patch: Partial<Pick<StatsSettings, "view" | "endpoint">>) => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const t = useTranslation();
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>(request.field === "stats-target" ? "select" : "input:checked")?.focus();
  }, [request]);
  useEffect(() => {
    const outside = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && !ref.current?.contains(target) && !target.closest(".stats-settings-toggle")) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        onClose(true);
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div className="stats-settings" id="stats-preferences" ref={ref} role="dialog" aria-busy={saving} aria-label={t("stats.settings.title")}>
      <h3>{t("stats.settings.title")}</h3>
      <fieldset id="stats-view" aria-disabled={saving}>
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
        <select id="stats-target" aria-disabled={saving} value={settings.endpoint} onChange={(event) => onChange({ endpoint: event.target.value })}>
          {STATS_ENDPOINT_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{t(option.labelKey)}</option>
          ))}
        </select>
      </label>
      {error && <p className="stats-stale" role="alert">{error}</p>}
    </div>
  );
}

export function StatsTab({
  active,
  prefetchRef,
  requestedPreference,
  onOpenLogs,
  onOpenReader,
}: {
  active: boolean;
  prefetchRef?: MutableRefObject<(() => void) | null>;
  requestedPreference?: PreferenceRequest;
  onOpenLogs?: () => void;
  onOpenReader?: () => void;
}) {
  const t = useTranslation();
  const [settings, setSettings] = useState<StatsSettings | null>(null);
  const { menu, showMenu } = useContextMenu(active);
  /** Temporary override of the saved default; cleared when the tab is left. */
  const [override, setOverride] = useState<StatsView | null>(null);
  const [preferences, setPreferences] = useState<PreferenceRequest | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<"stats.saveFailed" | "stats.openFailed" | null>(null);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const requestHandled = useRef<PreferenceRequest | undefined>(undefined);
  const settingsRevision = useRef(0);

  useEffect(() => {
    if (active && requestedPreference && requestedPreference !== requestHandled.current) {
      requestHandled.current = requestedPreference;
      setPreferences(requestedPreference);
    }
  }, [active, requestedPreference]);
  const [reloadKey, setReloadKey] = useState(0);
  const [settingsRetry, setSettingsRetry] = useState(0);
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
      setPreferences(null);
      setProblem(null);
      if (mountedRef.current) return;
    }
    mountedRef.current = true;
    const revision = ++settingsRevision.current;
    let disposed = false;
    void invokeIpc<{ statsEndpoint?: string; singlePort?: number; statsView?: string }>("settings.getSettings")
      .then((value) => {
        if (disposed || settingsRevision.current !== revision) return;
        setSettings({
          port: resolveStatsPort(value?.singlePort),
          endpoint: normalizeStatsEndpoint(value?.statsEndpoint),
          view: normalizeStatsView(value?.statsView),
        });
      })
      .catch(() => {
        if (!disposed && settingsRevision.current === revision) setSettings((current) => current ?? { port: resolveStatsPort(undefined), endpoint: "overview", view: "native" });
      });
    return () => { disposed = true; };
  }, [active, settingsRetry]);

  const updateSettings = async (patch: Partial<Pick<StatsSettings, "view" | "endpoint">>) => {
    if (saving || !settings) return;
    const revision = ++settingsRevision.current;
    setProblem(null);
    setSaving(true);
    try {
      const result = await invokeIpc<{ success?: boolean }>("settings.saveSettings",
        patch.view ? { statsView: patch.view } : { statsEndpoint: patch.endpoint });
      if (result?.success === false) throw new Error("Stats preference rejected");
      if (revision !== settingsRevision.current) return;
      setSettings(current => current && { ...current, ...patch });
      if (patch.view) setOverride(null);
    } catch {
      if (revision === settingsRevision.current) setProblem("stats.saveFailed");
    } finally {
      setSaving(false);
    }
  };

  const closeSettings = useCallback((restoreFocus = false) => {
    setPreferences(null);
    if (restoreFocus) settingsTrigger.current?.focus();
  }, []);

  const view = override ?? settings?.view ?? "native";
  const switchView = (option: StatsView) => setOverride(option === settings?.view ? null : option);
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
    setProblem(null);
    if (base) serverReadyRef.current.delete(base);
    else setSettingsRetry(value => value + 1);
    resetNativePrefetch();
    setReloadKey((value) => value + 1);
  }, [base]);

  const openBrowser = async () => {
    if (!webUrl) return;
    setProblem(null);
    try {
      const result = await invokeIpc<{ success?: boolean }>("open-external-link", webUrl);
      if (result?.success === false) setProblem("stats.openFailed");
    } catch {
      setProblem("stats.openFailed");
    }
  };
  const loading = active && <StatsWaiting key={reloadKey} onRetry={handleRefresh} onOpenLogs={onOpenLogs} />;

  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div className="stats-tab" onContextMenu={event => {
        if (handlesOwnMenu(event) || !(event.target instanceof Element) ||
            event.target.closest('[role="dialog"]') || menuSelection(event.target)) return;
        showMenu({
          target: menuTarget(event, event.target.closest("button") ?? event.currentTarget),
          label: t("app.tabs.stats"),
          groups: [
            [{ icon: "updates", label: t("stats.toolbar.refresh"), run: handleRefresh },
              { icon: "layout", label: t(view === "native" ? "stats.settings.webOption" : "stats.settings.desktopOption"),
                disabled: saving || !settings, run: () => switchView(view === "native" ? "webapp" : "native") },
              { icon: "settings", label: t("stats.settings.title"), disabled: !settings,
                run: () => setPreferences({ field: "stats-view" }) }],
            [webUrl !== null && { icon: "external", label: t("stats.toolbar.openBrowser"), run: openBrowser },
              webUrl !== null && { icon: "link", label: t("app.context.copyLink"), run: () => window.clipboard.writeText(webUrl) }],
          ],
        });
      }}>
        {menu}
        <header className="stats-toolbar">
          <h1>{t("app.tabs.stats")}</h1>
          <div className="stats-segmented" role="group" aria-label={t("stats.toolbar.view")}>
            {(["native", "webapp"] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={view === option ? "is-active" : ""}
                aria-pressed={view === option}
                disabled={saving || !settings}
                onClick={() => switchView(option)}
              >
                {t(option === "native" ? "stats.toolbar.desktop" : "stats.toolbar.web")}
              </button>
            ))}
          </div>
          {override && settings && (
            <button type="button" className="stats-link-button" disabled={saving}
              aria-description={t("stats.toolbar.temporary")} onClick={() => void updateSettings({ view: override })}>
              {t("stats.toolbar.makeDefault")}
            </button>
          )}
          <div className="stats-toolbar-actions">
            <button type="button" className="stats-icon-button" aria-label={t("stats.toolbar.refresh")} onClick={handleRefresh}>
              <WorkspaceIcon name="updates" />
            </button>
            <button type="button" className="stats-text-button" disabled={!webUrl}
              aria-label={t("stats.toolbar.openBrowser")} onClick={() => void openBrowser()}>
              <WorkspaceIcon name="external" /><span>{t("stats.toolbar.openBrowser")}</span>
            </button>
            <button type="button" ref={settingsTrigger} className={`stats-icon-button stats-settings-toggle${preferences ? " is-active" : ""}`}
              aria-label={t("stats.settings.title")} aria-haspopup="dialog" aria-expanded={!!preferences}
              aria-controls={preferences ? "stats-preferences" : undefined} disabled={!settings}
              onClick={() => setPreferences(open => open ? null : { field: "stats-view" })}>
              <WorkspaceIcon name="settings" />
            </button>
            {preferences && settings && (
              <SettingsPopover settings={settings} request={preferences} saving={saving} error={problem && t(problem)}
                onChange={updateSettings} onClose={closeSettings} />
            )}
          </div>
        </header>
        {problem && !preferences && <div className="stats-stale" role="alert">{t(problem)}</div>}
        <div className="stats-content">
          {active && settings && view === "webapp" && webUrl && (
            <WebStatsFrame
              url={webUrl}
              loading={loading}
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
                loading={nativeActive && loading}
                onOpenReader={onOpenReader}
                refreshKey={reloadKey}
                onServerReady={markServerReady}
              />
            </div>
          )}
          {active && !settings && loading}
        </div>
      </div>
    </div>
  );
}
