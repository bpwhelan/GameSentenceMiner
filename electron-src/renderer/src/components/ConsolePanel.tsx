import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { isDocumentVisible, NATIVE_VISIBILITY_EVENT } from '../lib/visiblePolling';
import { getTerminalColors, THEME_CHANGED_EVENT } from "../lib/theme";
import { createBufferedTerminalWriter } from "../lib/bufferedTerminal";
import {
  formatOriginAnsi,
  normalizeOriginSource,
  parseLogLevelFromLine,
  splitLogOrigin,
  stripAnsi,
} from "../lib/logFormat";
import { LOGS_TERMINAL_HISTORY_LIMIT, LOGS_TERMINAL_BUFFER_CHARACTERS } from "../lib/debugHistory";
import { WorkspaceIcon } from "./Workspace";
import { useTerminalMenu } from "./useTerminalMenu";
import "./ConsolePanel.css";

const filters = [
  { id: "simple", labelKey: "app.console.activity" },
  { id: "issues", labelKey: "app.console.problems" },
  { id: "advanced", labelKey: "app.console.all" },
] as const;
type LogFilter = typeof filters[number]["id"];
const issueLevels = new Set(["WARN", "WARNING", "ERROR", "CRITICAL"]);

export function ConsolePanel({
  active,
  onRequestConsole
}: {
  active: boolean;
  onRequestConsole: () => void;
}) {
  const t = useTranslation();
  const { menu, openTerminalMenu } = useTerminalMenu(active);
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
  const [consoleMode, setConsoleMode] = useState<LogFilter>("simple");
  const [query, setQuery] = useState("");
  const [hasMessages, setHasMessages] = useState(false);
  const [recentFailed, setRecentFailed] = useState(false);
  const [folderFailed, setFolderFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const filterVersion = useRef(0);
  const writes = useRef(Promise.resolve());
  const replayLogsRef = useRef<(() => void) | null>(null);
  const consoleModeRef = useRef(consoleMode);
  const searchRef = useRef("");

  const chooseFilter = (mode: LogFilter) => {
    if (mode === consoleMode) return;
    const version = ++filterVersion.current;
    setConsoleMode(mode);
    setSaveFailed(false);
    // Warnings are a temporary troubleshooting view. Keep the preferred detail level.
    if (mode === "issues") return;
    writes.current = writes.current.then(async () => {
      const result = await window.ipcRenderer.invoke<{ success?: boolean }>("settings.saveSettings", { consoleMode: mode });
      if (result?.success === false) throw new Error();
    }).catch(() => {
      if (version === filterVersion.current) setSaveFailed(true);
    });
  };

  const openLogsFolder = async () => {
    setFolderFailed(false);
    try {
      const result = await window.ipcRenderer.invoke<{ success?: boolean }>("logs.openFolder");
      if (result?.success === false) setFolderFailed(true);
    } catch {
      setFolderFailed(true);
    }
  };

  useEffect(() => {
    if (!active) return;
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(window.gsmEnv?.platform === "darwin" ? event.metaKey : event.ctrlKey) ||
          event.key.toLowerCase() !== "f" || document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return;
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, [active]);

  useEffect(() => {
    const text = query.trim().toLowerCase();
    const modeChanged = consoleModeRef.current !== consoleMode;
    if (!modeChanged && text === searchRef.current) return;
    const apply = () => {
      consoleModeRef.current = consoleMode;
      searchRef.current = text;
      replayLogsRef.current?.();
    };
    if (modeChanged || !text) apply();
    else {
      const timer = setTimeout(apply, 120);
      return () => clearTimeout(timer);
    }
  }, [consoleMode, query]);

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
        disableStdin: true,
        minimumContrastRatio: 4.5,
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
        if ((event.ctrlKey || event.metaKey) && event.code === 'KeyC' && event.type === 'keydown') {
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
      output.write(`${prefix}\x1b[39m${text}\x1b[0m`);
    };

    let displaying = false;
    const renderTerminalEvent = (event: TerminalPayload) => {
      const simple = consoleModeRef.current === "simple";
      const level = event.level ?? parseLogLevelFromLine(event.message);
      if (simple && inferChannel(event, level) === "background") {
        return;
      }

      if (consoleModeRef.current === "issues" && event.stream !== "stderr" && !issueLevels.has(level ?? "")) return;

      const { origin: embeddedOrigin, rest } = splitLogOrigin(event.message);
      const origin = simple ? null : embeddedOrigin ?? normalizeOriginSource(event.source);
      const body = simple ? event.simpleMessage ?? rest : rest;
      const cleanBody = stripAnsi(body);
      const searchText = searchRef.current;
      if (searchText && !cleanBody.toLowerCase().includes(searchText) && !origin?.toLowerCase().includes(searchText)) return;
      if (!displaying) {
        displaying = true;
        setHasMessages(true);
      }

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
      displaying = false;
      history.forEach(renderTerminalEvent);
      if (!displaying) setHasMessages(false);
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

    void window.ipcRenderer.invoke<{ consoleMode?: string }>("settings.getSettings")
      .then(settings => {
        if (!disposed && !filterVersion.current && settings?.consoleMode === "advanced") setConsoleMode("advanced");
      })
      .catch(() => { /* The activity view works without a saved preference. */ });
    void window.ipcRenderer.invoke("logs.getRecent")
      .then(recent => {
        if (disposed || !Array.isArray(recent)) return;
        for (const entry of recent) handleTerminalEvent(entry, "stdout");
      })
      .catch(() => { if (!disposed) setRecentFailed(true); });

    const handleResize = () => {
      if (activeRef.current) fitAddonRef.current?.fit();
    };

    const handleThemeChange = () => {
      if (termInstanceRef.current) termInstanceRef.current.options.theme = { ...getTerminalColors(), cursor: "#CFF5DB" };
    };

    const terminal = terminalRef.current;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(handleResize);
    observer?.observe(terminal);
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
      observer?.disconnect();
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

  const emptyKey = query.trim() ? "app.console.noMatches" : consoleMode === "issues" ? "app.console.noProblems"
    : consoleMode === "simple" ? "app.console.noActivity" : "app.console.empty";
  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div className="gsm-workspace console-workspace">
        <header className="console-header ws-page-header">
          <h1>{t("app.tabs.logs")}</h1>
          <div className="ws-header-actions">
            <input ref={search} type="search" value={query} className="console-search"
              aria-label={t("app.console.filter")} placeholder={t("app.console.filter")}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => { if (event.key === "Escape") setQuery(""); }} />
            <button type="button" className="console-action-button" onClick={() => void openLogsFolder()}>
              <WorkspaceIcon name="storage" />{t("app.console.openLogsFolder")}
            </button>
          </div>
        </header>
        <div className="console-filters" role="group" aria-label={t("app.console.detail")}>
          {filters.map(({ id, labelKey }) => (
            <button key={id} type="button" data-filter={id} aria-pressed={id === consoleMode}
              onClick={() => chooseFilter(id)}>{t(labelKey)}</button>
          ))}
        </div>
        <div className="console-feedback">
          {folderFailed && <p role="alert">{t("app.console.folderFailed")}</p>}
          {recentFailed && <p role="alert">{t("app.console.historyFailed")}</p>}
          {saveFailed && <p role="alert">{t("app.console.saveFailed")}</p>}
        </div>
        <div className="console-output" onContextMenu={event => openTerminalMenu(event, termInstanceRef.current, [
          [{ icon: "search", label: t("app.console.filter"), run: () => { search.current?.focus(); search.current?.select(); } },
            !!query && { icon: "close", label: t("app.console.clearFilter"), run: () => setQuery("") }],
          filters.filter(filter => filter.id !== consoleMode).map(filter => ({
            icon: "activity", label: t(filter.labelKey), run: () => chooseFilter(filter.id),
          })),
          [{ icon: "storage", label: t("app.console.openLogsFolder"), run: openLogsFolder }],
        ], hasMessages)}>
          {menu}
          <div className="console-container" ref={terminalRef} />
          {!hasMessages && <div className="console-empty" role="status">
            <WorkspaceIcon name="activity" />
            <p>{t(emptyKey)}</p>
            {query.trim() && <button type="button" onClick={() => { setQuery(""); search.current?.focus(); }}>
              {t("app.console.clearFilter")}
            </button>}
          </div>}
        </div>
      </div>
    </div>
  );
}
