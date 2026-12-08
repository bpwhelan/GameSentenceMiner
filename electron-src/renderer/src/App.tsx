import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {invokeIpc, onIpc} from './lib/ipc';
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { GameAutomationTab } from "./components/tabs/GameAutomationTab";
import type { MiningDestination } from "./types/settings";
import { SettingsTab } from "./components/tabs/SettingsTab";
import { SetupWizard } from "./components/SetupWizard";
import type { OnboardingSnapshot } from '../../shared/onboarding';
import { InstallSessionModal, StartupDownloads } from "./components/InstallSessionModal";
import { WhatsChangedDialog } from "./components/WhatsChangedDialog";
import { AppUpdateNotice } from "./components/AppUpdateNotice";
import { DictionaryTransferNotice } from "./components/DictionaryTransferNotice";
import { GamePrivilegeNotice } from "./components/GamePrivilegeNotice";
import { CropBannerLocationContext, DesktopCropBanner, type CropBannerLocation } from "./components/CaptureCropBanner";
import { SeasonalDecorations } from "./components/SeasonalDecorations";
import type { ControlledTab } from "./types/models";
import { OCRTab } from "./components/tabs/OCRTab";
import { getDevPreviewTab } from "./lib/devPreview";
import { TextHookTab } from "./components/tabs/TextHookTab";
import { TextProcessingTab } from "./components/tabs/TextProcessingTab";
import { HomeTab } from "./components/tabs/HomeTab";
import { isDocumentVisible, NATIVE_VISIBILITY_EVENT, startVisiblePolling } from './lib/visiblePolling';
import { DeferredPanel } from './components/DeferredPanel';
import { SpeechRecognitionTab } from "./components/tabs/SpeechRecognitionTab";
import { useTranslation } from "./i18n";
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
  { id: "speech", labelKey: "app.tabs.speech" },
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
const CONTROLLABLE_TABS: ControlledTab[] = [
  "speech",
  "launcher",
  "stats",
  "console"
];
const DEFAULT_VISIBLE_TABS: ControlledTab[] = [
  "launcher",
  "stats",
  "console"
];

function isControlledTab(tab: TabId): tab is ControlledTab {
  return CONTROLLABLE_TABS.includes(tab as ControlledTab);
}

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

function StatsPanel({ active }: { active: boolean }) {
  const t = useTranslation();
  const [iframeSrc, setIframeSrc] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const off = window.ipcRenderer.on('gsm-initialized', () => {
      setIframeSrc(null);
      setReloadKey(value => value + 1);
    });
    return () => { off(); };
  }, []);

  useEffect(() => {
    setIframeSrc(null);
    if (!active) return;
    let disposed = false;
    let settled = false;
    let controller: AbortController | undefined;
    let url: string | undefined;
    let stop = () => {};
    setIsLoading(true);
    const refresh = async () => {
      if (!url) {
        const settings = await window.ipcRenderer.invoke<{ statsEndpoint?: string; singlePort?: number }>('settings.getSettings');
        const port = typeof settings?.singlePort === 'number' && Number.isFinite(settings.singlePort) && settings.singlePort > 0
          ? Math.trunc(settings.singlePort) : 7275;
        const endpoint = (settings?.statsEndpoint ?? 'overview').trim().replace(/^\/+/, '') || 'overview';
        url = `http://localhost:${port}/${endpoint}`;
      }
      if (disposed || settled) return;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 5000);
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (!disposed && !settled && response.ok) {
          settled = true;
          setIframeSrc(url);
          stop();
        }
      } finally { clearTimeout(timeout); }
    };
    stop = startVisiblePolling(refresh, 2000);
    return () => { disposed = true; stop(); controller?.abort(); };
  }, [active, reloadKey]);

  return (
    <div className={`tab-panel ${active ? 'active' : ''}`}>
      <div className="stats-panel">
        {active && isLoading && <div className="stats-loading"><div className="spinner" /><div>{t('app.stats.loading')}</div></div>}
        {active && iframeSrc && <iframe key={reloadKey} className="legacy-frame" src={iframeSrc} title="stats"
          allow="clipboard-read; clipboard-write" onLoad={() => setIsLoading(false)} />}
      </div>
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
  const [hasCompletedSetup, setHasCompletedSetup] = useState<boolean | null>(null);
  const [visibleControlledTabs, setVisibleControlledTabs] = useState<
    Record<ControlledTab, boolean>
  >({
    speech: false,
    launcher: true,
    stats: true,
    console: true
  });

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
        return visibleControlledTabs[tab];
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
      const configured =
        tabs?.filter((entry): entry is ControlledTab =>
          CONTROLLABLE_TABS.includes(entry as ControlledTab)
        ) ?? DEFAULT_VISIBLE_TABS;

      const next: Record<ControlledTab, boolean> = {
        speech: false,
        launcher: false,
        stats: false,
        console: false
      };
      for (const tab of configured) {
        next[tab] = true;
      }
      setVisibleControlledTabs(next);
    };

    const off = window.ipcRenderer.on('settings.visibleTabsChanged', (_event, value) => {
      if (!Array.isArray(value)) return;
      receivedChange = true;
      applyVisibleTabs(value as string[]);
    });
    void window.ipcRenderer.invoke<{visibleTabs?: string[]}>("settings.getSettings")
      .then(settings => { if (!receivedChange) applyVisibleTabs(settings?.visibleTabs); })
      .catch(error => console.error('Failed to load visible tabs:', error));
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

  useEffect(() => {
    let disposed = false;

    void window.ipcRenderer
      .invoke<{ hasCompletedSetup?: boolean }>("settings.getSettings")
      .then((settings) => {
        if (!disposed) {
          setHasCompletedSetup(settings?.hasCompletedSetup === true);
        }
      });

    return () => {
      disposed = true;
    };
  }, []);

  const retryInstallSession = useCallback(async () => {
    if (installSession) await invokeIpc("install-session.retry", {sessionId:installSession.id, attempt:installSession.attempt ?? 1});
  }, [installSession]);

  const openInstallLogs = useCallback(async () => {
    await window.ipcRenderer.invoke("logs.openFolder");
  }, []);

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
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>
        <div className="header-links">
          <AppUpdateNotice />
          <button
            className="icon-link"
            aria-label={t("app.header.github")}
            onClick={() =>
              void window.ipcRenderer.invoke(
                "open-external",
                "https://github.com/bpwhelan/GameSentenceMiner"
              )
            }
          >
            <svg height="32" width="32" viewBox="0 0 24 24" fill="#888">
              <path d="M12 2C6.477 2 2 6.484 2 12.021c0 4.428 2.865 8.184 6.839 9.504.5.092.682-.217.682-.483 0-.237-.009-.868-.014-1.703-2.782.605-3.369-1.342-3.369-1.342-.454-1.157-1.11-1.465-1.11-1.465-.908-.62.069-.608.069-.608 1.004.07 1.532 1.032 1.532 1.032.892 1.53 2.341 1.088 2.91.832.091-.647.35-1.088.636-1.339-2.221-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.025A9.564 9.564 0 0 1 12 6.844c.85.004 1.705.115 2.504.337 1.909-1.295 2.748-1.025 2.748-1.025.546 1.378.202 2.397.1 2.65.64.7 1.028 1.595 1.028 2.688 0 3.847-2.337 4.695-4.566 4.944.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.749 0 .268.18.579.688.481C19.138 20.2 22 16.448 22 12.021 22 6.484 17.523 2 12 2z" />
            </svg>
          </button>
          <button
            className="icon-link"
            aria-label={t("app.header.discord")}
            onClick={() =>
              void window.ipcRenderer.invoke(
                "open-external",
                "https://discord.gg/yP8Qse6bb8"
              )
            }
          >
            <svg height="32" width="32" viewBox="0 0 24 24" fill="#888">
              <path d="M20.317 4.369A19.791 19.791 0 0 0 16.885 3.2a.074.074 0 0 0-.079.037c-.34.607-.719 1.396-.984 2.013a18.524 18.524 0 0 0-5.614 0 12.51 12.51 0 0 0-.997-2.013.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.684 4.369a.069.069 0 0 0-.032.027C.533 9.09-.32 13.579.099 18.021a.082.082 0 0 0 .031.056c2.128 1.566 4.195 2.518 6.29 3.155a.077.077 0 0 0 .084-.027c.484-.662.917-1.362 1.291-2.104a.076.076 0 0 0-.041-.104c-.693-.263-1.353-.577-1.984-.942a.077.077 0 0 1-.008-.127c.133-.1.266-.203.392-.308a.074.074 0 0 1 .077-.01c4.172 1.905 8.683 1.905 12.813 0a.073.073 0 0 1 .078.009c.127.105.26.208.393.308a.077.077 0 0 1-.006.127 12.298 12.298 0 0 1-1.985.942.076.076 0 0 0-.04.105c.375.74.808 1.44 1.29 2.104a.076.076 0 0 0 .084.028c2.096-.637 4.163-1.589 6.291-3.155a.077.077 0 0 0 .03-.055c.5-5.177-.838-9.637-3.548-13.625a.061.061 0 0 0-.03-.028zM8.02 15.331c-1.183 0-2.156-1.085-2.156-2.419 0-1.333.955-2.418 2.156-2.418 1.21 0 2.175 1.095 2.156 2.418 0 1.334-.955 2.419-2.156 2.419zm7.974 0c-1.183 0-2.156-1.085-2.156-2.419 0-1.333.955-2.418 2.156-2.418 1.21 0 2.175 1.095 2.156 2.418 0 1.334-.946 2.419-2.156 2.419z" />
            </svg>
          </button>
        </div>
      </header>

      <div className="app-banners">
        <DictionaryTransferNotice />
        <GamePrivilegeNotice />
        <DesktopCropBanner location={cropBannerLocation} />
      </div>
      {wizardVisible ? (
        <SetupWizard key={wizardSession} onComplete={() => setShowWizard(false)}
          onGuideStep={guideWorkspace} canTextHook={canTextHook} downloads={startupDownloads} />
      ) : startupDownloads}
      <main className="tab-content-area">
        <HomeTab active={activeTab === "obs"} onNavigateTab={selectTab} guideAddGame={guideStep === 'game'} />
        <DeferredPanel active={activeTab === 'ocr'}><OCRTab active={activeTab === "ocr"} /></DeferredPanel>
        {canTextHook ? (
          <DeferredPanel active={activeTab === 'texthook'}>
          <TextHookTab
            active={activeTab === "texthook"}
            onNavigateTab={selectTab}
          />
          </DeferredPanel>
        ) : null}
        <DeferredPanel active={activeTab === 'textprocessing'}><TextProcessingTab active={activeTab === "textprocessing"} /></DeferredPanel>
        {isWindows ? <DeferredPanel active={activeTab === 'speech'}><SpeechRecognitionTab active={activeTab === "speech"} /></DeferredPanel> : null}
        <StatsPanel active={activeTab === "stats"} />
        <DeferredPanel active={activeTab === 'launcher'}><GameAutomationTab active={activeTab === "launcher"} /></DeferredPanel>
          <SettingsTab active={activeTab === "settings"} destination={settingsDestination} onRequestConsole={switchToConsole} onOpenSetup={() => {
          setWizardSession(value => value + 1);
          setShowWizard(true);
        }} />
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
    </div>
    </CropBannerLocationContext.Provider>
  );
}
