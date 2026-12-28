import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_VISIBLE_TABS, isControlledTab } from "../../../../shared/desktopTabs";
import { useLocale } from "../../i18n";
import { invokeIpc, onIpc, sendIpc } from "../../lib/ipc";
import { DEFAULT_THEME, normalizeTheme, THEME_CHANGED_EVENT } from "../../lib/theme";
import type { AppSettings, WindowCloseAction } from "../../types/models";

const DEFAULT_SETTINGS: AppSettings = {
  autoUpdateGSMApp: false,
  pullPreReleases: false,
  iconStyle: "gsm",
  startConsoleMinimized: false,
  customPythonPackage: "GameSentenceMiner",
  runOverlayOnStartup: false,
  runOverlayWithActiveGame: false,
  windowCloseAction: "ask",
  quitOnWindowClose: false,
  textCaptureWizardEnabled: true,
  visibleTabs: DEFAULT_VISIBLE_TABS,
  statsEndpoint: "overview",
  statsView: "native",
  databaseBackupEnabled: false,
  databaseBackupDirectory: "",
  databaseBackupRetentionCount: 2,
  singlePort: 7275,
  locale: "en",
  theme: DEFAULT_THEME,
  showTitlebarThemeButton: true,
  seasonalEffectsDisabled: false,
};

function normalizeSettings(value: Partial<AppSettings> | null | undefined): AppSettings {
  if (!value) {
    return { ...DEFAULT_SETTINGS };
  }

  const visibleTabs = Array.isArray(value.visibleTabs)
    ? value.visibleTabs.filter(isControlledTab)
    : DEFAULT_SETTINGS.visibleTabs;
  const windowCloseAction: WindowCloseAction =
    value.windowCloseAction === "ask" ||
    value.windowCloseAction === "tray" ||
    value.windowCloseAction === "quit"
      ? value.windowCloseAction
      : value.quitOnWindowClose
        ? "quit"
        : "ask";

  return {
    ...DEFAULT_SETTINGS,
    ...value,
    visibleTabs,
    windowCloseAction,
    quitOnWindowClose: windowCloseAction === "quit",
    customPythonPackage: value.customPythonPackage || DEFAULT_SETTINGS.customPythonPackage,
    statsEndpoint: value.statsEndpoint || DEFAULT_SETTINGS.statsEndpoint,
    statsView: value.statsView === "webapp" ? "webapp" : "native",
    databaseBackupDirectory:
      typeof value.databaseBackupDirectory === "string"
        ? value.databaseBackupDirectory
        : DEFAULT_SETTINGS.databaseBackupDirectory,
    databaseBackupRetentionCount:
      typeof value.databaseBackupRetentionCount === "number" &&
      Number.isFinite(value.databaseBackupRetentionCount)
        ? Math.max(1, Math.min(1000, Math.trunc(value.databaseBackupRetentionCount)))
        : DEFAULT_SETTINGS.databaseBackupRetentionCount,
    locale: value.locale || DEFAULT_SETTINGS.locale,
    theme: value.theme || DEFAULT_SETTINGS.theme,
    showTitlebarThemeButton: value.showTitlebarThemeButton !== false,
    seasonalEffectsDisabled: value.seasonalEffectsDisabled === true,
  };
}

type Snapshot = Partial<AppSettings> & { isDev?: boolean };
type Status = "loading" | "ready" | "saving" | "loadFailed" | "saveFailed";
type Patch = Partial<AppSettings> | ((current: AppSettings) => Partial<AppSettings>);

export function useDesktopPreferences(active: boolean) {
  const [, setLocale] = useLocale();
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [isDevBuild, setIsDevBuild] = useState(false);
  const [status, setStatus] = useState<Status>("loading");
  const current = useRef(settings);
  const revision = useRef(0);
  const writing = useRef(false);
  const pending = useRef<Partial<AppSettings>>({});

  const apply = useCallback((patch: Partial<AppSettings>) => {
    current.current = { ...current.current, ...patch };
    setSettings(current.current);
  }, []);

  const load = useCallback(async () => {
    if (writing.current || Object.keys(pending.current).length) return;
    const request = ++revision.current;
    setStatus(previous => previous === "loadFailed" ? "loading" : previous);
    try {
      const snapshot = await invokeIpc<Snapshot>("settings.getSettings");
      if (request !== revision.current) return;
      if (!snapshot || typeof snapshot !== "object") throw new Error("Missing desktop preferences");
      const normalized = normalizeSettings(snapshot);
      setIsDevBuild(Boolean(snapshot.isDev));
      apply(normalized);
      setLocale(normalized.locale);
      setStatus("ready");
    } catch {
      if (request === revision.current) setStatus("loadFailed");
    }
  }, [apply, setLocale]);

  useEffect(() => {
    if (active) void load();
    return () => { ++revision.current; };
  }, [active, load]);

  // One writer, with only the changed fields. Other windows also write desktop
  // preferences, and a full snapshot can undo their changes or a newer edit.
  const flush = useCallback(async () => {
    if (writing.current) return;
    writing.current = true;
    ++revision.current;
    setStatus("saving");
    try {
      while (Object.keys(pending.current).length) {
        const patch = pending.current;
        pending.current = {};
        try {
          const result = await invokeIpc<{ success?: boolean; settings?: Snapshot }>("settings.saveSettings", patch);
          if (result?.success !== true) throw new Error("Preferences not saved");
          // A response can contain the entire settings document. Accept normalization
          // only for the fields we sent, and only if they haven't changed since.
          if (result.settings) {
            const normalized = normalizeSettings({ ...current.current, ...result.settings });
            const keys = Object.keys(patch) as (keyof AppSettings)[];
            const confirmed = keys.filter(key => !(key in pending.current) && current.current[key] === patch[key]);
            apply(Object.fromEntries(confirmed.map(key => [key, normalized[key]])));
          }
        } catch {
          pending.current = { ...patch, ...pending.current };
          setStatus("saveFailed");
          return;
        }
      }
      setStatus("ready");
    } finally {
      writing.current = false;
    }
  }, [apply]);

  const patchSettings = useCallback((patch: Patch) => {
    const changes = typeof patch === "function" ? patch(current.current) : patch;
    apply(changes);
    if (changes.iconStyle) sendIpc("settings.iconStyleChanged", changes.iconStyle);
    pending.current = { ...pending.current, ...changes };
    void flush();
  }, [apply, flush]);

  useEffect(() => {
    const offClose = onIpc("settings.windowCloseActionChanged", (_event, action) => {
      if (!("windowCloseAction" in pending.current) && (action === "ask" || action === "tray" || action === "quit")) {
        apply({ windowCloseAction: action, quitOnWindowClose: action === "quit" });
      }
    });
    const syncTheme = (value: unknown) => {
      if (typeof value === "string" && !("theme" in pending.current)) apply({ theme: normalizeTheme(value) });
    };
    const onThemeEvent = (event: Event) => syncTheme((event as CustomEvent<string>).detail);
    window.addEventListener(THEME_CHANGED_EVENT, onThemeEvent);
    const offTheme = onIpc("settings.themeChanged", (_event, value) => syncTheme(value));
    const offThemeButton = onIpc("settings.showTitlebarThemeButtonChanged", (_event, visible) => {
      if (typeof visible === "boolean" && !("showTitlebarThemeButton" in pending.current)) {
        apply({ showTitlebarThemeButton: visible });
      }
    });
    return () => {
      offClose();
      window.removeEventListener(THEME_CHANGED_EVENT, onThemeEvent);
      offTheme();
      offThemeButton();
    };
  }, [apply]);

  return { settings, isDevBuild, patchSettings, status, retry: status === "loadFailed" ? load : flush };
}
