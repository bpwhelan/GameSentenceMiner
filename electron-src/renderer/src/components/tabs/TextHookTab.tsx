import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import "./TextHookTab.css";
import { sessionMatchesCapture, useTextHookTarget, type StoredEngine, type TextHookEngine } from "./useTextHookTarget";
import { startVisiblePolling } from '../../lib/visiblePolling';
import { invokeIpc, onIpc } from "../../lib/ipc";
import { originCategory, splitLogOrigin } from "../../lib/logFormat";
import { useBufferedState } from "../../lib/useBufferedState";
import {
  DEBUG_LOG_HISTORY_LIMIT as MAX_LOG_LINES,
  DEBUG_TEXT_HISTORY_LIMIT as MAX_TEXT_LINES,
} from "../../lib/debugHistory";
import { useTranslation } from "../../i18n";
import { useModalDialog } from "../useModalDialog";
import { AgentScriptSearchDialog } from "../AgentScriptSearchDialog";
import {
  HookFinderStatus, HookMatchDetails, HookNoiseToggle, HookQualityLabel, selectTextHook, useHookFinder, useRankedHookList,
  type HookFinderSelection, type ProcessorOverrides,
} from "../HookFinder";
import type { EngineUpdateState } from "../../../../shared/texthook_updates";
import {
  buildAgentScriptCandidateList,
  type AgentScriptCandidate,
} from "../../../../shared/agent_scripts";

interface ListAgentScriptsResponse {
  status?: string;
  path?: string;
  scripts?: string[];
  message?: string;
}

interface ResolveAgentScriptResponse {
  status?: string;
  path?: string;
  reason?: string;
  candidates?: AgentScriptCandidate[];
}

interface HookEntry {
  id: string;
  function: string;
  preview: string;
  samples: string[];
}

interface RuntimeStatusRunning {
  sceneId?: string;
  running: true;
  engine: StoredEngine;
  arch: "x86" | "x64";
  pid: number;
  exeName: string;
  selectedHookId: string | null;
  hookCount: number;
  preloadedHookModules?: string[] | null;
  lunaAlreadyInjected?: boolean;
  flushDelayMs?: number;
  adaptiveFlushDelay?: boolean;
  effectiveFlushDelayMs?: number;
  copyToClipboard?: boolean;
  agentScriptPath?: string;
  agentHasUi?: boolean;
  agentDetached?: boolean;
  sessionId?: string;
  processorOverrides?: ProcessorOverrides | null;
  agentPhase?: "starting" | "waiting" | "receiving";
}

interface RuntimeStatusStopped {
  running: false;
}

type RuntimeStatus = RuntimeStatusRunning | RuntimeStatusStopped;

interface TextLine {
  id: number;
  ts: number;
  text: string;
  originalText: string;
  hookId: string;
}

interface LogLine {
  id: number;
  ts: number;
  level: "info" | "warn" | "error";
  message: string;
}

interface NoticeState {
  type: "info" | "success" | "error";
  message: string;
}

const DEFAULT_FLUSH_DELAY_MS = 100;
const MAX_FLUSH_DELAY_MS = 5000;
const DEFAULT_TEXT_HOOK_MAX_BUFFER_SIZE = 3000;
const MAX_TEXT_HOOK_MAX_BUFFER_SIZE = 100_000;
const AGENT_PHASE_LABEL_KEYS = {
  starting: "texthook.status.starting",
  waiting: "texthook.status.waitingForText",
  receiving: "texthook.status.receiving",
} as const;
const MAX_JAPANESE_QUOTE_PAIRS = 10;
// Set to true when the large-payload test button is needed during development.
const SHOW_DEV_LARGE_PAYLOAD_TEST = false;
const DEV_LARGE_PAYLOAD_LENGTH = 120_000;
const DEV_JAPANESE_PAYLOAD_FRAGMENTS = [
  "これはテキストフックの負荷試験用ランダム文字列です。",
  "静かな夜の街を歩きながら、遠くの灯りを眺めていた。",
  "同じ文章が何度も現れても、これは開発中の確認データです。",
  "風がページをめくり、時計の音だけが部屋に響いている。",
  "ゲームから受け取った長い文章を安全に処理できるか確認します。",
];
const AGENT_RELEASES_URL = "https://github.com/0xDC00/agent/releases/latest";
const LUNA_TRANSLATOR_RELEASES_URL = "https://github.com/HIllya51/LunaTranslator/releases";
const TEXTRACTOR_RELEASES_URL = "https://github.com/Chenx221/Textractor/releases";

function shallowEqualOverrides(
  a?: ProcessorOverrides | null,
  b?: ProcessorOverrides | null,
): boolean {
  const recA = (a ?? {}) as Record<string, unknown>;
  const recB = (b ?? {}) as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(recB, key) || recA[key] !== recB[key]) {
      return false;
    }
  }
  return true;
}

function normalizeFlushDelayMs(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_FLUSH_DELAY_MS;
  return Math.min(MAX_FLUSH_DELAY_MS, Math.max(0, Math.round(parsed)));
}

function normalizeTextHookMaxBufferSize(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_TEXT_HOOK_MAX_BUFFER_SIZE;
  return Math.min(MAX_TEXT_HOOK_MAX_BUFFER_SIZE, Math.round(parsed));
}

function sanitizeTextHookText(text: string, maxBufferSize: number): string | null {
  let openingQuotes = 0;
  let closingQuotes = 0;
  for (const character of text) {
    if (character === "「") openingQuotes += 1;
    if (character === "」") closingQuotes += 1;
    if (openingQuotes > MAX_JAPANESE_QUOTE_PAIRS && closingQuotes > MAX_JAPANESE_QUOTE_PAIRS) {
      return null;
    }
  }
  return text.slice(0, normalizeTextHookMaxBufferSize(maxBufferSize));
}

function createDevJapanesePayload(length: number): string {
  let payload = "";
  while (payload.length < length) {
    const fragment =
      DEV_JAPANESE_PAYLOAD_FRAGMENTS[
        Math.floor(Math.random() * DEV_JAPANESE_PAYLOAD_FRAGMENTS.length)
      ];
    payload += fragment;
  }
  return payload.slice(0, length);
}

type HookWorkspaceView = "live" | "output" | "tools";

const HOOK_WORKSPACE_VIEWS = [
  { id: "live", labelKey: "texthook.workspace.live" },
  { id: "output", labelKey: "texthook.workspace.output" },
  { id: "tools", labelKey: "texthook.workspace.tools" },
] as const;

function HookWorkspaceIcon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    live: "M4 4h16v12H8l-4 4V4Zm4 4h8M8 12h5",
    output: "M4 7h10m4 0h2M4 17h2m4 0h10M14 4v6M10 14v6",
    tools: "M14 5a5 5 0 0 0-6 6L3 16l5 5 5-5a5 5 0 0 0 6-6l-4 3-4-4 3-4Z",
    log: "m5 6 5 5-5 5m8 0h6",
    close: "m6 6 12 12M6 18 18 6",
    refresh: "M20 7v5h-5M4 17v-5h5m-4-4a8 8 0 0 1 13-3l2 2M4 17l2 2a8 8 0 0 0 13-3",
    play: "m8 4 12 8-12 8V4Z",
    stop: "M6 6h12v12H6z",
  };
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.live} />
    </svg>
  );
}

function DeleteHookDialog({ name, shared, onCancel, onDelete }: {
  name: string;
  shared: boolean;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const t = useTranslation();
  const dialog = useModalDialog();
  return (
    <dialog ref={dialog} className="th-delete-dialog" aria-labelledby="delete-hook-heading"
      aria-describedby="delete-hook-description" onCancel={event => { event.preventDefault(); onCancel(); }}>
      <h2 id="delete-hook-heading">{t("texthook.profile.confirmDelete", { name })}</h2>
      <p id="delete-hook-description">{t(shared ? "texthook.profile.sharedDelete" : "texthook.profile.deleteHint")}</p>
      <div>
        <button type="button" onClick={onCancel}>{t("app.closePrompt.cancel")}</button>
        <button type="button" className="danger" onClick={onDelete}>{t("texthook.profile.delete")}</button>
      </div>
    </dialog>
  );
}

interface TextHookTabProps {
  onChooseGame?: () => void;
  active: boolean;
  onNavigateTab?: (tab: "textprocessing") => void;
}

export function TextHookTab({ active, onChooseGame, onNavigateTab }: TextHookTabProps) {
  const t = useTranslation();
  const [workspaceView, setWorkspaceView] = useState<HookWorkspaceView>("live");
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [status, setStatus] = useState<RuntimeStatus>({ running: false });
  const [hooks, setHooks] = useBufferedState<HookEntry[]>([], active);
  const [targetLanguage, setTargetLanguage] = useState("");
  const [showLikelyNoise, setShowLikelyNoise] = useState(false);
  const [selectedHookId, setSelectedHookId] = useState<string | null>(null);
  const [engine, setEngine] = useState<TextHookEngine>("luna");
  const [autoHook, setAutoHook] = useState(true);
  const [flushDelayMs, setFlushDelayMs] = useState(DEFAULT_FLUSH_DELAY_MS);
  const [adaptiveFlushDelay, setAdaptiveFlushDelay] = useState(true);
  const [flushDelayInput, setFlushDelayInput] = useState(String(DEFAULT_FLUSH_DELAY_MS));
  const [maxBufferSize, setMaxBufferSize] = useState(DEFAULT_TEXT_HOOK_MAX_BUFFER_SIZE);
  const maxBufferSizeRef = useRef(maxBufferSize);
  maxBufferSizeRef.current = maxBufferSize;
  const [maxBufferSizeInput, setMaxBufferSizeInput] = useState(
    String(DEFAULT_TEXT_HOOK_MAX_BUFFER_SIZE),
  );
  const [manualHookCode, setManualHookCode] = useState("");
  const [agentScriptPath, setAgentScriptPath] = useState("");
  const [agentDetached, setAgentDetached] = useState(true);
  const [searchingAgentScripts, setSearchingAgentScripts] = useState(false);
  const [agentScriptDialog, setAgentScriptDialog] = useState<{
    candidates: AgentScriptCandidate[];
    query: string;
  } | null>(null);
  const [logLines, setLogLines] = useBufferedState<LogLine[]>([], active);
  const [textLines, setTextLines] = useBufferedState<TextLine[]>([], active);
  const nextLineIdRef = useRef(0);
  const {
    capture, savedProfile, key: targetKey, isCurrent: isCurrentTarget,
    loadState: profileLoad, saving: profileBusy, update: updateProfile, refresh: refreshActiveCapture,
  } = useTextHookTarget(engine === "luna" && !status.running);
  const sameGame = sessionMatchesCapture(status, capture);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!active || !sameGame || profileLoad !== "ready" || !savedProfile) setConfirmDelete(false);
  }, [active, sameGame, profileLoad, savedProfile]);
  const [manualOpen, setManualOpen] = useState(false);
  const [copyToClipboard, setCopyToClipboard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const [engineActionNotice, setEngineActionNotice] = useState<NoticeState | null>(null);
  const [engineStatus, setEngineStatus] = useState<EngineUpdateState | null>(null);
  const [checkingEngines, setCheckingEngines] = useState(false);
  const [engineCheckFailed, setEngineCheckFailed] = useState(false);
  const [updatingEngines, setUpdatingEngines] = useState(false);
  const [preparingCapture, setPreparingCapture] = useState(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const engineStatusRequestRef = useRef(0);
  const updatingEnginesRef = useRef(false);
  const textScrollRef = useRef<HTMLDivElement | null>(null);
  const logScrollRef = useRef<HTMLDivElement | null>(null);
  const statusRequestRef = useRef(0);
  const activeSessionKeyRef = useRef<string | null>(null);
  const activeAgentSessionIdRef = useRef<string | null>(null);
  const startCancelledRef = useRef(false);
  const flushDelayInputFocusedRef = useRef(false);
  const maxBufferSizeInputFocusedRef = useRef(false);
  const lastAppliedProfileKeyRef = useRef<string | null>(null);

  const syncFlushDelayState = useCallback((value: unknown, forceInput = false) => {
    const next = normalizeFlushDelayMs(value);
    setFlushDelayMs(next);
    if (forceInput || !flushDelayInputFocusedRef.current) {
      setFlushDelayInput(String(next));
    }
    return next;
  }, []);

  const syncMaxBufferSizeState = useCallback((value: unknown, forceInput = false) => {
    const next = normalizeTextHookMaxBufferSize(value);
    setMaxBufferSize(next);
    if (forceInput || !maxBufferSizeInputFocusedRef.current) {
      setMaxBufferSizeInput(String(next));
    }
    return next;
  }, []);

  const refreshTextHookSettings = useCallback(async () => {
    const settings = await invokeIpc<{ maxBufferSize?: number; targetLanguage?: string }>(
      "texthook.getSettings",
    );
    syncMaxBufferSizeState(settings?.maxBufferSize);
    setTargetLanguage(settings?.targetLanguage ?? "");
  }, [syncMaxBufferSizeState]);

  const showNotice = useCallback((message: string, type: NoticeState["type"] = "info") => {
    setNotice({ type, message });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 5000);
  }, []);

  const refreshEngineStatus = useCallback(async (checkForUpdates = false) => {
    const request = ++engineStatusRequestRef.current;
    setCheckingEngines(true);
    setEngineCheckFailed(false);
    try {
      const next = await invokeIpc<EngineUpdateState | null>(
        checkForUpdates ? "texthook.checkEngineUpdates" : "texthook.getEngineStatus",
      );
      if (request !== engineStatusRequestRef.current) return;
      if (next) setEngineStatus(next);
      setEngineCheckFailed(!next);
    } catch {
      if (request === engineStatusRequestRef.current) setEngineCheckFailed(true);
    } finally {
      if (request === engineStatusRequestRef.current) setCheckingEngines(false);
    }
  }, []);

  const downloadEngines = useCallback(async () => {
    if (busy || preparingCapture || updatingEnginesRef.current) return;
    updatingEnginesRef.current = true;
    setUpdatingEngines(true);
    setEngineActionNotice(null);
    try {
      const result = await invokeIpc<{ success: boolean; deferred?: boolean; error?: string }>("texthook.downloadEngines");
      if (!result?.success) {
        setEngineActionNotice({
          message: result?.error ?? t("texthook.updates.downloadFailed"),
          type: "error",
        });
      } else if (!result.deferred) {
        setEngineActionNotice({ message: t("texthook.updates.ready"), type: "success" });
      }
    } catch (error) {
      setEngineActionNotice({
        message: error instanceof Error ? error.message : t("texthook.updates.downloadFailed"),
        type: "error",
      });
    } finally {
      updatingEnginesRef.current = false;
      setUpdatingEngines(false);
      void refreshEngineStatus();
    }
  }, [busy, preparingCapture, refreshEngineStatus, t]);

  const applyRuntimeStatus = useCallback((next: RuntimeStatus) => {
    setStatus(next);
    if (next.running) {
      const sessionKey = next.sessionId ?? JSON.stringify([next.engine, next.pid, next.agentScriptPath]);
      if (activeSessionKeyRef.current !== sessionKey) {
        setTextLines([]);
      }
      activeSessionKeyRef.current = sessionKey;
      activeAgentSessionIdRef.current = next.sessionId ?? null;
      setSelectedHookId(next.selectedHookId);
      setEngine(next.engine === "mages" ? "luna" : next.engine);
      syncFlushDelayState(next.flushDelayMs);
      setAdaptiveFlushDelay(next.adaptiveFlushDelay ?? true);
      setCopyToClipboard(next.copyToClipboard ?? false);
      if (next.engine === "agent" && next.agentScriptPath) {
        setAgentScriptPath(next.agentScriptPath);
      }
      if (next.engine === "agent") {
        setAgentDetached(next.agentDetached !== false);
      }
    } else {
      activeSessionKeyRef.current = null;
      activeAgentSessionIdRef.current = null;
    }
  }, [syncFlushDelayState]);

  const refreshStatus = useCallback(async () => {
    const request = ++statusRequestRef.current;
    const next = await invokeIpc<RuntimeStatus>("texthook.getStatus");
    if (request === statusRequestRef.current) applyRuntimeStatus(next);
  }, [applyRuntimeStatus]);

  const refreshHooks = useCallback(async () => {
    const data = await invokeIpc<{ hooks: HookEntry[]; selectedHookId: string | null }>(
      "texthook.listHooks",
    );
    setHooks(data.hooks ?? []);
    setSelectedHookId(data.selectedHookId ?? null);
  }, []);

  // Reset game-specific inputs before the new profile can be used. Polls of
  // the same game update the saved badge without replacing work in progress.
  useLayoutEffect(() => {
    setConfirmDelete(false);
    setManualOpen(false);
    setAgentScriptDialog(null);
    setShowLikelyNoise(false);
  }, [targetKey]);

  useLayoutEffect(() => {
    if (!sameGame || targetKey === lastAppliedProfileKeyRef.current) return;
    if (profileLoad !== "ready") {
      if (!status.running) {
        setManualHookCode("");
        setAgentScriptPath("");
      }
      return;
    }
    lastAppliedProfileKeyRef.current = targetKey;
    setAutoHook(savedProfile?.autoHook ?? true);
    setManualHookCode(savedProfile?.engine === "agent" ? "" : savedProfile?.manualHookCode ?? "");
    if (!status.running || status.engine !== "agent") {
      setAgentScriptPath(savedProfile?.engine === "agent" ? savedProfile.agentScriptPath ?? "" : "");
    }
    if (!status.running) {
      setEngine(!savedProfile || savedProfile.engine === "mages" ? "luna" : savedProfile.engine);
      setAdaptiveFlushDelay(savedProfile?.adaptiveFlushDelay ?? true);
      syncFlushDelayState(savedProfile?.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS, true);
      setCopyToClipboard(savedProfile?.copyToClipboard ?? false);
      setAgentDetached(savedProfile?.engine !== "agent" || savedProfile.agentDetached !== false);
    }
  }, [targetKey, sameGame, profileLoad, savedProfile, status, syncFlushDelayState]);

  // Auto-scroll text and log windows only while visible and active.
  useEffect(() => {
    if (active && workspaceView === "live" && textScrollRef.current) {
      textScrollRef.current.scrollTop = textScrollRef.current.scrollHeight;
    }
  }, [textLines, workspaceView, consoleOpen, active]);
  useEffect(() => {
    if (active && consoleOpen && logScrollRef.current) {
      logScrollRef.current.scrollTop = logScrollRef.current.scrollHeight;
    }
  }, [logLines, consoleOpen, active]);

  // Initial / on-active refresh.
  useEffect(() => {
    if (!active) return;
    void refreshStatus();
    void refreshHooks();
  }, [active, refreshStatus, refreshHooks]);

  useEffect(() => {
    if (active) void refreshEngineStatus();
  }, [active, refreshEngineStatus]);

  // IPC subscriptions.
  useEffect(() => {
    const offStatus = onIpc("texthook.status", (_e, payload: any) => {
      if (payload && typeof payload.running === "boolean" &&
          (!payload.running || (typeof payload.engine === "string" && typeof payload.pid === "number"))) {
        // Apply session boundaries before any following text events. A status
        // request already in flight must not replace this newer snapshot.
        ++statusRequestRef.current;
        applyRuntimeStatus(payload as RuntimeStatus);
      } else void refreshStatus();
    });
    const offHooks = onIpc("texthook.hooks", (_e, payload: any) => {
      if (payload && Array.isArray(payload.hooks)) {
        setHooks(payload.hooks as HookEntry[]);
      }
      if (payload && "selectedHookId" in payload) {
        setSelectedHookId(payload.selectedHookId ?? null);
      }
    });
    const offText = onIpc("texthook.processed", (_e, payload: any) => {
      if (!payload || typeof payload.text !== "string") return;
      if (typeof payload.sessionId === "string" && payload.sessionId !== activeAgentSessionIdRef.current) return;
      const limit = maxBufferSizeRef.current;
      const text = sanitizeTextHookText(payload.text, limit);
      if (text === null) return;
      const id = nextLineIdRef.current++;
      setTextLines((current) => {
        const next: TextLine[] = [
          ...current,
          {
            id,
            ts: typeof payload.ts === "number" ? payload.ts : Date.now(),
            text,
            originalText: typeof payload.originalText === "string"
              ? payload.originalText.slice(0, limit) : text,
            hookId: String(payload.hookId ?? ""),
          },
        ];
        if (next.length > MAX_TEXT_LINES) {
          next.splice(0, next.length - MAX_TEXT_LINES);
        }
        return next;
      });
    });
    const offLog = onIpc("texthook.log", (_e, payload: any) => {
      if (!payload || typeof payload.message !== "string") return;
      const id = nextLineIdRef.current++;
      setLogLines((current) => {
        const next: LogLine[] = [
          ...current,
          {
            id,
            ts: typeof payload.ts === "number" ? payload.ts : Date.now(),
            level: payload.level === "warn" || payload.level === "error" ? payload.level : "info",
            message: payload.message,
          },
        ];
        if (next.length > MAX_LOG_LINES) {
          next.splice(0, next.length - MAX_LOG_LINES);
        }
        return next;
      });
    });
    const offAgentError = onIpc("texthook.agentError", (_e, payload: any) => {
      if (!payload || typeof payload.error !== "string") return;
      if (payload.sessionId && activeAgentSessionIdRef.current && payload.sessionId !== activeAgentSessionIdRef.current) return;
      showNotice(payload.error, "error");
    });
    const offDownloadStarted = onIpc("texthook.engineDownloadStarted", () => {
      setPreparingCapture(true);
    });
    const offDownloadComplete = onIpc("texthook.engineDownloadComplete", () => {
      setPreparingCapture(false);
      if (!updatingEnginesRef.current) void refreshEngineStatus();
    });
    const offEngineUpdate = onIpc("texthook.engineUpdateState", (_event, payload) => {
      if (!payload || typeof payload !== "object") return;
      engineStatusRequestRef.current += 1;
      setEngineStatus(payload as EngineUpdateState);
      setEngineCheckFailed(false);
      setCheckingEngines(false);
    });
    return () => {
      offStatus();
      offHooks();
      offText();
      offLog();
      offAgentError();
      offDownloadStarted();
      offDownloadComplete();
      offEngineUpdate();
    };
  }, [applyRuntimeStatus, refreshStatus, refreshEngineStatus, showNotice]);

  // Periodic capture refresh while tab is active.
  useEffect(() => {
    if (!active) return;
    const stop = startVisiblePolling(async () => {
      await Promise.all([refreshActiveCapture(), refreshTextHookSettings()]);
    }, 4000);
    const off = onIpc("obs.sceneChanged", () => void refreshActiveCapture());
    return () => { stop(); off(); };
  }, [active, refreshActiveCapture, refreshTextHookSettings]);

  const startSession = useCallback(async (code?: string) => {
    startCancelledRef.current = false;
    setBusy(true);
    try {
      const result = await invokeIpc<{
        success: boolean;
        error?: string;
        pid?: number;
        exeName?: string;
      }>("texthook.start", {
        engine,
        exeName: capture?.exeName ?? undefined,
        sceneId: capture?.sceneId ?? undefined,
        ...(code && { manualHookCode: code }),
        flushDelayMs,
        adaptiveFlushDelay,
        copyToClipboard,
        agentScriptPath: engine === "agent" ? agentScriptPath.trim() : undefined,
        agentDetached: engine === "agent" ? agentDetached : undefined,
      });
      if (startCancelledRef.current) return;
      if (!result.success) {
        showNotice(result.error ?? t("texthook.errors.startFailed"), "error");
      } else {
        showNotice(
          t("texthook.notices.started", {
            exe: result.exeName ?? "",
            pid: String(result.pid ?? ""),
          }),
          "success",
        );
        setWorkspaceView("live");
        setConsoleOpen(false);
      }
      await refreshStatus();
      await refreshHooks();
    } catch {
      if (!startCancelledRef.current) showNotice(t("texthook.errors.startFailed"), "error");
    } finally {
      setBusy(false);
    }
  }, [
    agentDetached,
    agentScriptPath,
    capture?.sceneId,
    capture?.exeName,
    copyToClipboard,
    engine,
    flushDelayMs,
    adaptiveFlushDelay,
    refreshHooks,
    refreshStatus,
    showNotice,
    t,
  ]);

  const stopSession = useCallback(async () => {
    startCancelledRef.current = true;
    setStopping(true);
    setBusy(true);
    try {
      const result = await invokeIpc<{ success: boolean; error?: string }>("texthook.stop");
      if (!result?.success) {
        showNotice(result?.error ?? t("texthook.errors.stopFailed"), "error");
      }
      await refreshStatus();
      await refreshHooks();
    } catch {
      showNotice(t("texthook.errors.stopFailed"), "error");
    } finally {
      setStopping(false);
      setBusy(false);
    }
  }, [refreshHooks, refreshStatus, showNotice, t]);

  const selectHook = useCallback(
    async (hookId: string, selection?: HookFinderSelection) => {
      const session = activeSessionKeyRef.current;
      try {
        const result = await selectTextHook(hookId, selection);
        if (session !== activeSessionKeyRef.current) return;
        if (!result?.success) {
          showNotice(t("texthook.finder.selectFailed"), "error");
          return;
        }
        setSelectedHookId(hookId);
        setStatus((current) => current.running
          ? { ...current, selectedHookId: hookId, processorOverrides: result.processorOverrides }
          : current);
        setTextLines([]);
        showNotice(t("texthook.notices.selected", { id: hookId }), "success");
      } catch {
        showNotice(t("texthook.finder.selectFailed"), "error");
      }
    },
    [showNotice, t],
  );

  const attachManual = useCallback(async () => {
    if (!manualHookCode.trim()) return;
    const result = await invokeIpc<{ success: boolean; error?: string }>(
      "texthook.attachManualHook",
      manualHookCode.trim(),
    ).catch(() => null);
    if (result?.success) {
      showNotice(t("texthook.notices.manualAttached"), "success");
    } else {
      showNotice(result?.error ?? t("texthook.errors.manualFailed"), "error");
    }
  }, [manualHookCode, showNotice, t]);

  const updateFlushDelay = useCallback(
    (value: string) => {
      setFlushDelayInput(value);
      if (value.trim() === "") return;
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return;
      const next = normalizeFlushDelayMs(parsed);
      setFlushDelayMs(next);
      if (status.running) {
        void invokeIpc("texthook.setFlushDelay", next);
      }
    },
    [status.running],
  );

  const commitFlushDelayInput = useCallback(() => {
    flushDelayInputFocusedRef.current = false;
    const next = syncFlushDelayState(flushDelayInput, true);
    if (status.running) {
      void invokeIpc("texthook.setFlushDelay", next);
    }
  }, [flushDelayInput, status.running, syncFlushDelayState]);

  const updateMaxBufferSize = useCallback((value: string) => {
    setMaxBufferSizeInput(value);
  }, []);

  const commitMaxBufferSizeInput = useCallback(async () => {
    maxBufferSizeInputFocusedRef.current = false;
    const next = syncMaxBufferSizeState(maxBufferSizeInput, true);
    const result = await invokeIpc<{ success: boolean; maxBufferSize?: number; error?: string }>(
      "texthook.setMaxBufferSize",
      next,
    );
    if (result?.success) {
      syncMaxBufferSizeState(result.maxBufferSize ?? next, true);
    } else {
      showNotice(result?.error ?? t("texthook.errors.maxBufferSizeSaveFailed"), "error");
      void refreshTextHookSettings();
    }
  }, [maxBufferSizeInput, refreshTextHookSettings, showNotice, syncMaxBufferSizeState, t]);

  const toggleCopyToClipboard = useCallback(
    (checked: boolean) => {
      setCopyToClipboard(checked);
      if (status.running) {
        void invokeIpc("texthook.setCopyToClipboard", checked);
      }
    },
    [status.running],
  );

  const canEditProfile = Boolean(capture?.exeName) && sameGame && profileLoad === "ready" && !profileBusy;
  const selectedHook = hooks.find(hook => hook.id === selectedHookId);
  const selected = status.running ? selectedHookId : null;
  const previous = savedProfile?.engine === engine ? savedProfile : null;
  // Changing timing or auto-attach before starting the engine should keep
  // the working hook and its filters, even when the hook list is empty.
  const hookId = selected ?? previous?.hookId ?? null;
  const hookFunction = selected
    ? selectedHook?.function ?? (previous?.hookId === selected ? previous.hookFunction : null) ?? null
    : previous?.hookFunction ?? null;
  const processorOverrides = selected && status.running
    ? status.processorOverrides ?? null
    : previous?.processorOverrides ?? null;
  const profileFields = {
    engine, autoHook, flushDelayMs, adaptiveFlushDelay, copyToClipboard,
    hookId, hookFunction, processorOverrides,
    manualHookCode: engine === "agent" ? null : manualHookCode.trim() || null,
    agentScriptPath: engine === "agent" ? agentScriptPath.trim() || null : null,
    agentDetached: engine === "agent" && agentDetached,
  };
  const hasHook = Boolean(hookId || profileFields.manualHookCode || profileFields.agentScriptPath);
  const saveLabel = t(hasHook ? "texthook.profile.save" : "texthook.profile.saveSettings");
  const showSavedProfile = sameGame && profileLoad === "ready" && previous &&
    previous.autoHook === autoHook &&
    (previous.copyToClipboard ?? false) === copyToClipboard &&
    (previous.adaptiveFlushDelay ?? true) === adaptiveFlushDelay &&
    normalizeFlushDelayMs(previous.flushDelayMs) === flushDelayMs &&
    (previous.manualHookCode ?? null) === profileFields.manualHookCode &&
    (previous.agentScriptPath ?? null) === profileFields.agentScriptPath &&
    (engine !== "agent" || (previous.agentDetached !== false) === agentDetached) &&
    (previous.hookId ?? null) === hookId && (previous.hookFunction ?? null) === hookFunction &&
    shallowEqualOverrides(previous.processorOverrides, processorOverrides);

  const saveProfile = async () => {
    if (!canEditProfile || !capture?.exeName || !isCurrentTarget()) return;
    const saved = await updateProfile({ ...profileFields, exeName: capture.exeName, sceneId: capture.sceneId });
    if (saved === undefined) return;
    showNotice(t(saved ? "texthook.notices.profileSaved" : "texthook.errors.profileSaveFailed"), saved ? "success" : "error");
  };

  const deleteProfile = async () => {
    if (!confirmDelete || !canEditProfile || !savedProfile) return;
    setConfirmDelete(false);
    const deleted = await updateProfile(null);
    if (deleted === undefined) return;
    showNotice(t(deleted ? "texthook.notices.profileDeleted" : "texthook.errors.profileDeleteFailed"), deleted ? "info" : "error");
  };

  const browseAgentScript = useCallback(async () => {
    const response = await invokeIpc<{ status?: string; path?: string }>(
      "settings.selectAgentScriptPath",
      { path: agentScriptPath },
    );
    if (isCurrentTarget() && response?.status === "success" && response.path) {
      setAgentScriptPath(response.path);
    }
  }, [agentScriptPath, isCurrentTarget]);

  const openAgentScriptSearch = useCallback(async () => {
    if (searchingAgentScripts) return;
    setSearchingAgentScripts(true);
    try {
      const [listed, resolved] = await Promise.allSettled([
        invokeIpc<ListAgentScriptsResponse>("settings.listAgentScripts", { path: agentScriptPath }),
        capture?.sceneId
          ? invokeIpc<ResolveAgentScriptResponse>("settings.resolveAgentScriptForScene", {
              scene: { id: capture.sceneId, name: capture.sceneName },
            })
          : Promise.resolve(null),
      ]);
      if (!isCurrentTarget()) return;
      const response = listed.status === "fulfilled" ? listed.value : null;
      const resolution = resolved.status === "fulfilled" ? resolved.value : null;
      const scripts = Array.isArray(response?.scripts) ? response.scripts : [];
      if (scripts.length === 0) {
        showNotice(response?.message ?? t("texthook.agent.noScripts"), "error");
        return;
      }
      const fallbackExeName = capture?.exeName || (status.running ? status.exeName : "");
      const candidates = buildAgentScriptCandidateList({
        searchContext: {
          sceneName: capture?.sceneName,
          windowTitle: capture?.windowTitle,
          processName: fallbackExeName,
        },
        scripts,
        resolvedCandidates: resolution?.candidates,
        resolvedPath: agentScriptPath || (resolution?.status === "success" ? resolution.path : null),
        resolvedReason: agentScriptPath ? "matched_explicit_path" : resolution?.reason,
        resolvedScore: agentScriptPath ? 0 : undefined,
      });
      setAgentScriptDialog({ candidates, query: "" });
    } finally {
      setSearchingAgentScripts(false);
    }
  }, [
    agentScriptPath,
    capture?.exeName,
    capture?.sceneId,
    capture?.sceneName,
    capture?.windowTitle,
    isCurrentTarget,
    searchingAgentScripts,
    showNotice,
    status,
    t,
  ]);

  const pickAgentScriptCandidate = useCallback((scriptPath: string) => {
    setAgentScriptPath(scriptPath);
    setAgentScriptDialog(null);
  }, []);

  const showAgentScriptUi = useCallback(async () => {
    const result = await invokeIpc<{ success: boolean; error?: string }>("texthook.showAgentUi");
    if (!result?.success) {
      showNotice(result?.error ?? t("texthook.errors.agentUiFailed"), "error");
    }
  }, [showNotice, t]);

  const sendDevLargePayload = useCallback(async () => {
    const payload = createDevJapanesePayload(DEV_LARGE_PAYLOAD_LENGTH);
    const result = await invokeIpc<{
      success: boolean;
      length?: number;
      originalLength?: number;
      truncated?: boolean;
      blockedByHardLimit?: boolean;
      limit?: number;
    }>("texthook.devSendLargePayload", payload);
    if (result?.success) {
      showNotice(
        result.truncated
          ? t("texthook.dev.largePayloadTruncated", {
              size: String(result.length ?? payload.length),
              originalSize: String(result.originalLength ?? payload.length),
            })
          : t("texthook.dev.largePayloadSent", {
              size: String(result.length ?? payload.length),
            }),
        "success",
      );
    } else {
      showNotice(
        result?.blockedByHardLimit
          ? t("texthook.errors.textExceededLimit", {
              limit: String(result.limit ?? 10_000),
            })
          : t("texthook.dev.largePayloadFailed"),
        "error",
      );
    }
  }, [showNotice, t]);

  const exeNameDisplay = status.running
    ? status.exeName
    : (capture?.exeName ?? t("texthook.capture.unknown"));
  const sceneDisplay = capture?.sceneName || t("texthook.capture.noScene");
  const loadedHookModules = status.running ? status.preloadedHookModules : capture?.loadedHookModules;

  const rankHooks = engine === "luna" || engine === "textractor";
  const finder = useHookFinder(
    active && sameGame && status.running && (status.engine === "luna" || status.engine === "textractor"),
    status.running ? status.sessionId : undefined,
    capture?.sceneId,
  );
  const discovery = finder.result;
  const { visibleHooks: rankedHooks, likelyNoiseCount } = useRankedHookList(hooks, {
    targetLanguage, selectedHookId, showLikelyNoise, discovery,
  });
  const visibleHooks = rankHooks ? rankedHooks : hooks.map((hook) => ({ hook, quality: null, match: null }));
  const startDisabled =
    profileLoad !== "ready" ||
    profileBusy ||
    busy ||
    stopping ||
    preparingCapture ||
    engineStatus?.phase === "installing" ||
    (engineStatus?.installed === false &&
      ["downloading", "verifying"].includes(engineStatus.phase)) ||
    !capture?.exeName ||
    (engine === "agent" && agentScriptPath.trim().length === 0);
  const canApplyCode = Boolean(manualHookCode.trim()) && sameGame && (status.running ? !busy : !startDisabled);
  const applyManualCode = () => {
    if (!canApplyCode) return;
    if (status.running) void attachManual();
    else void startSession(manualHookCode.trim());
  };
  const startLabel = t(rankHooks ? "texthook.actions.searchHooks" : "texthook.actions.start");
  const statusBadgeText = status.running
    ? t(status.engine === "agent" && status.agentPhase
        ? AGENT_PHASE_LABEL_KEYS[status.agentPhase]
        : "texthook.status.attached")
    : capture?.exeName
      ? t("texthook.status.ready")
      : t("texthook.status.noTarget");

  const openExternal = useCallback((url: string) => void invokeIpc("open-external-link", url), []);

  const engineUpdateInProgress =
    updatingEngines ||
    ["downloading", "verifying", "waiting", "installing"].includes(engineStatus?.phase ?? "");
  const engineUpdateLabel =
    checkingEngines || engineStatus?.phase === "checking"
      ? t("texthook.updates.checking")
      : engineCheckFailed
        ? t("texthook.updates.checkFailed")
        : engineStatus?.phase === "error"
          ? t("texthook.updates.failed")
          : engineStatus?.phase === "waiting"
            ? t("texthook.updates.waiting")
            : engineStatus?.phase === "installing"
              ? t("texthook.updates.installing")
              : engineStatus?.phase === "verifying"
                ? t("texthook.updates.verifying")
                : engineStatus?.phase === "downloading" || updatingEngines
                  ? t("texthook.updates.downloading")
                  : engineStatus?.installed === false
                    ? t("texthook.updates.notInstalled")
                    : engineStatus?.installed ? t("texthook.updates.upToDate") : "";

  const currentView = HOOK_WORKSPACE_VIEWS.find((view) => view.id === workspaceView)!;
  const engineLabel = t("texthook.engine." + engine);
  const navigateWorkspace = (view: HookWorkspaceView) => {
    setWorkspaceView(view);
    setConsoleOpen(false);
  };
  const navigateWorkspaceTabs = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === "ArrowDown") next = (index + 1) % HOOK_WORKSPACE_VIEWS.length;
    else if (event.key === "ArrowUp")
      next = (index - 1 + HOOK_WORKSPACE_VIEWS.length) % HOOK_WORKSPACE_VIEWS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = HOOK_WORKSPACE_VIEWS.length - 1;
    else return;
    event.preventDefault();
    const view = HOOK_WORKSPACE_VIEWS[next];
    navigateWorkspace(view.id);
    document.getElementById("texthook-nav-" + view.id)?.focus();
  };

  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div
        id="texthook-workspace"
        className="texthook-desk"
        onKeyDown={(event) => {
          if (event.key === "Escape" && consoleOpen) {
            event.preventDefault();
            setConsoleOpen(false);
            document.getElementById("texthook-log-toggle")?.focus();
          }
        }}
      >
        {notice ? (
          <div
            className={`ocr-toast ocr-toast--${notice.type}`}
            role="status"
            aria-live="polite"
          >
            <span>{notice.message}</span>
          </div>
        ) : null}

        <aside className="th-sidebar">
          <div className="th-brand">
            <span className="th-brand-mark">
              <HookWorkspaceIcon name="live" />
            </span>
            <div>
              <strong>{t("texthook.workspace.title")}</strong>
              <span>{t("texthook.workspace.brandHint")}</span>
            </div>
          </div>
          <section
            className="th-target"
            aria-labelledby="texthook-capture-title"
          >
            <div className="th-target-label">
              <h2 id="texthook-capture-title">{t("texthook.workspace.currentGame")}</h2>
              <button
                type="button"
                className="th-icon-button"
                aria-label={t("texthook.capture.refresh")}
                onClick={() => void refreshActiveCapture()}
              >
                <HookWorkspaceIcon name="refresh" />
              </button>
            </div>
            <strong>{sceneDisplay}</strong>
            {!capture?.sceneName && !status.running && onChooseGame ? (
              <button type="button" className="ws-primary" onClick={onChooseGame}>
                {t("home.workspace.chooseGame")}
              </button>
            ) : (
              <span className="th-target-executable">{exeNameDisplay}</span>
            )}
            {status.running || capture?.pid ? (
              <span className="th-target-process">
                {t("texthook.capture.pid")} {status.running ? status.pid : capture?.pid}
                {" · "}
                {status.running ? status.arch : capture?.arch}
              </span>
            ) : null}
          </section>
          <nav
            className="th-navigation"
            role="tablist"
            aria-orientation="vertical"
            aria-label={t("texthook.workspace.navigation")}
          >
            {HOOK_WORKSPACE_VIEWS.map((view, index) => (
              <button
                type="button"
                role="tab"
                key={view.id}
                id={"texthook-nav-" + view.id}
                aria-selected={!consoleOpen && workspaceView === view.id}
                aria-controls={"texthook-view-" + view.id}
                tabIndex={workspaceView === view.id ? 0 : -1}
                onClick={() => navigateWorkspace(view.id)}
                onKeyDown={(event) => navigateWorkspaceTabs(event, index)}
              >
                <HookWorkspaceIcon name={view.id} />
                <span className="th-nav-label">{t(view.labelKey)}</span>
              </button>
            ))}
          </nav>
          <section
            className={"th-session texthook-session-card" + (status.running ? " is-attached" : "")}
            aria-label={t("texthook.capture.title")}
          >
            <div
              className="th-session-state"
              role="status"
            >
              <i aria-hidden="true" />
              {statusBadgeText}
            </div>
            <strong>{engineLabel}</strong>
            <span>
              {selectedHookId
                ? t("texthook.hooks.selected", { id: selectedHookId })
                : t("texthook.workspace.noHookSelected")}
            </span>
            <div className="th-session-actions">
              {SHOW_DEV_LARGE_PAYLOAD_TEST ? (
                <button
                  type="button"
                  onClick={() => void sendDevLargePayload()}
                >
                  {t("texthook.dev.sendLargePayload", { size: String(DEV_LARGE_PAYLOAD_LENGTH) })}
                </button>
              ) : null}
              {status.running ? (
                <>
                  <button
                    type="button"
                    className="danger"
                    disabled={stopping || (busy && !(status.engine === "agent" && status.agentPhase === "starting"))}
                    onClick={() => void stopSession()}
                  >
                    <HookWorkspaceIcon name="stop" />
                    <span className="th-action-label">{t("texthook.actions.stop")}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="th-primary"
                  disabled={startDisabled}
                  onClick={() => void startSession()}
                >
                  <HookWorkspaceIcon name="play" />
                  <span className="th-action-label">{startLabel}</span>
                </button>
              )}
              {!status.running && engine === "agent" && !agentScriptPath.trim() ? (
                <button
                  type="button"
                  className="th-text-button"
                  onClick={() => navigateWorkspace("live")}
                >
                  {t("texthook.agent.pickerTitle")}
                </button>
              ) : null}
            </div>
            {preparingCapture ? (
              <p
                className="texthook-card-hint"
                role="status"
              >
                {t("texthook.actions.preparing")}
              </p>
            ) : null}
          </section>
        </aside>

        <main className="th-main">
          <header className="th-page-header">
            <div className="th-page-title">
              <h1>{t(consoleOpen ? "texthook.log.title" : currentView.labelKey)}</h1>
            </div>
            <button
              id="texthook-log-toggle"
              type="button"
              className="th-log-toggle"
              aria-expanded={consoleOpen}
              aria-controls="texthook-view-console"
              onClick={() => setConsoleOpen((open) => !open)}
            >
              <HookWorkspaceIcon name={consoleOpen ? "close" : "log"} />
              <span>{t(consoleOpen ? "texthook.workspace.closeLog" : "texthook.log.title")}</span>
            </button>
          </header>
          <div className="th-pages">
            <section
              id="texthook-view-live"
              className="th-view th-live-view"
              role="tabpanel"
              aria-labelledby="texthook-nav-live"
              hidden={consoleOpen || workspaceView !== "live"}
              tabIndex={0}
            >
              <div
                className="th-live-setup"
                role="group"
                aria-label={t("texthook.workspace.engine")}
              >
                <div className="th-engine-picker">
                  <div className="input-group">
                    <label htmlFor="texthook-engine-select">{t("texthook.engine.label")}</label>
                    <select
                      id="texthook-engine-select"
                      value={engine}
                      onChange={(e) => setEngine(e.target.value as TextHookEngine)}
                      disabled={status.running}
                    >
                      <option value="luna">{t("texthook.engine.luna")}</option>
                      <option value="textractor">{t("texthook.engine.textractor")}</option>
                      <option value="agent">{t("texthook.engine.agent")}</option>
                    </select>
                  </div>
                </div>
                <div className="texthook-engine-extras">
                  {/* Agent-specific configuration */}
                  {engine === "agent" ? (
                    <div className="texthook-agent-config">
                      <div className="input-group texthook-agent-script-field">
                        <label htmlFor="texthook-agent-script-input">
                          {t("texthook.agent.scriptPath")}
                        </label>
                        <div className="texthook-agent-script-picker">
                          <input
                            id="texthook-agent-script-input"
                            type="text"
                            value={agentScriptPath}
                            disabled={status.running}
                            placeholder={t("texthook.agent.scriptPlaceholder")}
                            onChange={(e) => setAgentScriptPath(e.target.value)}
                          />
                          <div className="link-row texthook-agent-script-actions">
                            <button
                              type="button"
                              className="secondary"
                              disabled={status.running}
                              aria-busy={searchingAgentScripts}
                              aria-disabled={searchingAgentScripts || undefined}
                              onClick={() => void openAgentScriptSearch()}
                            >
                              {t(searchingAgentScripts ? "texthook.agent.searching" : "texthook.agent.search")}
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              disabled={status.running}
                              onClick={() => void browseAgentScript()}
                            >
                              {t("texthook.agent.browse")}
                            </button>
                            {status.running && status.engine === "agent" && status.agentHasUi ? (
                              <button
                                type="button"
                                className="secondary"
                                onClick={() => void showAgentScriptUi()}
                              >
                                {t("texthook.agent.showScriptUi")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                      </div>
                      <div className="input-group texthook-agent-detached">
                        <label htmlFor="texthook-agent-detached-input">
                          <input
                            id="texthook-agent-detached-input"
                            type="checkbox"
                            checked={agentDetached}
                            disabled={status.running}
                            onChange={(e) => setAgentDetached(e.target.checked)}
                          />
                          {t("texthook.agent.runDetached")}
                        </label>
                        <span className="texthook-card-hint">
                          {t("texthook.agent.runDetachedHint")}
                        </span>
                      </div>
                    </div>
                  ) : null}
                </div>

                {rankHooks && !status.running && !manualOpen && !manualHookCode ? (
                  <button type="button" className="th-manual-toggle" onClick={() => setManualOpen(true)}>
                    {t("texthook.profile.enterCode")}
                  </button>
                ) : rankHooks ? (
                  <section className="texthook-manual-hook" aria-labelledby="texthook-manual-title">
                    <h2
                      id="texthook-manual-title"
                      className="th-visually-hidden"
                    >
                      {t("texthook.steps.manualHookLabel")}
                    </h2>
                    <div className="input-group">
                      <label
                        htmlFor="texthook-manual-input"
                        data-tip={t("texthook.profile.manualHookHint")}
                      >
                        {t("texthook.profile.manualHook")}
                      </label>
                      <div className="th-inline-field">
                        <input
                          id="texthook-manual-input"
                          type="text"
                          value={manualHookCode}
                          autoFocus={manualOpen && !status.running}
                          placeholder="HB4@0"
                          spellCheck={false}
                          onChange={(e) => setManualHookCode(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              applyManualCode();
                            }
                            if (e.key === "Escape" && !manualHookCode && !status.running) setManualOpen(false);
                          }}
                        />
                        {manualHookCode.trim() && (
                          <button type="button" disabled={!canApplyCode} onClick={applyManualCode}>
                            {t(status.running ? "texthook.profile.attachManual" : "texthook.profile.startWithCode")}
                          </button>
                        )}
                      </div>
                    </div>
                  </section>
                ) : null}
                {profileLoad === "failed" ? (
                  <div role="alert" className="th-hook-warning th-profile-error">
                    {t("texthook.errors.profileLoadFailed")}
                    <button type="button" onClick={() => void refreshActiveCapture()}>{t("settings.workspace.retry")}</button>
                  </div>
                ) : !sameGame && profileLoad === "ready" ? (
                  <p role="status" className="th-hook-warning">{t("texthook.profile.otherGame", { exe: exeNameDisplay })}</p>
                ) : null}
                {status.running && status.lunaAlreadyInjected ? (
                  <p className="th-hook-warning" role="status">
                    {t("texthook.notice.lunaAlreadyInjected", { game: exeNameDisplay })}
                  </p>
                ) : engine === "luna" && !!loadedHookModules?.length && (
                  <p className="th-hook-warning" role="status">
                    {t("texthook.notice.preloadedHooks", {
                      game: exeNameDisplay,
                      modules: loadedHookModules.join(", "),
                    })}
                  </p>
                )}
              </div>

              <div className="texthook-live-grid">
                <section className="th-pane texthook-hook-list">
                  <header className="th-pane-header">
                    <div className="th-pane-title">
                      <h2 className="texthook-section-title">{t("texthook.hooks.title")}</h2>
                      {visibleHooks.length > 0 && (
                        <span className="th-chip texthook-hook-count">
                          {t("texthook.hooks.count", { count: visibleHooks.length })}
                        </span>
                      )}
                    </div>
                    {!discovery && visibleHooks.length > 0 ? <p className="texthook-card-hint">{t("texthook.hooks.selectHint")}</p> : null}
                    <HookFinderStatus finder={finder} hooks={visibleHooks} selectedHookId={selectedHookId} />
                  </header>
                  <div className="th-pane-body texthook-hooks">
                    {visibleHooks.length === 0 ? (
                      <div className="texthook-empty">
                        {rankHooks && likelyNoiseCount > 0
                          ? t("texthook.hooks.onlyNoise")
                          : status.running
                            ? t("texthook.hooks.waiting")
                            : !capture?.exeName
                              ? t("texthook.hooks.noGame")
                              : engine === "agent" && !agentScriptPath.trim()
                                ? t("texthook.agent.pickerTitle")
                                : t("texthook.hooks.notRunning", { action: startLabel })}
                      </div>
                    ) : (
                      <ul className="texthook-hook-rows">
                        {visibleHooks.map(({ hook, quality, match }) => {
                          const isSelected = hook.id === selectedHookId;
                          return (
                            <li
                              key={hook.id}
                              className={`texthook-hook-row ${isSelected ? "selected" : ""} ${quality?.likelyNoise ? "texthook-hook-row--noise" : ""}`}
                            >
                              <button
                                type="button"
                                className="texthook-hook-button"
                                onClick={() => void selectHook(hook.id, discovery && match ? {
                                  sessionId: discovery.sessionId,
                                  sceneId: discovery.sceneId,
                                  processorOverrides: match.processorOverrides,
                                } : undefined)}
                                aria-pressed={isSelected}
                                aria-label={t("texthook.hooks.rowLabel", {
                                  id: hook.id,
                                  name: hook.function,
                                })}
                              >
                                <span className="texthook-hook-id">#{hook.id}</span>
                                <span className="texthook-hook-fn">
                                  <span className="texthook-hook-name">{hook.function}</span>
                                  <HookQualityLabel quality={quality} />
                                  <HookMatchDetails match={match} />
                                </span>
                                <span className="texthook-hook-preview" title={match?.sample}>
                                  {match?.output || hook.preview || t("texthook.hooks.noTextYet")}
                                </span>
                                <span
                                  className="texthook-hook-radio"
                                  aria-hidden="true"
                                >
                                  <span className="texthook-hook-radio-dot" />
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                  {rankHooks && (likelyNoiseCount > 0 || showLikelyNoise) ? (
                    <div className="th-pane-footer texthook-hook-filters">
                      <HookNoiseToggle
                        id="texthook-show-noise"
                        count={likelyNoiseCount}
                        targetLanguage={targetLanguage}
                        checked={showLikelyNoise}
                        onChange={setShowLikelyNoise}
                      />
                    </div>
                  ) : null}
                </section>

                <section className="th-pane texthook-output-card">
                  <header className="th-pane-header">
                    <div className="th-pane-title">
                      <h2 className="texthook-section-title">{t("texthook.output.title")}</h2>
                      {selectedHookId ? (
                        <span className="th-chip th-chip--accent">
                          {t("texthook.hooks.selected", { id: selectedHookId })}
                        </span>
                      ) : null}
                    </div>
                    {textLines.length > 0 && <p className="texthook-card-hint">{t("texthook.output.checkHint")}</p>}
                  </header>
                  <div
                    className="th-pane-body texthook-output"
                    ref={textScrollRef}
                    tabIndex={0}
                    role="region"
                    aria-label={t("texthook.output.title")}
                  >
                    {textLines.length > 0 ? (
                      <ul className="texthook-output-list">
                        {textLines.map((line) => (
                          <li
                            key={line.id}
                            className="texthook-output-line"
                          >
                            <pre className="texthook-output-pre">{line.text || t("texthook.output.filteredOut")}</pre>
                            <button
                              type="button"
                              className="texthook-output-copy"
                              aria-label={t("texthook.output.copyLine")}
                              title={t("texthook.output.copyLine")}
                              disabled={!line.text}
                              onClick={() => window.clipboard.writeText(line.text)}
                            >
                              <svg viewBox="0 0 24 24" aria-hidden="true">
                                <rect x="8" y="8" width="12" height="13" rx="2" />
                                <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
                              </svg>
                            </button>
                            <button
                              type="button"
                              className="texthook-output-original"
                              aria-label={t("texthook.output.original")}
                              data-tip={`${t("texthook.output.original")}\n${line.originalText}`}
                            >
                              <svg viewBox="0 0 24 24" aria-hidden="true">
                                <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" />
                                <circle cx="12" cy="12" r="3" />
                              </svg>
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="texthook-empty">
                        {selectedHookId
                          ? t("texthook.output.waiting")
                          : t("texthook.output.selectHook")}
                      </div>
                    )}
                  </div>
                  <div className="th-pane-footer">
                    <label
                      className="th-clipboard-toggle"
                      htmlFor="texthook-copy-to-clipboard"
                    >
                      <input
                        id="texthook-copy-to-clipboard"
                        type="checkbox"
                        checked={copyToClipboard}
                        onChange={(e) => toggleCopyToClipboard(e.target.checked)}
                      />
                      {t("texthook.profile.copyToClipboard")}
                    </label>
                  </div>
                </section>
              </div>

              <section className="texthook-profile-card" hidden={!capture?.exeName || !sameGame}>
                <div className="texthook-profile-row">
                  <div className="texthook-profile-summary">
                    <div className="texthook-profile-heading">
                      <h2 className="texthook-section-title">{t("texthook.profile.title")}</h2>
                      <span
                        className="texthook-profile-state"
                        role="status"
                        aria-live="polite"
                        aria-label={saveLabel}
                      >
                        {showSavedProfile ? (
                          <span className="th-badge">{t("texthook.profile.saved")}</span>
                        ) : null}
                      </span>
                    </div>
                    <p
                      id="texthook-save-hint"
                      className="texthook-card-hint"
                    >
                      {t(!hasHook ? "texthook.profile.settingsHint"
                        : rankHooks ? "texthook.profile.autoSaveHint" : "texthook.profile.saveHint")}
                    </p>
                  </div>
                  <div className="link-row texthook-profile-actions">
                    <label className="texthook-profile-auto">
                      <input
                        type="checkbox"
                        checked={autoHook}
                        onChange={(event) => setAutoHook(event.target.checked)}
                      />
                      {t("texthook.profile.autoHook")}
                    </label>
                    <button
                      type="button"
                      className="secondary texthook-save-hook"
                      disabled={!canEditProfile}
                      aria-describedby="texthook-save-hint"
                      onClick={() => void saveProfile()}
                    >
                      {saveLabel}
                    </button>
                    {savedProfile && (
                      <button type="button" className="danger texthook-quiet-action" disabled={!canEditProfile}
                        onClick={() => setConfirmDelete(true)}>
                        {t("texthook.profile.delete")}
                      </button>
                    )}
                  </div>
                </div>
              </section>
            </section>

            <section
              id="texthook-view-output"
              className="th-view texthook-capture-options"
              role="tabpanel"
              aria-labelledby="texthook-nav-output"
              hidden={consoleOpen || workspaceView !== "output"}
              tabIndex={0}
            >
              <div className="texthook-options-body">
                <div className="form-group ocr-form-group">
                  <div className="input-group">
                    <label htmlFor="texthook-flush-delay-input">
                      {t(adaptiveFlushDelay ? "texthook.profile.maxWindow" : "texthook.profile.flushDelay")}
                    </label>
                    <input
                      id="texthook-flush-delay-input"
                      type="number"
                      min="0"
                      max={String(MAX_FLUSH_DELAY_MS)}
                      step="10"
                      value={flushDelayInput}
                      onChange={(e) => updateFlushDelay(e.target.value)}
                      onFocus={() => {
                        flushDelayInputFocusedRef.current = true;
                      }}
                      onBlur={commitFlushDelayInput}
                    />
                    <label className="texthook-profile-auto">
                      <input
                        type="checkbox"
                        checked={adaptiveFlushDelay}
                        onChange={(event) => {
                          const enabled = event.target.checked;
                          setAdaptiveFlushDelay(enabled);
                          if (status.running) void invokeIpc("texthook.setAdaptiveFlushDelay", enabled);
                        }}
                      />
                      {t("texthook.profile.adaptiveFlushDelay")}
                    </label>
                    {adaptiveFlushDelay && status.running && status.effectiveFlushDelayMs !== undefined && (
                      <small>{t("texthook.profile.currentWindow", { ms: String(status.effectiveFlushDelayMs) })}</small>
                    )}
                  </div>
                  <div className="input-group">
                    <label
                      htmlFor="texthook-max-buffer-size-input"
                      data-tip={t("texthook.global.maxBufferSizeHint")}
                    >
                      {t("texthook.global.maxBufferSize")}
                    </label>
                    <input
                      id="texthook-max-buffer-size-input"
                      type="number"
                      min="1"
                      max={String(MAX_TEXT_HOOK_MAX_BUFFER_SIZE)}
                      step="100"
                      value={maxBufferSizeInput}
                      onChange={(e) => updateMaxBufferSize(e.target.value)}
                      onFocus={() => {
                        maxBufferSizeInputFocusedRef.current = true;
                      }}
                      onBlur={() => void commitMaxBufferSizeInput()}
                    />
                  </div>
                </div>
              </div>
            </section>

            <section
              id="texthook-view-console"
              className="th-view th-console-view"
              role="region"
              aria-label={t("texthook.log.title")}
              hidden={!consoleOpen}
              tabIndex={0}
            >
              <div className="th-console-toolbar">
                <span className="th-console-state">
                  <i aria-hidden="true" />
                  {statusBadgeText}
                </span>
                <button
                  type="button"
                  onClick={() => setLogLines([])}
                >
                  {t("texthook.workspace.clearLog")}
                </button>
              </div>
              <div
                className="texthook-log"
                ref={logScrollRef}
                tabIndex={0}
                role="region"
                aria-label={t("texthook.log.title")}
              >
                {logLines.length === 0 ? (
                  <div className="texthook-empty">{t("texthook.log.empty")}</div>
                ) : (
                  <ul className="texthook-log-list">
                    {logLines.map((line) => {
                      const { origin, rest } = splitLogOrigin(line.message);
                      return (
                        <li
                          key={line.id}
                          className={`texthook-log-line texthook-log-line--${line.level}`}
                        >
                          {origin ? (
                            <>
                              <span className={`log-origin-badge log-origin-badge--${originCategory(origin)}`}>
                                [{origin}]
                              </span>{" "}
                              {rest}
                            </>
                          ) : (
                            line.message
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </section>

            <section
              id="texthook-view-tools"
              className="th-view"
              role="tabpanel"
              aria-labelledby="texthook-nav-tools"
              hidden={consoleOpen || workspaceView !== "tools"}
              tabIndex={0}
            >
              <div className="th-tools-content">
                <section
                  className="texthook-section texthook-engine-maintenance"
                  aria-labelledby="texthook-engine-updates-title"
                >
                  <div className="texthook-section-body texthook-maintenance-body">
                    <div className="th-section-heading">
                      <h2 id="texthook-engine-updates-title">{t("texthook.updates.title")}</h2>
                      <span
                        role="status"
                        aria-live="polite"
                      >
                        {engineUpdateLabel}
                      </span>
                    </div>
                    <p>{t("texthook.updates.buildPinDescription")}</p>
                    {engineStatus?.installed ? (
                      <p>
                        {t("texthook.updates.installed", {
                          version: engineStatus.version ?? t("texthook.updates.unknownVersion"),
                        })}
                      </p>
                    ) : null}
                    {engineStatus?.pinnedVersion ? (
                      <p>{t("texthook.updates.buildPin", { version: engineStatus.pinnedVersion })}</p>
                    ) : null}
                    {engineStatus?.engineVersions ? (
                      <p>{t("texthook.updates.buildVersions", engineStatus.engineVersions)}</p>
                    ) : null}
                    {engineStatus?.progress ? (
                      <p>
                        {t("texthook.updates.progress", {
                          current: String(engineStatus.progress.fileIndex + 1),
                          total: String(engineStatus.progress.totalFiles),
                          file: engineStatus.progress.file,
                        })}
                      </p>
                    ) : null}
                    {engineStatus?.error ? (
                      <p className="texthook-maintenance-error">{engineStatus.error}</p>
                    ) : null}
                    {engineActionNotice ? (
                      <p
                        className={
                          "texthook-maintenance-feedback texthook-maintenance-feedback--" +
                          engineActionNotice.type
                        }
                        role="status"
                      >
                        {engineActionNotice.message}
                      </p>
                    ) : null}
                    <div className="link-row">
                      <button
                        type="button"
                        className="secondary"
                        disabled={
                          checkingEngines ||
                          engineStatus?.phase === "checking" ||
                          engineUpdateInProgress ||
                          preparingCapture
                        }
                        onClick={() => void refreshEngineStatus(true)}
                      >
                        {t("texthook.updates.check")}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={
                          busy || engineUpdateInProgress || preparingCapture || !engineStatus
                        }
                        onClick={() => void downloadEngines()}
                      >
                        {t(engineStatus?.installed ? "texthook.updates.repair" : "texthook.updates.install")}
                      </button>
                    </div>
                  </div>
                </section>
                <section
                  className="texthook-section texthook-help"
                  aria-labelledby="texthook-notice-title"
                >
                  <h2 id="texthook-notice-title">{t("texthook.notice.title")}</h2>
                  <div className="texthook-section-body texthook-notice-card">
                    <p>{t("texthook.notice.description")}</p>
                    <p>{t("texthook.notice.engineGuide")}</p>
                    <p>
                      {t("texthook.notice.processingPrefix")}
                      <button
                        type="button"
                        className="texthook-notice-link"
                        onClick={() => onNavigateTab?.("textprocessing")}
                      >
                        {t("app.tabs.textProcessing")}
                      </button>
                      {t("texthook.notice.processingSuffix")}
                    </p>
                  </div>
                </section>
                <footer className="home-support texthook-credits">
                  <span
                    className="texthook-credits__mark"
                    aria-hidden="true"
                  >
                    !
                  </span>
                  <span className="home-support__text">{t("texthook.credits.text")}</span>
                  <a
                    href={AGENT_RELEASES_URL}
                    className="home-support__link"
                    onClick={(e) => {
                      e.preventDefault();
                      openExternal(AGENT_RELEASES_URL);
                    }}
                  >
                    {t("texthook.credits.agent")}
                  </a>
                  <a
                    href={TEXTRACTOR_RELEASES_URL}
                    className="home-support__link"
                    onClick={(e) => {
                      e.preventDefault();
                      openExternal(TEXTRACTOR_RELEASES_URL);
                    }}
                  >
                    {t("texthook.credits.textractor")}
                  </a>
                  <a
                    href={LUNA_TRANSLATOR_RELEASES_URL}
                    className="home-support__link"
                    onClick={(e) => {
                      e.preventDefault();
                      openExternal(LUNA_TRANSLATOR_RELEASES_URL);
                    }}
                  >
                    {t("texthook.credits.luna")}
                  </a>
                </footer>
              </div>
            </section>
          </div>
        </main>
        {active && confirmDelete && canEditProfile && savedProfile && (
          <DeleteHookDialog
            name={savedProfile.sceneId ? capture?.sceneName || savedProfile.exeName : savedProfile.exeName}
            shared={!savedProfile.sceneId}
            onCancel={() => setConfirmDelete(false)}
            onDelete={() => void deleteProfile()}
          />
        )}
        {agentScriptDialog ? (
          <AgentScriptSearchDialog
            candidates={agentScriptDialog.candidates}
            query={agentScriptDialog.query}
            selectedPath={agentScriptPath}
            title={t("texthook.agent.pickerTitle")}
            closeLabel={t("texthook.agent.pickerClose")}
            searchPlaceholder={t("texthook.agent.searchPlaceholder")}
            noResultsLabel={t("texthook.agent.pickerNoResults")}
            onClose={() => setAgentScriptDialog(null)}
            onQueryChange={(query) =>
              setAgentScriptDialog((current) => (current ? { ...current, query } : current))
            }
            onSelect={pickAgentScriptCandidate}
            getCandidateMeta={() => t("texthook.agent.scriptCandidate")}
          />
        ) : null}
      </div>
    </div>
  );
}

export default TextHookTab;
