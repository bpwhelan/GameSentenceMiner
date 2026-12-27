import { useSelectorAutoRefresh } from "./tabs/useSelectorAutoRefresh";
import { useOCRPreview } from "./tabs/useOCRPreview";
import { InlineAreaSelector } from "./tabs/InlineAreaSelector";
import type { OcrPreviewFrame } from "../../../shared/ocr_preview";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAvailableTab } from "../../../shared/desktopTabs";
import { WorkspaceIcon } from "./Workspace";
import { useReaderOcr } from "./reader/useReaderOcr";
import "./ReaderCapturePanel.css";
import { retainEqual, startVisiblePolling } from '../lib/visiblePolling';
import { invokeIpc, onIpc } from "../lib/ipc";
import { useTranslation } from "../i18n";
import { ReaderCapturePreview } from "./ReaderCapturePreview";
import { PreviewCropBanner } from "./CaptureCropBanner";
import type { ObsScene, SceneLaunchProfile, SceneOcrMode } from "../types/models";
import { AgentScriptDisplay } from "./AgentScriptDisplay";
import { AgentScriptSearchDialog } from "./AgentScriptSearchDialog";
import {
  HookFinderStatus, HookMatchDetails, HookNoiseToggle, HookQualityLabel, selectTextHook, useHookFinder, useRankedHookList,
  type HookFinderSelection, type ProcessorOverrides,
} from "./HookFinder";
import {
  buildAgentScriptCandidateList,
  getHighConfidenceAgentScriptCandidate,
  normalizeAgentScriptPathForCompare,
  type AgentScriptCandidate,
} from "../../../shared/agent_scripts";

type TextHookEngine = "luna" | "textractor" | "agent";
type CaptureMethod = "ocr" | "hook" | "agent";
type CaptureSource = "none" | TextHookEngine | "ocr";
type NavigateTab = "ocr" | "textprocessing";

interface ReaderCapturePanelProps {
  initialScene: ObsScene;
  onChangeWindow?: (scene: ObsScene, trigger: HTMLButtonElement, kind: string) => void;
  draft?: ReaderCaptureDraft;
  onDraftChange?: (sceneId: string, draft: ReaderCaptureDraft | null) => void;
  status?: string;
  warning?: boolean;
  nativeCapture?: boolean | null;
  onClose: () => void;
  onNavigateTab?: (tab: NavigateTab, page?: "excluded") => void;
}

interface ActiveCapture {
  sceneName: string;
  sceneId: string;
  exeName: string | null;
  windowTitle?: string | null;
  error?: string;
}

interface ResolveAgentScriptResponse {
  status?: string;
  path?: string;
  reason?: string;
  isSwitchTarget?: boolean;
  titleId?: string | null;
  candidates?: AgentScriptCandidate[];
  processName?: string | null;
  windowTitle?: string | null;
}

interface ListAgentScriptsResponse {
  status?: string;
  path?: string;
  scripts?: string[];
  message?: string;
}

interface AgentScriptSearchDialogState {
  candidates: AgentScriptCandidate[];
  query: string;
}

interface HookEntry {
  id: string;
  function: string;
  preview: string;
  samples: string[];
}

interface RuntimeStatusRunning {
  running: true;
  engine: TextHookEngine;
  arch: "x86" | "x64";
  pid: number;
  exeName: string;
  selectedHookId: string | null;
  hookCount: number;
  flushDelayMs?: number;
  agentScriptPath?: string;
  sessionId?: string;
  processorOverrides?: ProcessorOverrides | null;
}

interface RuntimeStatusStopped {
  running: false;
}

type RuntimeStatus = RuntimeStatusRunning | RuntimeStatusStopped;

interface SavedHookProfile {
  sceneId?: string;
  engine: TextHookEngine;
  autoHook: boolean;
  flushDelayMs?: number;
  adaptiveFlushDelay?: boolean;
  copyToClipboard?: boolean;
  hookId?: string | null;
  hookFunction?: string | null;
  processorOverrides?: ProcessorOverrides | null;
  manualHookCode?: string | null;
  agentScriptPath?: string | null;
  agentDetached?: boolean;
}

interface StartupChoices {
  textSource: CaptureSource;
  textSourceChanged: boolean;
  launchTextHook: boolean;
  ocrMode: SceneOcrMode;
  launchOverlay: boolean;
  selectedAgentScript: string;
  acceptedHook: {
    id: string | null;
    function: string | null;
    processorOverrides?: ProcessorOverrides | null;
  } | null;
}

// Drafts live in the reader for this session. Never apply a previous window's
// hook, or restore old choices over a profile edited from another page.
export interface ReaderCaptureDraft {
  targetKey: string;
  baseline: string;
  method: CaptureMethod;
  choices: StartupChoices;
}

function startupBaseline(automation: SceneLaunchProfile | null, profile: SavedHookProfile | null) {
  // Hook activity updates lastUsed even when the saved setup hasn't changed.
  return JSON.stringify([automation, profile], (key, value) => key === "lastUsed" ? undefined : value);
}

function startupChoices(automation: SceneLaunchProfile | null, profile: SavedHookProfile | null): StartupChoices {
  const hook = profile && ["luna", "textractor", "agent"].includes(profile.engine) ? profile : null;
  const ocrMode = automation?.ocrMode ?? "none";
  return {
    textSource: hook?.engine ?? (ocrMode === "none" ? "none" : "ocr"),
    textSourceChanged: false,
    launchTextHook: hook?.autoHook ?? true,
    ocrMode,
    launchOverlay: automation?.launchOverlay ?? false,
    selectedAgentScript: hook?.engine === "agent" ? hook.agentScriptPath ?? "" : "",
    acceptedHook: hook ? {
      id: hook.hookId ?? null,
      function: hook.hookFunction ?? null,
      processorOverrides: hook.processorOverrides,
    } : null,
  };
}

const DEFAULT_FLUSH_DELAY_MS = 100;

function hasHookText(hook: HookEntry): boolean {
  if (hook.preview.trim().length > 0) return true;
  return hook.samples.some((sample) => sample.trim().length > 0);
}

export function ReaderCapturePanel({
  initialScene: activeScene,
  onChangeWindow,
  draft,
  onDraftChange,
  status,
  warning,
  nativeCapture = false,
  onClose,
  onNavigateTab,
}: ReaderCapturePanelProps) {
  const t = useTranslation();
  const panel = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const supportsHooks = isAvailableTab("texthook", window.gsmEnv?.platform ?? "win32");
  const [method, setMethod] = useState<CaptureMethod>("ocr");
  const hookVisible = supportsHooks && method !== "ocr";
  const [capture, setCapture] = useState<ActiveCapture | null>(null);
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentCandidates, setAgentCandidates] = useState<AgentScriptCandidate[]>([]);
  const [agentSamples, setAgentSamples] = useState<string[]>([]);
  const [isSwitchTarget, setIsSwitchTarget] = useState<boolean | undefined>();
  const [agentSearchDialog, setAgentSearchDialog] = useState<AgentScriptSearchDialogState | null>(null);
  const [hookEngine, setHookEngine] = useState<Exclude<TextHookEngine, "agent">>("luna");
  const [hookStatus, setHookStatus] = useState<RuntimeStatus>({ running: false });
  const [hooks, setHooks] = useState<HookEntry[]>([]);
  const [selectedHookId, setSelectedHookId] = useState<string | null>(null);
  const [targetLanguage, setTargetLanguage] = useState("");
  const [showLikelyNoise, setShowLikelyNoise] = useState(false);
  const [choices, setChoices] = useState(() => startupChoices(null, null));
  const { textSource, textSourceChanged, launchTextHook, ocrMode, launchOverlay, selectedAgentScript, acceptedHook } = choices;
  const [selecting, setSelecting] = useState(false);
  const [selectorError, setSelectorError] = useState(false);
  const [exclusion, setExclusion] = useState<"removing" | "removed" | "failed" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [hookBusy, setHookBusy] = useState(false);
  const [preparingHookEngine, setPreparingHookEngine] = useState(false);
  const [contextLoading, setContextLoading] = useState(true);
  const [contextError, setContextError] = useState<"captureWizard.errors.contextFailed" | "captureWizard.panel.gameChanged" | null>(null);
  const contextFailed = !!contextError;
  const [savedHookProfile, setSavedHookProfile] = useState<SavedHookProfile | null>(null);
  const [savedSceneProfile, setSavedSceneProfile] = useState<SceneLaunchProfile | null>(null);
  const initialDraft = useRef(draft);
  const loadedSceneRef = useRef<string | null>(null);
  const [selectorInitial, setSelectorInitial] = useState<OcrPreviewFrame | null>(null);
  const [selectorAutoRefresh, setSelectorAutoRefresh] = useSelectorAutoRefresh();
  const contextRevision = useRef(0);
  const ocrChanged = ocrMode !== (savedSceneProfile?.ocrMode ?? "none");
  const overlayChanged = launchOverlay !== (savedSceneProfile?.launchOverlay ?? false);
  const hookChanged = textSourceChanged ||
    (textSource !== "none" && textSource !== "ocr" && launchTextHook !== (savedHookProfile?.autoHook ?? true));
  const startupDirty = ocrChanged || overlayChanged || hookChanged;

  useLayoutEffect(() => {
    if (!onDraftChange || contextLoading || contextFailed || !loadedSceneRef.current) return;
    onDraftChange(activeScene.id, startupDirty ? {
      targetKey: loadedSceneRef.current,
      baseline: startupBaseline(savedSceneProfile, savedHookProfile),
      method, choices,
    } : null);
  }, [activeScene.id, choices, contextFailed, contextLoading, method, onDraftChange, savedHookProfile,
    savedSceneProfile, startupDirty]);

  const exeName = capture?.exeName ?? null;
  const selectedHook = hooks.find((hook) => hook.id === selectedHookId) ?? null;
  const ocr = useReaderOcr(activeScene.id);
  useLayoutEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [method]);
  const hasTextHook = textSource === "agent" || textSource === "luna" || textSource === "textractor";
  const preserveLegacyHook = (!supportsHooks || !textSourceChanged) && !savedHookProfile && !!savedSceneProfile && savedSceneProfile.textHookMode !== "none";
  const runtimeMatchesCapture = hookStatus.running && !!exeName &&
    hookStatus.exeName.toLowerCase() === exeName.toLowerCase();
  const recommendedAgent = useMemo(
    () => getHighConfidenceAgentScriptCandidate(agentCandidates, { isSwitchTarget }),
    [agentCandidates, isSwitchTarget]
  );
  const runningScript = runtimeMatchesCapture && hookStatus.running && hookStatus.engine === "agent"
    ? hookStatus.agentScriptPath : null;
  const displayedAgentScript = selectedAgentScript || runningScript || recommendedAgent?.path || "";

  const rankHooks = hookStatus.running && hookStatus.engine !== "agent";
  const finder = useHookFinder(
    method === "hook" && runtimeMatchesCapture && rankHooks,
    hookStatus.running ? hookStatus.sessionId : undefined,
    activeScene.id,
  );
  const discovery = finder.result;
  const { visibleHooks: rankedHooks, likelyNoiseCount } = useRankedHookList(hooks, {
    targetLanguage, selectedHookId, showLikelyNoise, discovery,
  });
  const visibleHooks = runtimeMatchesCapture
    ? (rankHooks ? rankedHooks : hooks.filter(hasHookText).map((hook) => ({ hook, quality: null, match: null })))
    : [];

  const sourceLabel = useMemo(() => {
    const source = supportsHooks && preserveLegacyHook ? savedSceneProfile?.textHookMode : textSource;
    if (source === "agent") return t("captureWizard.profile.sourceAgent");
    if (source === "luna") return t("captureWizard.profile.sourceLuna");
    if (source === "textractor") return t("captureWizard.profile.sourceTextractor");
    if (source === "ocr") return t("captureWizard.profile.sourceOcr");
    return t("captureWizard.profile.sourceNone");
  }, [supportsHooks, preserveLegacyHook, savedSceneProfile?.textHookMode, textSource, t]);

  const refreshContext = useCallback(async () => {
    const revision = ++contextRevision.current;
    setContextLoading(true);
    try {
      const [targetScene, activeCapture] = await Promise.all([
        invokeIpc<ObsScene | null>("obs.getActiveScene"),
        supportsHooks ? invokeIpc<ActiveCapture | null>("texthook.getActiveCapture") : null
      ]);
      if (contextRevision.current !== revision) return;
      // The panel stays bound to the game in its header until the reader
      // replaces it. The hook and scene services can update at different times.
      if (targetScene?.id !== activeScene.id || (activeCapture?.sceneId && activeCapture.sceneId !== activeScene.id)) {
        setContextError("captureWizard.panel.gameChanged");
        return;
      }
      setCapture(activeCapture);
      setContextError(null);
      const targetKey = `${targetScene.id}:${activeCapture?.exeName ?? ""}`;
      if (loadedSceneRef.current !== targetKey) {
        loadedSceneRef.current = targetKey;
        setChoices(startupChoices(null, null));
        setAgentCandidates([]);
        setAgentSamples([]);
        setIsSwitchTarget(undefined);
        setAgentSearchDialog(null);
        setHooks([]);
        setSelectedHookId(null);
        setHookStatus({ running: false });
        setHookEngine("luna");
        setSelecting(false);
        setSelectorError(false);
        setSelectorInitial(null);
        setMethod("ocr");
        setSavedSceneProfile(null);
        setSavedHookProfile(null);
        setStatusMessage(null);
        const [automation, profile] = await Promise.all([
          invokeIpc<SceneLaunchProfile | null>("settings.getSceneLaunchProfile", targetScene),
          activeCapture?.exeName
            ? invokeIpc<SavedHookProfile | null>("texthook.getProfile", {
                exeName: activeCapture.exeName, sceneId: targetScene.id
              })
            : Promise.resolve(null)
        ]);
        if (contextRevision.current !== revision) return;
        setSavedSceneProfile(automation);
        setSavedHookProfile(profile);
        const pending = initialDraft.current;
        initialDraft.current = undefined;
        const restore = pending?.targetKey === targetKey && pending.baseline === startupBaseline(automation, profile);
        const next = restore ? pending.choices : startupChoices(automation, profile);
        setChoices(next);
        if (next.textSource === "luna" || next.textSource === "textractor") setHookEngine(next.textSource);
        if (restore) setMethod(pending.method);
        else if (profile?.autoHook && next.textSource !== "ocr" && next.textSource !== "none") {
          setMethod(next.textSource === "agent" ? "agent" : "hook");
        }
        if (pending && !restore) setStatusMessage(t("captureWizard.panel.reloaded"));
      }
    } catch {
      if (contextRevision.current !== revision) return;
      loadedSceneRef.current = null;
      setContextError("captureWizard.errors.contextFailed");
    } finally {
      if (contextRevision.current === revision) setContextLoading(false);
    }
  }, [activeScene.id, supportsHooks, t]);

  useEffect(() => {
    if (nativeCapture !== null) void refreshContext();
    return () => { ++contextRevision.current; };
  }, [refreshContext, nativeCapture]);

  const loadAgentCandidates = useCallback(async (search = false) => {
    const contextKey = loadedSceneRef.current;
    setAgentLoading(true);
    setStatusMessage(null);
    try {
      const [resolved, listed] = await Promise.all([
        invokeIpc<ResolveAgentScriptResponse>("settings.resolveAgentScriptForScene", {
          scene: activeScene
        }),
        invokeIpc<ListAgentScriptsResponse>("settings.listAgentScripts", {})
      ]);
      if (loadedSceneRef.current !== contextKey) return;
      const scripts = Array.isArray(listed?.scripts) ? listed.scripts : [];
      const candidates = buildAgentScriptCandidateList({
        searchContext: {
          sceneName: activeScene.name,
          windowTitle: resolved?.windowTitle ?? capture?.windowTitle,
          processName: resolved?.processName ?? capture?.exeName
        },
        scripts,
        resolvedCandidates: Array.isArray(resolved?.candidates) ? resolved.candidates : [],
        resolvedPath: resolved?.status === "success" ? resolved.path : null,
        resolvedReason: resolved?.reason,
      });

      setIsSwitchTarget(resolved?.isSwitchTarget);
      setAgentCandidates(candidates);
      if (!search) return;
      if (candidates.length === 0) {
        setStatusMessage(listed?.message ?? t("captureWizard.agent.noMatches"));
        return;
      }

      setAgentSearchDialog({
        candidates,
        query: "",
      });
    } catch {
      setStatusMessage(t("captureWizard.agent.searchFailed"));
    } finally {
      setAgentLoading(false);
    }
  }, [activeScene, capture?.exeName, capture?.windowTitle, t]);

  useEffect(() => {
    if (method === "agent" && !contextFailed && !contextLoading) {
      void loadAgentCandidates();
    }
  }, [contextFailed, contextLoading, loadAgentCandidates, method]);

  const refreshHookRuntime = useCallback(async () => {
    const contextKey = loadedSceneRef.current;
    try {
      const [status, hookList] = await Promise.all([
        invokeIpc<RuntimeStatus>("texthook.getStatus"),
        invokeIpc<{ hooks: HookEntry[]; selectedHookId: string | null }>("texthook.listHooks")
      ]);
      if (loadedSceneRef.current !== contextKey) return;
      const nextStatus: RuntimeStatus = status ?? { running: false };
      const nextHooks: HookEntry[] = Array.isArray(hookList?.hooks) ? hookList.hooks : [];
      setHookStatus((prev) => retainEqual(prev, nextStatus));
      setHooks((prev) => retainEqual(prev, nextHooks));
      setSelectedHookId(hookList?.selectedHookId ?? (status?.running ? status.selectedHookId : null));
      if (status?.running && (status.engine === "luna" || status.engine === "textractor")) {
        setHookEngine(status.engine);
      }
    } catch {
      setStatusMessage(t("captureWizard.hook.refreshFailed"));
    }
  }, [t]);

  useEffect(() => {
    if (!hookVisible) return undefined;
    return startVisiblePolling(refreshHookRuntime, 1000);
  }, [refreshHookRuntime, hookVisible]);

  useEffect(() => {
    if (!hookVisible) return;
    let disposed = false;
    void invokeIpc<{ targetLanguage?: string } | null>("texthook.getSettings").then((settings) => {
      if (!disposed) setTargetLanguage(settings?.targetLanguage ?? "");
    }).catch(() => {});
    return () => { disposed = true; };
  }, [hookVisible, activeScene.id]);

  useEffect(() => {
    if (!hookVisible) {
      setPreparingHookEngine(false);
      return;
    }
    const offStart = onIpc("texthook.engineDownloadStarted", () => {
      setPreparingHookEngine(true);
    });
    const offDone = onIpc("texthook.engineDownloadComplete", () => {
      setPreparingHookEngine(false);
    });
    return () => {
      offStart();
      offDone();
      setPreparingHookEngine(false);
    };
  }, [hookVisible]);

  useEffect(() => {
    if (!hookVisible || !runtimeMatchesCapture || !hookStatus.running || hookStatus.engine !== "agent") return;
    return onIpc("texthook.text", (_event, payload) => {
      const value = (payload as { text?: unknown } | null)?.text;
      if (typeof value !== "string" || !value.trim()) return;
      setAgentSamples((current) => [value.trim(), ...current].slice(0, 3));
    });
  }, [hookStatus, runtimeMatchesCapture, hookVisible]);

  const confirmTarget = useCallback(async (checkExecutable = false) => {
    const revision = contextRevision.current;
    const [current, target] = await Promise.all([
      invokeIpc<ObsScene | null>("obs.getActiveScene"),
      checkExecutable ? invokeIpc<ActiveCapture | null>("texthook.getActiveCapture") : null,
    ]);
    if (revision !== contextRevision.current) return false;
    if (current?.id !== activeScene.id || (checkExecutable &&
        ((!target?.exeName || target.exeName.toLowerCase() !== exeName?.toLowerCase()) ||
          (target.sceneId && target.sceneId !== activeScene.id)))) {
      setContextError("captureWizard.panel.gameChanged");
      return false;
    }
    return true;
  }, [activeScene.id, exeName]);

  const acceptAgentScript = useCallback((scriptPath: string) => {
    setChoices(current => ({
      ...current, selectedAgentScript: scriptPath, textSource: "agent", textSourceChanged: true,
      launchTextHook: !hasTextHook || current.launchTextHook,
    }));
  }, [hasTextHook]);

  const startHookEngine = useCallback(async (engine: TextHookEngine = hookEngine, scriptPath?: string) => {
    if (hookBusy || !exeName) return;
    setHookBusy(true);
    setAgentSamples([]);
    setStatusMessage(null);
    try {
      if (!await confirmTarget(true)) return;
      const result = await invokeIpc<{ success: boolean; error?: string }>("texthook.start", {
        engine,
        exeName,
        sceneId: activeScene.id,
        flushDelayMs: savedHookProfile?.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS,
        adaptiveFlushDelay: savedHookProfile?.adaptiveFlushDelay ?? true,
        copyToClipboard: savedHookProfile?.copyToClipboard ?? false,
        agentScriptPath: engine === "agent" ? scriptPath : undefined,
        agentDetached: engine === "agent" ? savedHookProfile?.agentDetached ?? true : undefined
      });
      if (!result?.success) {
        setStatusMessage(result?.error ?? t("captureWizard.hook.startFailed"));
        return;
      }
      if (engine === "agent" && scriptPath) acceptAgentScript(scriptPath);
      await refreshHookRuntime();
    } catch {
      setStatusMessage(t("captureWizard.hook.startFailed"));
    } finally {
      setHookBusy(false);
    }
  }, [acceptAgentScript, activeScene.id, confirmTarget, exeName, hookBusy, hookEngine, refreshHookRuntime, savedHookProfile, t]);

  const stopHookEngine = useCallback(async () => {
    setHookBusy(true);
    setStatusMessage(null);
    try {
      const result = await invokeIpc<{ success?: boolean }>("texthook.stop");
      if (!result?.success) throw new Error("Stop failed");
      setHookStatus({ running: false });
      setHooks([]);
      setSelectedHookId(null);
    } catch {
      setStatusMessage(t("captureWizard.guided.stoppingFailed"));
    } finally {
      setHookBusy(false);
    }
  }, [t]);

  const selectHook = useCallback(
    async (hookId: string, selection?: HookFinderSelection) => {
      if (!runtimeMatchesCapture || hookBusy) return;
      const context = loadedSceneRef.current;
      setHookBusy(true);
      setStatusMessage(null);
      try {
        if (!await confirmTarget(true)) return;
        const result = await selectTextHook(hookId, selection);
        if (loadedSceneRef.current !== context) return;
        if (!result?.success) throw new Error("Select failed");
        setSelectedHookId(hookId);
        setHookStatus((current) => current.running
          ? { ...current, selectedHookId: hookId, processorOverrides: result.processorOverrides }
          : current);
        const hook = hooks.find((entry) => entry.id === hookId);
        if (hook && hookStatus.running && hookStatus.engine !== "agent") {
          setChoices(current => ({
            ...current, textSource: hookStatus.engine, textSourceChanged: true,
            acceptedHook: { id: hook.id, function: hook.function, processorOverrides: result.processorOverrides },
            launchTextHook: !hasTextHook || current.launchTextHook,
          }));
        }
      } catch {
        setStatusMessage(t("texthook.finder.selectFailed"));
      } finally {
        setHookBusy(false);
      }
    },
    [confirmTarget, hasTextHook, hookBusy, hooks, hookStatus, runtimeMatchesCapture, t]
  );

  const selectAgentScript = useCallback((scriptPath: string) => {
    acceptAgentScript(scriptPath);
    setAgentSearchDialog(null);
    setAgentCandidates((current) => {
      const normalizedScriptPath = normalizeAgentScriptPathForCompare(scriptPath);
      if (
        current.some(
          (candidate) => normalizeAgentScriptPathForCompare(candidate.path) === normalizedScriptPath
        )
      ) {
        return current;
      }
      return [{ path: scriptPath, score: 0 }, ...current];
    });
  }, [acceptAgentScript]);

  const acceptHook = useCallback(() => {
    if (!selectedHook || !runtimeMatchesCapture || !hookStatus.running || hookStatus.engine === "agent") return;
    setChoices(current => ({
      ...current, textSource: hookStatus.engine, textSourceChanged: true,
      acceptedHook: { id: selectedHook.id, function: selectedHook.function, processorOverrides: hookStatus.processorOverrides },
      launchTextHook: !hasTextHook || current.launchTextHook,
    }));
  }, [hasTextHook, hookStatus, runtimeMatchesCapture, selectedHook]);

  const selectorPreview = useOCRPreview({
    active: selecting,
    sceneId: activeScene.id,
    sceneName: activeScene.name,
    includeBoxes: false,
    // Always request one frame, even when ongoing refresh is off.
    refreshMode: !selectorInitial || selectorAutoRefresh ? "live" : "manual"
  });
  useEffect(() => {
    if (!selecting) return;
    if (!selectorInitial && selectorPreview.frame) setSelectorInitial(selectorPreview.frame);
    else if ((!selectorInitial && selectorPreview.unavailable) ||
      (selectorInitial && selectorPreview.frame && selectorInitial.sourceName !== selectorPreview.frame.sourceName)) {
      setSelectorInitial(null);
      setSelecting(false);
      setSelectorError(true);
    }
  }, [selecting, selectorInitial, selectorPreview.frame, selectorPreview.unavailable]);

  const removeExclusion = async () => {
    if (!ocr.excluded || !ocr.sample || exclusion === "removing") return;
    setExclusion("removing");
    try {
      if (!await confirmTarget()) {
        setExclusion(null);
        return;
      }
      const result = await invokeIpc<{ success: boolean }>("textprocess.exclusions.remove", {
        game: activeScene.name, text: ocr.sample,
      });
      setExclusion(result?.success ? "removed" : "failed");
    } catch {
      setExclusion("failed");
    }
  };

  const closeSelector = (saved: boolean) => {
    setSelectorInitial(null);
    setSelecting(false);
    if (saved) runOcr("scan");
  };

  const openAreaSelector = async () => {
    setSelectorError(false);
    setStatusMessage(null);
    try {
      if (await confirmTarget()) setSelecting(true);
    } catch {
      setSelectorError(true);
    }
  };

  const discardStartup = () => {
    setChoices(startupChoices(savedSceneProfile, savedHookProfile));
    setStatusMessage(null);
    panel.current?.focus({ preventScroll: true });
  };

  const saveProfileChoices = useCallback(async () => {
    const revision = contextRevision.current;
    let savedAutomation = false;
    setSaving(true);
    setStatusMessage(null);
    try {
      const sceneForSave = activeScene;
      const writeHook = textSourceChanged && hasTextHook;
      const toggleHook = !textSourceChanged && hookChanged && hasTextHook;
      const disableHook = textSourceChanged && textSource === "ocr" && !!(savedHookProfile || acceptedHook?.id);
      if (contextFailed || !sceneForSave || ((writeHook || toggleHook || disableHook) && !exeName) ||
          (writeHook && textSource === "agent" && !selectedAgentScript.trim())) {
        throw new Error("Missing capture target or script");
      }
      if (!await confirmTarget(writeHook || toggleHook || disableHook)) return;

      // The native service merges only supplied fields. An OCR or overlay edit
      // must not rewrite a launch delay, an external script, or a shared hook.
      const replaceExternal = textSourceChanged && savedSceneProfile?.textHookMode !== "none";
      if (ocrChanged || overlayChanged || replaceExternal) {
        const result = await invokeIpc<{ success?: boolean; profile?: SceneLaunchProfile }>("settings.saveSceneLaunchProfile", {
          scene: sceneForSave,
          ...(ocrChanged ? { ocrMode } : {}),
          ...(overlayChanged ? { launchOverlay } : {}),
          ...(replaceExternal ? { textHookMode: "none", agentScriptPath: "" } : {}),
        });
        if (!result?.success) throw new Error("Failed to save scene automation");
        savedAutomation = true;
        if (contextRevision.current !== revision) return;
        if (result.profile) setSavedSceneProfile(result.profile);
      }

      if (writeHook) {
        if (!exeName) {
          throw new Error("No game executable is available for the text-hook profile");
        }
        const profileResult = await invokeIpc<{ success?: boolean }>("texthook.saveProfile", {
          exeName,
          sceneId: sceneForSave.id,
          engine: textSource,
          autoHook: launchTextHook,
          flushDelayMs: savedHookProfile?.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS,
          adaptiveFlushDelay: savedHookProfile?.adaptiveFlushDelay ?? true,
          copyToClipboard: savedHookProfile?.copyToClipboard ?? false,
          hookId: textSource === "agent" ? null : acceptedHook?.id ?? null,
          hookFunction: textSource === "agent" ? null : acceptedHook?.function ?? null,
          processorOverrides: textSource === "agent" ? null : acceptedHook?.processorOverrides ?? null,
          manualHookCode: savedHookProfile?.engine === textSource ? savedHookProfile.manualHookCode ?? null : null,
          agentScriptPath: textSource === "agent" ? selectedAgentScript.trim() : null,
          ...(savedHookProfile?.agentDetached !== undefined ? { agentDetached: savedHookProfile.agentDetached } : {})
        });
        if (!profileResult?.success) {
          throw new Error("Failed to save integrated text-hook profile");
        }
      } else if (disableHook || toggleHook) {
        // A per-executable fallback needs to be copied once for this game.
        // An existing game profile needs only the changed auto-attach flag.
        const inherited = savedHookProfile?.sceneId !== sceneForSave.id;
        const result = await invokeIpc<{ success?: boolean }>("texthook.saveProfile", {
          ...(inherited ? savedHookProfile ?? { engine: hookEngine } : {}),
          exeName, sceneId: sceneForSave.id, autoHook: !disableHook && launchTextHook,
        });
        if (!result?.success) throw new Error("Failed to update automatic hook startup");
      }
      if (contextRevision.current !== revision) return;
      onDraftChange?.(activeScene.id, null);
      onClose();
    } catch {
      setStatusMessage(t(savedAutomation ? "captureWizard.profile.hookSaveFailed" : "captureWizard.profile.saveFailed"));
    } finally {
      setSaving(false);
    }
  }, [
    activeScene,
    acceptedHook,
    ocrChanged,
    overlayChanged,
    hookChanged,
    exeName,
    onDraftChange,
    onClose,
    contextFailed,
    hasTextHook,
    hookEngine,
    launchOverlay,
    launchTextHook,
    ocrMode,
    confirmTarget,
    selectedAgentScript,
    savedHookProfile,
    savedSceneProfile,
    textSourceChanged,
    textSource,
    t
  ]);

  const busy = saving || hookBusy || exclusion === "removing";
  const canTest = !busy && !ocr.busy && !contextLoading && contextError !== "captureWizard.panel.gameChanged" && !selecting;
  const canSave = canTest && !contextFailed;
  const showStartup = method === "ocr" || hasTextHook || preserveLegacyHook || startupDirty;
  const scanMessage = selectorError ? "captureWizard.panel.noFrame"
    : selecting ? "captureWizard.ocr.selecting"
    : ocr.phase === "error" ? "captureWizard.panel.ocrFailed"
    : ocr.phase === "changed" ? "captureWizard.panel.gameChanged"
    : ocr.phase === "scanning" ? "captureWizard.ocr.scanning"
    : ocr.phase === "starting" ? "captureWizard.panel.starting"
    : ocr.phase === "stopping" ? "captureWizard.panel.stopping"
    : ocr.phase === "noText" ? "captureWizard.ocr.noText" : null;
  const scanFailed = selectorError || ocr.phase === "error" || ocr.phase === "changed";
  const live = ocr.mode !== "off";
  const runOcr = (action: Parameters<typeof ocr.run>[0]) => {
    setSelectorError(false);
    setExclusion(null);
    void ocr.run(action);
  };

  return (
    <aside id="reader-capture" className="reader-side-panel reader-capture" ref={panel}
      aria-label={t("home.workspace.capture")} tabIndex={-1}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
            busy || selecting || agentSearchDialog) return;
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }}>
      {selecting && selectorInitial && <InlineAreaSelector initial={selectorInitial} preview={selectorPreview.frame ?? selectorInitial}
        refresh={selectorPreview.refresh} onClose={closeSelector}
        autoRefresh={selectorAutoRefresh} onAutoRefreshChange={setSelectorAutoRefresh} />}
      <header className="reader-companion-header">
        {status ? <div className="capture-input-status" data-warning={warning || undefined} role="status">
          {status}
        </div> : <h2>{t("home.workspace.capture")}</h2>}
        <button type="button" className="home-icon-btn" aria-label={t("reader.close")} disabled={busy}
          onClick={onClose}>
          <WorkspaceIcon name="close" />
        </button>
      </header>
      {supportsHooks && (
        <div className="capture-methods" role="group" aria-label={t("captureWizard.profile.source")}>
          {(["ocr", "hook", "agent"] as const).map(id => (
            <button type="button" key={id} data-capture-method={id} aria-pressed={method === id}
              disabled={busy || contextLoading || selecting} onClick={() => { setStatusMessage(null); setMethod(id); }}>
              {t(id === "ocr" ? "captureWizard.guided.captureNext" : id === "hook" ? "captureWizard.steps.hook" : "captureWizard.steps.agent")}
            </button>
          ))}
        </div>
      )}
      {contextFailed || statusMessage ? (
        <div className="capture-panel-message" role="alert">
          {contextError ? t(contextError) : statusMessage}
          {contextFailed && <button type="button" disabled={contextLoading}
            onClick={() => void refreshContext()}>{t("captureWizard.preview.refresh")}</button>}
        </div>
      ) : null}
      <div ref={body} className="capture-panel-body">
        {method === "ocr" ? (
          <>
            {nativeCapture && activeScene && <PreviewCropBanner game={activeScene.id} />}
            <ReaderCapturePreview key={`${nativeCapture}-${activeScene.id}`} scene={activeScene}
              onChangeWindow={onChangeWindow} nativeCapture={nativeCapture}
              contextLoading={contextLoading} refreshContext={refreshContext} />
            <div className="capture-now">
              <p>{t("captureWizard.panel.drawHint")}</p>
              <div className="capture-control-row">
                <button type="button" disabled={!canTest} onClick={openAreaSelector}>
                  <WorkspaceIcon name="ocr" />{t("captureWizard.ocr.openAreaSelector")}
                </button>
                <button type="button" disabled={!canTest || ocr.paused} onClick={() => runOcr("scan")}>
                  {t("captureWizard.panel.scan")}
                </button>
              </div>
              <div className="capture-readout" role="status">
                {scanMessage ? <p className={scanFailed ? "capture-scan-error" : ""}>{t(scanMessage)}</p>
                  : ocr.sample && <div className="capture-wizard-ocr-sample">{ocr.sample}</div>}
                {!scanMessage && ocr.excluded && (exclusion === "removed" ? (
                  <p>{t("sentenceExclusions.removed", { game: activeScene.name })}</p>
                ) : (
                  <>
                    <p className="capture-scan-error">{t(exclusion === "failed" ? "sentenceExclusions.failed" : "ocr.activity.states.excluded")}</p>
                    <div className="capture-control-row">
                      <button type="button" disabled={!canTest} onClick={() => void removeExclusion()}>
                        {t("sentenceExclusions.unexclude")}
                      </button>
                      {onNavigateTab && <button type="button" onClick={() => onNavigateTab("textprocessing", "excluded")}>
                        {t("sentenceExclusions.title")}
                      </button>}
                    </div>
                  </>
                ))}
                {scanFailed && onNavigateTab && (
                  <button type="button" onClick={() => onNavigateTab("ocr")}>{t("captureWizard.ocr.openOcrTab")}</button>
                )}
              </div>
              <div className="capture-control-row capture-live">
                {live && <span>{t(ocr.paused ? "ocr.runtime.paused" :
                  ocr.mode === "manual" ? "ocr.desk.manualMode" : "ocr.desk.autoMode")}</span>}
                {ocr.paused || ocr.mode !== "auto" ? (
                  <button type="button" className="ws-primary" disabled={!canTest}
                    onClick={() => runOcr(ocr.paused ? "resume" : "auto")}>
                    <WorkspaceIcon name="play" />{t(ocr.paused ? "ocr.footer.resumeOcr" : "ocr.footer.startAutoOcr")}
                  </button>
                ) : (
                  <button type="button" disabled={!canTest} onClick={() => runOcr("pause")}>
                    {t("ocr.footer.pauseOcr")}
                  </button>
                )}
                {live && <button type="button" disabled={!canTest} onClick={() => runOcr("stop")}>
                  <WorkspaceIcon name="stop" />{t("ocr.footer.stopOcr")}
                </button>}
              </div>
            </div>
          </>
        ) : method === "hook" ? (
          <section className="capture-hook">
            <strong>{t("captureWizard.guided.vnTitle")}</strong>
            <p className="capture-wizard-instruction">{t("captureWizard.guided.hookGuide")}</p>
            <div className="capture-wizard-hook-toolbar">
              <label htmlFor="capture-wizard-hook-engine">{t("captureWizard.hook.engine")}</label>
              <select
                id="capture-wizard-hook-engine"
                value={hookEngine}
                disabled={hookStatus.running || hookBusy || contextLoading}
                onChange={(event) => setHookEngine(event.target.value as Exclude<TextHookEngine, "agent">)}
              >
                <option value="luna">{t("captureWizard.hook.luna")}</option>
                <option value="textractor">{t("captureWizard.hook.textractor")}</option>
              </select>
              {hookStatus.running ? (
                <button type="button" className="secondary" disabled={hookBusy} onClick={() => void stopHookEngine()}>
                  {t("captureWizard.guided.stopHook")}
                </button>
              ) : (
                <button type="button" className="ws-primary" disabled={!canSave || !exeName} onClick={() => void startHookEngine()}>
                  {t(hookBusy ? "captureWizard.guided.engineBusy" : "captureWizard.hook.start")}
                </button>
              )}
            </div>
            {preparingHookEngine ? <p className="capture-wizard-instruction" role="status">{t("texthook.actions.preparing")}</p> : null}
            {!exeName ? <p className="capture-wizard-instruction">{t("captureWizard.guided.noScene")}</p> : null}
            {hookStatus.running && !runtimeMatchesCapture ? (
              <p className="capture-wizard-instruction">{t("captureWizard.guided.otherGameRunning", { exe: hookStatus.exeName })}</p>
            ) : hookStatus.running && hookStatus.engine === "agent" ? (
              <p className="capture-wizard-instruction">{t("captureWizard.guided.agentRunning")}</p>
            ) : hookStatus.running && visibleHooks.length === 0 ? (
              <p className="capture-wizard-instruction">
                {t(likelyNoiseCount > 0 ? "texthook.hooks.onlyNoise" : "captureWizard.hook.waiting")}
              </p>
            ) : null}
            <HookFinderStatus finder={finder} hooks={visibleHooks} selectedHookId={selectedHookId} />
            {visibleHooks.length > 0 ? (
              <div className="capture-wizard-hook-list">
                {visibleHooks.map(({ hook, quality, match }) => {
                  const selected = hook.id === selectedHookId;
                  return (
                    <button
                      key={hook.id}
                      type="button"
                      className={`capture-wizard-hook ${selected ? "capture-wizard-hook--selected" : ""}`}
                      aria-pressed={selected}
                      disabled={!canSave}
                      onClick={() => void selectHook(hook.id, discovery && match ? {
                        sessionId: discovery.sessionId,
                        sceneId: discovery.sceneId,
                        processorOverrides: match.processorOverrides,
                      } : undefined)}
                    >
                      <span className="capture-wizard-choice-body">
                        <strong title={match?.sample}>{match?.output || hook.preview || hook.samples[0] || t("captureWizard.hook.noPreview")}</strong>
                        <small>{hook.function}</small>
                        <HookQualityLabel quality={quality} />
                        <HookMatchDetails match={match} />
                      </span>
                      <span className="capture-wizard-choice-check" aria-hidden="true">{selected ? "✓" : ""}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            {runtimeMatchesCapture && rankHooks && (likelyNoiseCount > 0 || showLikelyNoise) ? (
              <HookNoiseToggle
                id="capture-wizard-show-noise"
                count={likelyNoiseCount}
                targetLanguage={targetLanguage}
                checked={showLikelyNoise}
                onChange={setShowLikelyNoise}
              />
            ) : null}
            {hookStatus.running && runtimeMatchesCapture && hookStatus.engine !== "agent" ? (
              <div className="capture-wizard-action-row">
                <button type="button" disabled={!selectedHook || !canSave} onClick={acceptHook}>
                  {t("captureWizard.hook.useHook")}
                </button>
              </div>
            ) : null}
          </section>
        ) : (
          <section className="capture-agent">
            <p className="capture-wizard-instruction">{t("captureWizard.guided.agentDescription")}</p>
            {runtimeMatchesCapture && hookStatus.running && hookStatus.engine === "agent" && agentSamples.length > 0 ? (
              <div className="capture-wizard-ocr-samples" role="log" aria-label={t("texthook.output.title")}>
                {agentSamples.map((sample, index) => <div className="capture-wizard-ocr-sample" key={index}>{sample}</div>)}
              </div>
            ) : null}
            {agentLoading ? <p role="status">{t("captureWizard.agent.loading")}</p> : null}
            {displayedAgentScript ? (
              <>
                {recommendedAgent?.path === displayedAgentScript ? (
                  <div className="capture-wizard-recommendation">
                    <strong>{t("captureWizard.guided.agentRecommended")}</strong>
                    <p>{t("captureWizard.guided.agentMatchHint")}</p>
                  </div>
                ) : null}
                <div className="capture-wizard-script capture-wizard-script--selected">
                  <span className="capture-wizard-choice-body" data-tip={displayedAgentScript}>
                    <AgentScriptDisplay scriptPath={displayedAgentScript} showPath={false} />
                  </span>
                </div>
                <div className="capture-wizard-action-row">
                  <button type="button" className="secondary" disabled={hookStatus.running || !exeName || !canSave}
                    onClick={() => void startHookEngine("agent", displayedAgentScript)}>
                    {t("captureWizard.guided.agentStart")}
                  </button>
                  <button type="button" disabled={!exeName || !canSave} onClick={() => acceptAgentScript(displayedAgentScript)}>
                    {t("captureWizard.guided.useAgent")}
                  </button>
                </div>
              </>
            ) : !agentLoading ? <p className="capture-wizard-instruction">{t("captureWizard.guided.agentNoMatch")}</p> : null}
            <div className="capture-wizard-action-row">
              <button type="button" className="secondary" disabled={contextLoading || contextFailed}
                aria-busy={agentLoading} aria-disabled={agentLoading || undefined}
                onClick={agentLoading ? undefined : () => void loadAgentCandidates(true)}>
                {t("captureWizard.agent.manualSearch")}
              </button>
            </div>
            {hookStatus.running && <div className="capture-wizard-action-row">
              <p>{t(!runtimeMatchesCapture ? "captureWizard.guided.otherGameRunning"
                : hookStatus.engine === "agent" ? "captureWizard.guided.agentRunning" : "captureWizard.panel.hookRunning",
                { exe: hookStatus.exeName })}</p>
              <button type="button" disabled={hookBusy} onClick={() => void stopHookEngine()}>
                {t("captureWizard.guided.stopHook")}
              </button>
            </div>}
          </section>
        )}
        {showStartup && <section className="capture-next" aria-labelledby="capture-next-title">
          <h3 id="capture-next-title">{t("captureWizard.ocr.automationTitle")}</h3>
          {supportsHooks && (hasTextHook || preserveLegacyHook) && (
            <div className="capture-startup-hook">
              <strong>{t("captureWizard.guided.selectedSource", { source: sourceLabel })}</strong>
              {textSource === "agent" && selectedAgentScript &&
                <AgentScriptDisplay scriptPath={selectedAgentScript} showPath={false} />}
              {hasTextHook && <label><input type="checkbox" checked={launchTextHook} disabled={!canSave}
                onChange={event => setChoices({ ...choices, launchTextHook: event.target.checked })} />{t("captureWizard.profile.launchTextHook")}</label>}
              {method === "ocr" && (launchTextHook || preserveLegacyHook || textSourceChanged) && (
                <button type="button" disabled={!canSave} onClick={() => {
                  setChoices({ ...choices, textSource: "ocr", textSourceChanged: true, launchTextHook: false,
                    ocrMode: ocrMode === "none" ? "auto" : ocrMode });
                }}>{t("captureWizard.hook.useOcrInstead")}</button>
              )}
            </div>
          )}
          {(method === "ocr" || ocrMode !== "none") && (
            <select id="capture-wizard-ocr-mode" aria-label={t("captureWizard.profile.ocrMode")}
              disabled={!canSave} value={ocrMode}
              onChange={event => {
                const nextMode = event.target.value as SceneOcrMode;
                setChoices({ ...choices, ocrMode: nextMode,
                  textSource: !hasTextHook && nextMode !== "none" ? "ocr" : textSource });
              }}>
              <option value="none">{t("captureWizard.profile.ocrNone")}</option>
              <option value="manual">{t("captureWizard.profile.ocrManual")}</option>
              <option value="auto">{t("captureWizard.profile.ocrAuto")}</option>
            </select>
          )}
          {ocrMode === "auto" && ((hasTextHook && launchTextHook) || preserveLegacyHook) &&
            <p className="capture-wizard-instruction">{t("captureWizard.profile.bothSources")}</p>}
          <label><input type="checkbox" checked={launchOverlay} disabled={!canSave}
            onChange={event => setChoices({ ...choices, launchOverlay: event.target.checked })} />{t("captureWizard.profile.launchOverlay")}</label>
        </section>}
      </div>
      {startupDirty && <footer className="capture-panel-footer">
        <span role="status">{t("captureWizard.panel.unsaved")}</span>
        <button type="button" disabled={busy} onClick={discardStartup}>{t("captureWizard.panel.discard")}</button>
        <button type="button" className="ws-primary" disabled={!canSave} onClick={() => void saveProfileChoices()}>
          {t(saving ? "captureWizard.profile.saving" : "captureWizard.panel.save")}
        </button>
      </footer>}
      {agentSearchDialog ? (
        <AgentScriptSearchDialog
          candidates={agentSearchDialog.candidates}
          query={agentSearchDialog.query}
          title={t("captureWizard.agent.pickerTitle")}
          closeLabel={t("captureWizard.agent.pickerClose")}
          searchPlaceholder={t("captureWizard.agent.searchPlaceholder")}
          noResultsLabel={t("captureWizard.agent.pickerNoResults")}
          selectedPath={selectedAgentScript}
          onClose={() => setAgentSearchDialog(null)}
          onQueryChange={(query) =>
            setAgentSearchDialog((current) =>
              current ? { ...current, query } : current
            )
          }
          onSelect={selectAgentScript}
        />
      ) : null}
    </aside>
  );
}
