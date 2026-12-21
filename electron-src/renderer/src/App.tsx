import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {invokeIpc, onIpc} from './lib/ipc';
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import type { MiningDestination } from "./types/settings";
import { SetupWizard } from "./components/SetupWizard";
import type { OnboardingSnapshot } from '../../shared/onboarding';
import { InstallSessionModal, StartupDownloads } from "./components/InstallSessionModal";
import { WhatsChangedDialog } from "./components/WhatsChangedDialog";
import { CloseBehaviorDialog, type ClosePromptChoice } from "./components/CloseBehaviorDialog";
import { TitleBar } from "./components/TitleBar";
import { DictionaryTransferNotice } from "./components/DictionaryTransferNotice";
import { GamePrivilegeNotice } from "./components/GamePrivilegeNotice";
import { LunaAlreadyAttachedNotice } from "./components/LunaAlreadyAttachedNotice";
import { CropBannerLocationContext, DesktopCropBanner, type CropBannerLocation } from "./components/CaptureCropBanner";
import { SeasonalDecorations, SeasonalTabBarDecorations } from "./components/SeasonalDecorations";
import { DEFAULT_VISIBLE_TABS, isControlledTab } from "../../shared/desktopTabs";
import { getDevPreviewTab } from "./lib/devPreview";
import { HomeTab } from "./components/tabs/HomeTab";
import { isDocumentVisible, NATIVE_VISIBILITY_EVENT } from './lib/visiblePolling';
import { getInitialDesktopSettings } from "./lib/initialSettings";
import { DeferredPanel } from './components/DeferredPanel';
import { StatsTab } from "./components/stats/StatsTab";
import { useTranslation } from "./i18n";

const OCRTab = lazy(() =>
  import("./components/tabs/OCRTab").then((m) => ({ default: m.OCRTab }))
);
const TextHookTab = lazy(() =>
  import("./components/tabs/TextHookTab").then((m) => ({ default: m.TextHookTab }))
);
const TextProcessingTab = lazy(() =>
  import("./components/tabs/TextProcessingTab").then((m) => ({ default: m.TextProcessingTab }))
);
const SpeechRecognitionTab = lazy(() =>
  import("./components/tabs/SpeechRecognitionTab").then((m) => ({ default: m.SpeechRecognitionTab }))
);
const GameAutomationTab = lazy(() =>
  import("./components/tabs/GameAutomationTab").then((m) => ({ default: m.GameAutomationTab }))
);
const SettingsTab = lazy(() =>
  import("./components/tabs/SettingsTab").then((m) => ({ default: m.SettingsTab }))
);
import { getTerminalColors, THEME_CHANGED_EVENT } from "./lib/theme";
import { createBufferedTerminalWriter } from "./lib/bufferedTerminal";
import {
  formatOriginAnsi,
  normalizeOriginSource,
  parseLogLevelFromLine,
  splitLogOrigin,
  stripAnsi,
} from "./lib/logFormat";
import { LOGS_TERMINAL_HISTORY_LIMIT, LOGS_TERMINAL_BUFFER_CHARACTERS } from "./lib/debugHistory";
import type { DesktopUpdateChangelogSnapshot } from "../../shared/changelog";
import type { InstallSessionSnapshot } from "../../shared/install_session";

type TabId =
  | "obs"
  | "ocr"
  | "texthook"
  | "textprocessing"
  | "speech"
  | "stats"
  | "launcher"
  | "settings"
  | "console";

type ChangelogDisplayMode = "update" | "manual";

const TABS: Array<{ id: TabId; labelKey: string }> = [
  { id: "obs", labelKey: "app.tabs.home" },
  { id: "ocr", labelKey: "app.tabs.ocr" },
  { id: "texthook", labelKey: "app.tabs.textHook" },
  { id: "textprocessing", labelKey: "app.tabs.textProcessing" },
  { id: "speech", labelKey: "speechRecognition.title" },
  { id: "stats", labelKey: "app.tabs.stats" },
  { id: "launcher", labelKey: "app.tabs.gameSettings" },
  { id: "settings", labelKey: "app.tabs.settings" },
  { id: "console", labelKey: "app.tabs.logs" }
];

const TAB_IDS = new Set<TabId>(TABS.map((tab) => tab.id));

const ALWAYS_VISIBLE_TABS = new Set<TabId>(["obs", "ocr", "texthook", "textprocessing", "settings"]);
// Text hooking is supported on Windows and Linux (Wine/Proton); hidden elsewhere (e.g. macOS).
const DESKTOP_HOOK_TABS = new Set<TabId>(["texthook"]);
const WINDOWS_ONLY_TABS = new Set<TabId>(["speech"]);

function getLegacyAssetPath(fileName: string): string {
  const base = import.meta.env.BASE_URL.endsWith("/")
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  return `${base}legacy/${fileName.replace(/^\/+/, "")}`;
}

function LegacyFrame({
  src,
  active,
  reloadKey = 0
}: {
  src: string;
  active: boolean;
  reloadKey?: number;
}) {
  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <iframe
        key={reloadKey}
        className="legacy-frame"
        src={src}
        title={src}
        allow="clipboard-read; clipboard-write"
      />
    </div>
  );
}

function ConsolePanel({
  active,
  onRequestConsole
}: {
  active: boolean;
  onRequestConsole: () => void;
}) {
  const t = useTranslation();
  const terminalRef = useRef<HTMLDivElement | null>(null);
  const termInstanceRef = useRef<Terminal | null>(null);
  const terminalWriterRef = useRef<ReturnType<typeof createBufferedTerminalWriter> | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const fitAddonRef = useRef<FitAddon | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadStarted = useRef(false);
  const transcribeStarted = useRef(false);
  const vadStarted = useRef(false);
  const adjustmentStarted = useRef(false);
  const updateProgressStarted = useRef(false);
  const [consoleMode, setConsoleMode] = useState<'simple' | 'advanced'>('simple');

  const replayLogsRef = useRef<(() => void) | null>(null);

  // Persist console mode changes
  const toggleConsoleMode = useCallback(() => {
    const newMode = consoleMode === 'simple' ? 'advanced' : 'simple';
    setConsoleMode(newMode);
    window.ipcRenderer.invoke('settings.saveSettings', { consoleMode: newMode });
  }, [consoleMode]);

  const openLogsFolder = useCallback(async () => {
    await window.ipcRenderer.invoke("logs.openFolder");
  }, []);

  const consoleModeRef = useRef(consoleMode);
  useEffect(() => {
    if (consoleModeRef.current === consoleMode) return;
    consoleModeRef.current = consoleMode;
    replayLogsRef.current?.();
  }, [consoleMode]);

  useEffect(() => {
    if (!terminalRef.current || termInstanceRef.current) {
      return;
    }

    const ensureTerminal = () => {
      if (termInstanceRef.current) return termInstanceRef.current;
      const term = new Terminal({
        scrollback: LOGS_TERMINAL_HISTORY_LIMIT,
        fontFamily: '"Noto Sans Mono", "IPA Gothic", "Courier New", monospace',
        fontSize: 14,
        cursorBlink: false,
        allowProposedApi: true,
        theme: {
          ...getTerminalColors(),
          cursor: "#CFF5DB"
        }
      });
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(terminalRef.current!);
      fitAddon.fit();
      termInstanceRef.current = term;
      fitAddonRef.current = fitAddon;
      term.attachCustomKeyEventHandler((event) => {
        if (event.ctrlKey && event.code === 'KeyC' && event.type === 'keydown') {
          const selection = term.getSelection();
          if (selection) { window.clipboard.writeText(selection); return false; }
        }
        return true;
      });
      return term;
    };
    const output = createBufferedTerminalWriter(
      (data) => ensureTerminal().write(data),
      () => activeRef.current && isDocumentVisible(),
      {
        maxLines: LOGS_TERMINAL_HISTORY_LIMIT,
        maxCharacters: LOGS_TERMINAL_BUFFER_CHARACTERS,
        batchIntervalMs: 16,
      },
    );
    terminalWriterRef.current = output;

    type TerminalStream = "stdout" | "stderr";
    type TerminalChannel = "basic" | "background";
    type TerminalPayload = {
      message: string;
      simpleMessage?: string;
      stream: TerminalStream;
      channel?: TerminalChannel;
      level?: string;
      source?: string;
      seq?: number;
    };

    // Keep the original events so switching to Advanced can reveal details
    // for a scan that has already finished.
    const history: TerminalPayload[] = [];
    let historyCharacters = 0;
    const seenSeqs = new Set<number>();

    const parseTerminalPayload = (
      payload: unknown,
      fallbackStream: TerminalStream
    ): TerminalPayload => {
      if (payload && typeof payload === "object" && "message" in (payload as Record<string, unknown>)) {
        const record = payload as Record<string, unknown>;
        return {
          message: String(record.message ?? ""),
          simpleMessage: typeof record.simpleMessage === "string" ? record.simpleMessage : undefined,
          stream:
            record.stream === "stderr"
              ? "stderr"
              : record.stream === "stdout"
                ? "stdout"
                : fallbackStream,
          channel: record.channel === "background" ? "background" : record.channel === "basic" ? "basic" : undefined,
          level: typeof record.level === "string" ? record.level.toUpperCase() : undefined,
          source: typeof record.source === "string" ? record.source : undefined,
          seq: typeof record.seq === "number" && Number.isFinite(record.seq) ? record.seq : undefined,
        };
      }
      return {
        message: String(payload ?? ""),
        stream: fallbackStream
      };
    };

    const inferChannel = (
      payload: TerminalPayload,
      level: string | undefined
    ): TerminalChannel => {
      if (payload.channel) {
        return payload.channel;
      }
      const normalized = (level ?? "").toUpperCase();
      if (normalized === "BACKGROUND" || normalized === "DEBUG" || normalized === "TRACE") {
        return "background";
      }
      return "basic";
    };

    const resetInlineStatus = () => {
      const hadInline =
        downloadStarted.current ||
        transcribeStarted.current ||
        vadStarted.current ||
        adjustmentStarted.current ||
        updateProgressStarted.current;
      if (hadInline) {
        output.write("\r\n");
      }
      downloadStarted.current = false;
      transcribeStarted.current = false;
      vadStarted.current = false;
      adjustmentStarted.current = false;
      updateProgressStarted.current = false;
    };

    const printDownloadStatus = (value: string, origin: string | null) => {
      const trimmed = value.trimEnd();
      if (!downloadStarted.current) {
        downloadStarted.current = true;
        output.write("\r\n");
      }
      const prefix = origin ? `${formatOriginAnsi(origin)} ` : "";
      output.write(`${prefix}\x1b[32m${trimmed}\x1b[0m\r`);
    };

    const printVADStatus = (value: string, origin: string | null) => {
      const clean = stripAnsi(value);
      if (clean.startsWith("Transcription:")) {
        if (!transcribeStarted.current) {
          output.write("\r\n");
        }
        transcribeStarted.current = true;
        vadStarted.current = false;
        adjustmentStarted.current = false;
      } else if (clean.startsWith("VAD:")) {
        if (!vadStarted.current) {
          output.write("\r\n");
        }
        vadStarted.current = true;
        transcribeStarted.current = false;
        adjustmentStarted.current = false;
      } else if (clean.startsWith("Adjustment:")) {
        if (!adjustmentStarted.current) {
          output.write("\r\n");
        }
        adjustmentStarted.current = true;
        transcribeStarted.current = false;
        vadStarted.current = false;
      }

      const prefix = origin ? `${formatOriginAnsi(origin)} ` : "";
      output.write(`${prefix}\x1b[32m${value.trimEnd()}\x1b[0m\r`);
    };

    const printUpdateProgress = (value: string, origin: string | null): boolean => {
      const clean = stripAnsi(value).trim();
      const match = clean.match(/^UpdateProgress:\s*(\d+)\/(\d+)\s*(.*)$/);
      if (!match) {
        return false;
      }
      const current = Number.parseInt(match[1], 10);
      const total = Math.max(1, Number.parseInt(match[2], 10));
      const label = (match[3] || "").trim();
      const ratio = Math.max(0, Math.min(1, current / total));
      const barWidth = 24;
      const filled = Math.round(ratio * barWidth);
      const bar = `${"#".repeat(filled)}${"-".repeat(barWidth - filled)}`;
      const percent = Math.round(ratio * 100);

      if (!updateProgressStarted.current) {
        output.write("\r\n");
      }
      updateProgressStarted.current = true;
      const prefix = origin ? `${formatOriginAnsi(origin)} ` : "";
      output.write(`\r\x1b[2K${prefix}\x1b[32mUpdate: [${bar}] ${percent}%${label ? ` ${label}` : ""}\x1b[0m`);

      if (current >= total) {
        output.write("\r\n");
        updateProgressStarted.current = false;
      }
      return true;
    };

    const writeLine = (
      body: string,
      level: string | undefined,
      stream: TerminalStream,
      origin: string | null
    ) => {
      const text = body.endsWith("\n") || body.endsWith("\r") ? body : `${body}\r\n`;
      const normalized = (level ?? "").toUpperCase();
      const isBackground = normalized === "BACKGROUND";
      const prefix = origin ? `${formatOriginAnsi(origin, isBackground)} ` : "";

      if (normalized === "ERROR" || normalized === "CRITICAL" || stream === "stderr") {
        output.write(`${prefix}\x1b[91m${text}\x1b[0m`);
        return;
      }
      if (normalized === "WARNING" || normalized === "WARN") {
        output.write(`${prefix}\x1b[33m${text}\x1b[0m`);
        return;
      }
      if (normalized === "SUCCESS") {
        output.write(`${prefix}\x1b[32m${text}\x1b[0m`);
        return;
      }
      if (isBackground) {
        output.write(`${prefix}\x1b[90m${text}\x1b[0m`);
        return;
      }
      if (normalized === "TEXT_RECEIVED") {
        output.write(`${prefix}\x1b[36m${text}\x1b[0m`);
        return;
      }
      output.write(`${prefix}\x1b[37m${text}\x1b[0m`);
    };

    const renderTerminalEvent = (event: TerminalPayload) => {
      const simple = consoleModeRef.current === "simple";
      const level = event.level ?? parseLogLevelFromLine(event.message);
      if (simple && inferChannel(event, level) === "background") {
        return;
      }

      const { origin: embeddedOrigin, rest } = splitLogOrigin(event.message);
      const origin = simple ? null : embeddedOrigin ?? normalizeOriginSource(event.source);
      const body = simple ? event.simpleMessage ?? rest : rest;
      const cleanBody = stripAnsi(body);

      if (
        cleanBody.includes("Download:") ||
        cleanBody.includes("Downloading:") ||
        cleanBody.includes("Downloaded:")
      ) {
        printDownloadStatus(body, origin);
        return;
      }

      if (
        cleanBody.startsWith("Transcription:") ||
        cleanBody.startsWith("Transcribe:") ||
        cleanBody.startsWith("VAD:") ||
        cleanBody.startsWith("Adjustment:")
      ) {
        printVADStatus(body, origin);
        return;
      }

      if (printUpdateProgress(body, origin)) {
        return;
      }

      resetInlineStatus();
      writeLine(body, level, event.stream, origin);
    };

    const eventLength = (event: TerminalPayload) => event.message.length + (event.simpleMessage?.length ?? 0);
    const handleTerminalEvent = (payload: unknown, fallbackStream: TerminalStream) => {
      const event = parseTerminalPayload(payload, fallbackStream);
      if (!event.message.trim()) return;
      if (event.seq !== undefined) {
        if (seenSeqs.has(event.seq)) return;
        seenSeqs.add(event.seq);
      }
      history.push(event);
      historyCharacters += eventLength(event);
      while (history.length > LOGS_TERMINAL_HISTORY_LIMIT || historyCharacters > LOGS_TERMINAL_BUFFER_CHARACTERS) {
        const removed = history.shift()!;
        historyCharacters -= eventLength(removed);
        if (removed.seq !== undefined) seenSeqs.delete(removed.seq);
      }
      if (event.message.includes("Python not found")) onRequestConsole();
      renderTerminalEvent(event);
    };

    replayLogsRef.current = () => {
      resetInlineStatus();
      output.clear();
      termInstanceRef.current?.reset();
      history.forEach(renderTerminalEvent);
      output.flush();
    };

    let disposed = false;
    const offStdout = window.ipcRenderer.on(
      "terminal-output",
      (_event, payload) => {
        handleTerminalEvent(payload, "stdout");
      }
    );

    const offStderr = window.ipcRenderer.on(
      "terminal-error",
      (_event, payload) => {
        handleTerminalEvent(payload, "stderr");
      }
    );

    void Promise.resolve(window.ipcRenderer.invoke("settings.getSettings"))
      .then((settings: any) => {
        if (!disposed && settings?.consoleMode === "advanced") {
          setConsoleMode("advanced");
        }
        return window.ipcRenderer.invoke("logs.getRecent");
      })
      .then((recent: unknown) => {
        if (disposed || !Array.isArray(recent)) return;
        for (const entry of recent) {
          handleTerminalEvent(entry, "stdout");
        }
      })
      .catch(() => {});

    const handleContextMenu = async (event: MouseEvent) => {
      event.preventDefault();
      const term = ensureTerminal();
      if (term.hasSelection()) {
        window.clipboard.writeText(term.getSelection());
        term.select(0, 0, 0);
        return;
      }
      window.ipcRenderer.send("terminal-data", await window.clipboard.readText());
    };

    const handleResize = () => {
      if (activeRef.current) fitAddonRef.current?.fit();
    };

    const handleThemeChange = () => {
      if (termInstanceRef.current) termInstanceRef.current.options.theme = { ...getTerminalColors(), cursor: "#CFF5DB" };
    };

    terminalRef.current.addEventListener("contextmenu", handleContextMenu);
    window.addEventListener("resize", handleResize);
    window.addEventListener(THEME_CHANGED_EVENT, handleThemeChange);
    document.addEventListener("visibilitychange", output.flush);
    window.addEventListener(NATIVE_VISIBILITY_EVENT, output.flush);

    return () => {
      disposed = true;
      replayLogsRef.current = null;
      offStdout();
      offStderr();
      window.removeEventListener("resize", handleResize);
      window.removeEventListener(THEME_CHANGED_EVENT, handleThemeChange);
      document.removeEventListener("visibilitychange", output.flush);
      window.removeEventListener(NATIVE_VISIBILITY_EVENT, output.flush);
      terminalRef.current?.removeEventListener("contextmenu", handleContextMenu);
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current);
      }
      output.dispose();
      termInstanceRef.current?.dispose();
      termInstanceRef.current = null;
      fitAddonRef.current = null;
      terminalWriterRef.current = null;
    };
  }, [onRequestConsole]);

  useEffect(() => {
    if (!active) {
      return;
    }
    terminalWriterRef.current?.flush();
    if (resizeTimerRef.current) {
      clearTimeout(resizeTimerRef.current);
    }
    resizeTimerRef.current = setTimeout(() => {
      fitAddonRef.current?.fit();
    }, 100);
  }, [active]);

  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div className="console-header">
        <button
          className="console-action-button"
          onClick={() => void openLogsFolder()}
        >
          {t("app.console.openLogsFolder")}
        </button>
        <button
          className={`console-mode-toggle ${consoleMode}`}
          onClick={toggleConsoleMode}
          data-tip={consoleMode === 'simple' ? t('app.console.modeSimpleTooltip') : t('app.console.modeAdvancedTooltip')}
        >
          {consoleMode === 'simple' ? t('app.console.modeSimple') : t('app.console.modeAdvanced')}
        </button>
      </div>
      <div className="console-container" ref={terminalRef} />
    </div>
  );
}

export default function App() {
  const [cropBannerLocation, setCropBannerLocation] = useState<CropBannerLocation | null>(null);
  const t = useTranslation();
  const platform = window.gsmEnv?.platform ?? "win32";
  const isWindows = platform === "win32";
  const isLinux = platform === "linux";
  const canTextHook = isWindows || isLinux;
  const requestedPreviewTab = getDevPreviewTab();
  const initialTab =
    requestedPreviewTab && TAB_IDS.has(requestedPreviewTab as TabId)
      ? (requestedPreviewTab as TabId)
      : "obs";
  const [activeTab, setActiveTab] = useState<TabId>(initialTab);
  const [settingsDestination, setSettingsDestination] = useState<MiningDestination>();
  const [requestedSettingsView, setRequestedSettingsView] = useState<{
    view: "obs" | "python";
    nonce: number;
  } | null>(null);
  const requestSettingsSubView = useCallback((view: "obs" | "python") => {
    setRequestedSettingsView((prev) => ({ view, nonce: (prev?.nonce ?? 0) + 1 }));
    setActiveTab("settings");
  }, []);
  useEffect(() => {
    const openObs = () => requestSettingsSubView("obs");
    const openPython = () => requestSettingsSubView("python");
    window.addEventListener("gsm-open-obs-settings", openObs);
    window.addEventListener("gsm-open-python-settings", openPython);
    return () => {
      window.removeEventListener("gsm-open-obs-settings", openObs);
      window.removeEventListener("gsm-open-python-settings", openPython);
    };
  }, [requestSettingsSubView]);
  useEffect(() => {
    if (window.gsmEnv?.shell !== "tauri") return;
    const navigate = async () => {
      const next = await window.ipcRenderer.invoke<MiningDestination | null>("settings.mining.navigation");
      if (next && typeof next.root === "string") {
        setSettingsDestination(next);
        setActiveTab("settings");
      }
    };
    const drain = () => { void navigate().catch(console.error); };
    const off = window.ipcRenderer.on("settings.mining.navigate", drain);
    drain();
    return off;
  }, []);
  const [showWizard, setShowWizard] = useState(false);
  const [wizardSession, setWizardSession] = useState(0);
  const [guideStep, setGuideStep] = useState<'game' | 'capture' | null>(null);
  const [installSession, setInstallSession] = useState<InstallSessionSnapshot | null>(null);
  const [desktopChangelog, setDesktopChangelog] =
    useState<DesktopUpdateChangelogSnapshot | null>(null);
  const [desktopChangelogMode, setDesktopChangelogMode] =
    useState<ChangelogDisplayMode>("update");
  const [desktopUpdateBackendStatus, setDesktopUpdateBackendStatus] = useState<
    "pending" | "running" | "completed" | "failed"
  >("pending");
  const initialSettings = getInitialDesktopSettings();
  const [hasCompletedSetup, setHasCompletedSetup] = useState<boolean | null>(() =>
    initialSettings ? initialSettings.hasCompletedSetup === true : null
  );
  const [visibleControlledTabs, setVisibleControlledTabs] = useState(() =>
    initialSettings?.visibleTabs
      ? initialSettings.visibleTabs.filter(isControlledTab)
      : DEFAULT_VISIBLE_TABS
  );
  const [closePromptOpen, setClosePromptOpen] = useState(false);

  const isTabVisible = useCallback(
    (tab: TabId) => {
      if (WINDOWS_ONLY_TABS.has(tab) && !isWindows) {
        return false;
      }
      if (DESKTOP_HOOK_TABS.has(tab) && !canTextHook) {
        return false;
      }
      // Explicitly opening debug logs should work even when their tab is hidden.
      if (ALWAYS_VISIBLE_TABS.has(tab) || (tab === "console" && activeTab === "console")) {
        return true;
      }
      if (isControlledTab(tab)) {
        return visibleControlledTabs.includes(tab);
      }
      return true;
    },
    [activeTab, canTextHook, isWindows, visibleControlledTabs]
  );

  const visibleTabs = useMemo(
    () => TABS.filter((tab) => isTabVisible(tab.id)),
    [isTabVisible]
  );
  const isTabVisibleRef = useRef(isTabVisible);
  const statsPrefetchRef = useRef<(() => void) | null>(null);
  const desktopChangelogRef = useRef<DesktopUpdateChangelogSnapshot | null>(null);
  const desktopChangelogModeRef = useRef<ChangelogDisplayMode>("update");
  const lastBackendUpdateStatusRef = useRef<
    "pending" | "running" | "completed" | "failed" | null
  >(null);

  useEffect(() => {
    isTabVisibleRef.current = isTabVisible;
  }, [isTabVisible]);

  useEffect(() => {
    desktopChangelogRef.current = desktopChangelog;
    desktopChangelogModeRef.current = desktopChangelogMode;
    if (desktopChangelog && desktopChangelogMode === "update") {
      if (lastBackendUpdateStatusRef.current) {
        setDesktopUpdateBackendStatus(lastBackendUpdateStatusRef.current);
        return;
      }
      setDesktopUpdateBackendStatus((current) =>
        current === "completed" || current === "failed" ? current : "pending"
      );
    } else if (!desktopChangelog) {
      setDesktopUpdateBackendStatus("pending");
    }
  }, [desktopChangelog, desktopChangelogMode]);

  const selectTab = useCallback(
    (tab: TabId) => {
      if (!isTabVisible(tab)) {
        return;
      }
      setActiveTab(tab);
      window.ipcRenderer.send("tab-changed", tab);
    },
    [isTabVisible]
  );

  const switchToConsole = useCallback(() => {
    setActiveTab("console");
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedChange = false;
    const applyVisibleTabs = (tabs?: string[]) => {
      if (disposed) return;
      setVisibleControlledTabs(tabs?.filter(isControlledTab) ?? DEFAULT_VISIBLE_TABS);
    };

    const off = window.ipcRenderer.on('settings.visibleTabsChanged', (_event, value) => {
      if (!Array.isArray(value)) return;
      receivedChange = true;
      applyVisibleTabs(value as string[]);
    });
    if (!getInitialDesktopSettings()) {
      void window.ipcRenderer
        .invoke<{ visibleTabs?: string[]; hasCompletedSetup?: boolean }>("settings.getSettings")
        .then(settings => {
          if (disposed) return;
          if (!receivedChange) applyVisibleTabs(settings?.visibleTabs);
          setHasCompletedSetup(settings?.hasCompletedSetup === true);
        })
        .catch(error => console.error('Failed to load initial desktop settings:', error));
    }
    return () => { disposed = true; off(); };
  }, []);

  useEffect(() => {
    if (!isTabVisible(activeTab)) {
      setActiveTab("obs");
    }
  }, [activeTab, isTabVisible]);

  useEffect(() => {
    const offInstalling = window.ipcRenderer.on("installing", () => {
      setActiveTab("console");
    });
    return () => offInstalling();
  }, []);

  useEffect(() => {
    const offNavigateToTab = window.ipcRenderer.on(
      "app.navigateToTab",
      (_event, requestedTab) => {
        if (requestedTab === "python" || requestedTab === "obs-settings") {
          setActiveTab("settings");
          window.dispatchEvent(new Event(requestedTab === "python" ? "gsm-open-python-settings" : "gsm-open-obs-settings"));
          return;
        }
        if (typeof requestedTab === "string" && TAB_IDS.has(requestedTab as TabId)) {
          const tab = requestedTab as TabId;
          if (isTabVisibleRef.current(tab)) {
            setActiveTab(tab);
          }
        }
      }
    );

    return () => offNavigateToTab();
  }, []);

  useEffect(() => {
    let disposed = false;

    void window.ipcRenderer
      .invoke<DesktopUpdateChangelogSnapshot | null>(
        "changelog.getPendingDesktopUpdate"
      )
      .then((snapshot) => {
        if (!disposed) {
          setDesktopChangelogMode("update");
          setDesktopChangelog(snapshot);
        }
      });

    const offSnapshot = window.ipcRenderer.on(
      "changelog.snapshot",
      (_event, payload) => {
        if (payload && typeof payload === "object") {
          setDesktopChangelogMode("update");
          setDesktopChangelog(payload as DesktopUpdateChangelogSnapshot);
        } else {
          setDesktopChangelog(null);
        }
      }
    );

    const offManualSnapshot = window.ipcRenderer.on(
      "changelog.manualSnapshot",
      (_event, payload) => {
        if (payload && typeof payload === "object") {
          setDesktopChangelogMode("manual");
          setDesktopChangelog(payload as DesktopUpdateChangelogSnapshot);
        } else {
          setDesktopChangelog(null);
        }
      }
    );

    return () => {
      disposed = true;
      offSnapshot();
      offManualSnapshot();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedLiveSnapshot = false;
    let revision = 0;

    const applySnapshot = (snapshot: InstallSessionSnapshot | null) => {
      if (snapshot?.revision != null && snapshot.revision < revision) return;
      revision = snapshot?.revision ?? revision;
      if (snapshot?.origin === "backend_update") {
        // Remember terminal results even if the changelog has not loaded yet.
        lastBackendUpdateStatusRef.current = snapshot.status;
        if (desktopChangelogRef.current && desktopChangelogModeRef.current === "update") {
          setDesktopUpdateBackendStatus(snapshot.status);
        }
      }
      setInstallSession(snapshot?.status === "completed" ? null : snapshot);
    };
    const onSnapshot = (_event: unknown, payload: unknown) => {
      receivedLiveSnapshot = true;
      applySnapshot(payload as InstallSessionSnapshot);
    };
    const offSnapshot = onIpc(
      "install-session.snapshot",
      onSnapshot
    );
    const offFinished = onIpc(
      "install-session.finished",
      onSnapshot
    );

    void invokeIpc<InstallSessionSnapshot | null>("install-session.getActive")
      .then((snapshot) => {
        // A response captured before a finish/retry must not overwrite that event.
        if (!disposed && !receivedLiveSnapshot) applySnapshot(snapshot);
      });

    return () => {
      disposed = true;
      offSnapshot();
      offFinished();
    };
  }, []);

  const retryInstallSession = useCallback(async () => {
    if (installSession) await invokeIpc("install-session.retry", {sessionId:installSession.id, attempt:installSession.attempt ?? 1});
  }, [installSession]);

  const openInstallLogs = useCallback(async () => {
    await window.ipcRenderer.invoke("logs.openFolder");
  }, []);

  useEffect(() => {
    const offClosePrompt = window.ipcRenderer.on(
      "window.closePromptRequested",
      () => {
        setClosePromptOpen(true);
      }
    );
    return () => offClosePrompt();
  }, []);

  const resolveClosePrompt = useCallback(
    async (action: ClosePromptChoice, remember: boolean) => {
      const result = await window.ipcRenderer.invoke<{ success?: boolean }>(
        "window.resolveClosePrompt",
        { action, remember }
      );
      if (result?.success !== false) {
        setClosePromptOpen(false);
      }
    },
    []
  );

  const quitInstallFlow = useCallback(() => {
    window.ipcRenderer.send("app-close");
  }, []);

  const closeDesktopChangelog = useCallback(async () => {
    if (desktopChangelogModeRef.current === "manual") {
      await window.ipcRenderer.invoke("changelog.clearManualDisplay");
      setDesktopChangelog(null);
      return;
    }

    const toVersion = desktopChangelogRef.current?.toVersion;
    const result = await window.ipcRenderer.invoke<{ success?: boolean }>(
      "changelog.markDesktopUpdateSeen",
      toVersion
    );
    if (result?.success !== false) {
      setDesktopChangelog(null);
    }
  }, []);

  const shouldShowInstallSessionModal = installSession?.origin === "repair" || installSession?.origin === "reset_dependencies";
  const startupDownloads = installSession?.origin === "startup" && hasCompletedSetup === false
    ? <StartupDownloads snapshot={installSession} onRetry={() => void retryInstallSession()} onOpenLogs={() => void openInstallLogs()} />
    : null;
  const wizardVisible = showWizard && !shouldShowInstallSessionModal && !desktopChangelog;
  const guideWorkspace = useCallback((step: 'game' | 'capture' | null) => {
    setGuideStep(step);
    if (step === 'game') selectTab('obs');
  }, [selectTab]);

  useEffect(() => {
    const info = {
      platform,
      isWindows: platform === "win32",
      isMac: platform === "darwin",
      isLinux: platform === "linux",
      detectedAt: Date.now()
    };
    void window.ipcRenderer.invoke("state.set", "systemInfo", info);
  }, [platform]);

  useEffect(() => {
    let disposed = false;
    void window.ipcRenderer.invoke<OnboardingSnapshot>('settings.onboarding.get')
      .then(snapshot => { if (!disposed && snapshot.progress.status === 'active') setShowWizard(true); })
      .catch(() => { /* Setup remains available from Settings if startup is interrupted. */ });
    return () => { disposed = true; };
  }, []);

  return (
    <CropBannerLocationContext.Provider value={setCropBannerLocation}>
    <div className="app-root">
      <TitleBar />
      <header className="tab-bar">
        <div className="tab-buttons">
          {visibleTabs.map((tab) => (
            <button
              key={tab.id}
              className={`tab-button ${activeTab === tab.id ? "active" : ""}`}
              data-setup-target={((guideStep === 'capture' && (tab.id === 'texthook' || tab.id === 'ocr')) ||
                (guideStep === 'game' && activeTab !== 'obs' && tab.id === 'obs')) || undefined}
              aria-describedby={guideStep === 'capture' && (tab.id === 'texthook' || tab.id === 'ocr') ? 'setup-guide-hint' : undefined}
              onClick={() => selectTab(tab.id)}
              onPointerEnter={tab.id === "stats" ? () => statsPrefetchRef.current?.() : undefined}
              onPointerDown={tab.id === "stats" ? () => statsPrefetchRef.current?.() : undefined}
              onFocus={tab.id === "stats" ? () => statsPrefetchRef.current?.() : undefined}
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
        <SeasonalTabBarDecorations />
      </header>

      <div className="app-banners">
        <DictionaryTransferNotice />
        <GamePrivilegeNotice />
        <LunaAlreadyAttachedNotice
          showOpenTextHook={canTextHook && activeTab !== "texthook"}
          onOpenTextHook={() => selectTab("texthook")}
        />
        <DesktopCropBanner location={cropBannerLocation} />
      </div>
      {wizardVisible ? (
        <SetupWizard key={wizardSession} onComplete={() => setShowWizard(false)}
          onGuideStep={guideWorkspace} canTextHook={canTextHook} downloads={startupDownloads} />
      ) : startupDownloads}
      <main className="tab-content-area">
        <HomeTab active={activeTab === "obs"} onNavigateTab={selectTab} guideAddGame={guideStep === 'game'} />
        <DeferredPanel active={activeTab === 'ocr'}>
          <Suspense fallback={null}><OCRTab active={activeTab === "ocr"} /></Suspense>
        </DeferredPanel>
        {canTextHook ? (
          <DeferredPanel active={activeTab === 'texthook'}>
            <Suspense fallback={null}>
              <TextHookTab
                active={activeTab === "texthook"}
                onNavigateTab={selectTab}
              />
            </Suspense>
          </DeferredPanel>
        ) : null}
        <DeferredPanel active={activeTab === 'textprocessing'}>
          <Suspense fallback={null}><TextProcessingTab active={activeTab === "textprocessing"} /></Suspense>
        </DeferredPanel>
        {isWindows ? (
          <DeferredPanel active={activeTab === 'speech'}>
            <Suspense fallback={null}><SpeechRecognitionTab active={activeTab === "speech"} /></Suspense>
          </DeferredPanel>
        ) : null}
        <StatsTab active={activeTab === "stats"} prefetchRef={statsPrefetchRef} />
        <DeferredPanel active={activeTab === 'launcher'}>
          <Suspense fallback={null}><GameAutomationTab active={activeTab === "launcher"} /></Suspense>
        </DeferredPanel>
        <DeferredPanel active={activeTab === 'settings'}>
          <Suspense fallback={null}>
            <SettingsTab
              active={activeTab === "settings"}
              destination={settingsDestination}
              requestedView={requestedSettingsView}
              onRequestConsole={switchToConsole}
              onOpenSetup={() => {
                setWizardSession(value => value + 1);
                setShowWizard(true);
              }}
            />
          </Suspense>
        </DeferredPanel>
        <ConsolePanel
          active={activeTab === "console"}
          onRequestConsole={switchToConsole}
        />
        <SeasonalDecorations />
      </main>
      {shouldShowInstallSessionModal && installSession ? (
        <InstallSessionModal
          snapshot={installSession}
          onRetry={() => void retryInstallSession()}
          onOpenLogs={() => void openInstallLogs()}
          onQuit={quitInstallFlow}
        />
      ) : null}
      {desktopChangelog ? (
        <WhatsChangedDialog
          changelog={desktopChangelog}
          installSession={installSession}
          backendStatus={desktopUpdateBackendStatus}
          requiresBackendSync={desktopChangelogMode === "update" && window.gsmEnv?.pythonBackend !== false}
          onContinue={() => void closeDesktopChangelog()}
          onRetry={() => void retryInstallSession()}
          onOpenLogs={() => void openInstallLogs()}
          onQuit={quitInstallFlow}
        />
      ) : null}
      {closePromptOpen ? (
        <CloseBehaviorDialog
          onSelect={resolveClosePrompt}
          onCancel={() => setClosePromptOpen(false)}
        />
      ) : null}
    </div>
    </CropBannerLocationContext.Provider>
  );
}
