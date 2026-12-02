import { OverlayStartupOptions, useOverlayStartupOptions } from "./OverlayStartupOptions";
import { useCallback, useEffect, useRef, useState } from "react";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { retainEqual, startVisiblePolling } from '../../lib/visiblePolling';
import { DOCS_URLS } from "../../../../shared/docs";
import type {
  GameSettings,
  ObsScene,
  SceneLaunchProfile,
  SceneOcrMode,
  SceneTextHookMode
} from "../../types/models";
import { useTranslation } from "../../i18n";
import { AgentScriptSearchDialog } from "../AgentScriptSearchDialog";
import { SceneSwitcherSettings } from "../SceneSwitcherSettings";
import { WorkspaceIcon, WorkspaceNavigation } from "../Workspace";
import "./GameAutomationTab.css";
import {
  buildAgentScriptCandidateList,
  type AgentScriptCandidate,
} from "../../../../shared/agent_scripts";

interface GameAutomationTabProps {
  active: boolean;
}

type SharedGameSettings = Omit<GameSettings, "sceneProfiles">;

interface ResolveAgentScriptResponse {
  status?: string;
  path?: string;
  reason?: string;
  isExactYuzuIdMatch?: boolean;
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

type DownloadableTool = "agent" | "textractor";
type ToolName = DownloadableTool | "luna";
type DownloadStage =
  | "preparing"
  | "fetch_release"
  | "download_archive"
  | "extract_archive"
  | "download_data"
  | "install_plugins"
  | "finalize";

interface DownloadToolPaths {
  agentPath?: string;
  agentScriptsPath?: string;
  textractorPath64?: string;
  textractorPath32?: string;
  lunaTranslatorPath?: string;
}

interface DownloadToolResponse {
  status?: string;
  message?: string;
  tool?: ToolName;
  destinationPath?: string;
  releaseTag?: string;
  assetName?: string;
  releasePageUrl?: string;
  paths?: DownloadToolPaths;
}

interface DownloadProgressPayload {
  tool?: string;
  stage?: string;
  message?: string;
  progress?: number | null;
}

interface DownloadUiState {
  message: string;
  progress: number | null;
  stage: DownloadStage | "";
}

const DEFAULT_SHARED_SETTINGS: SharedGameSettings = {
  agentPath: "",
  agentScriptsPath: "",
  textractorPath64: "",
  textractorPath32: "",
  lunaTranslatorPath: "",
  launchAgentMinimized: false,
  launchTextractorMinimized: false,
  launchLunaTranslatorMinimized: false,
  forceManualOcrAllProfiles: false,
  ignoreActiveSceneForOcr: false
};

const TOOL_DOWNLOAD_PROGRESS_CHANNEL = "settings-tool-download-progress";

const TOOLTIPS = {
  overviewTooltip: "launcher.overviewTooltip",
  sharedAutomationSettings: "launcher.tooltips.sharedAutomationSettings",
  toolPathsLegacy: "launcher.tooltips.toolPathsLegacy",
  sceneAutomation: "launcher.tooltips.sceneAutomation",
  agentPath: "launcher.tooltips.agentPath",
  agentScriptsPath: "launcher.tooltips.agentScriptsPath",
  textractor64: "launcher.tooltips.textractor64",
  textractor32: "launcher.tooltips.textractor32",
  lunaPath: "launcher.tooltips.lunaPath",
  launchAgentMinimized: "launcher.tooltips.launchAgentMinimized",
  forceManualOcrAllProfiles: "launcher.tooltips.forceManualOcrAllProfiles",
  ignoreActiveSceneForOcr: "launcher.tooltips.ignoreActiveSceneForOcr",
  launchTextractorMinimized: "launcher.tooltips.launchTextractorMinimized",
  launchLunaTranslatorMinimized: "launcher.tooltips.launchLunaTranslatorMinimized",
  activeScene: "launcher.tooltips.activeScene",
  textHookMode: "launcher.tooltips.textHookMode",
  textHookNone: "launcher.tooltips.textHookNone",
  textHookAgent: "launcher.tooltips.textHookAgent",
  textHookTextractor: "launcher.tooltips.textHookTextractor",
  textHookLuna: "launcher.tooltips.textHookLuna",
  launchDelay: "launcher.tooltips.launchDelay",
  agentScript: "launcher.tooltips.agentScript",
  launchOverlay: "launcher.tooltips.launchOverlay",
  searchScript: "launcher.tooltips.searchScript",
  ocrMode: "launcher.tooltips.ocrMode",
  ocrNone: "launcher.tooltips.ocrNone",
  ocrAuto: "launcher.tooltips.ocrAuto",
  ocrManual: "launcher.tooltips.ocrManual",
  status: "launcher.tooltips.status",
  candidatePicker: "launcher.tooltips.candidatePicker",
  noScene: "launcher.tooltips.noScene"
} as const;

function isTextHookMode(value: unknown): value is SceneTextHookMode {
  return value === "none" || value === "agent" || value === "textractor" || value === "luna";
}

function isOcrMode(value: unknown): value is SceneOcrMode {
  return value === "none" || value === "auto" || value === "manual";
}

function normalizeLaunchDelaySeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }

  const clamped = Math.max(0, Math.min(300, value));
  return Math.round(clamped * 10) / 10;
}

function toObsScene(value: unknown): ObsScene | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const scene = value as Partial<ObsScene>;
  if (typeof scene.id !== "string" || typeof scene.name !== "string") {
    return null;
  }

  return { id: scene.id, name: scene.name, windowMatch: scene.windowMatch };
}

function toObsScenes(value: unknown): ObsScene[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => toObsScene(entry))
    .filter((scene): scene is ObsScene => scene !== null);
}

function defaultSceneProfile(scene: ObsScene): SceneLaunchProfile {
  return {
    sceneId: scene.id,
    sceneName: scene.name,
    textHookMode: "none",
    ocrMode: "none",
    launchOverlay: false,
    agentScriptPath: "",
    launchDelaySeconds: 0
  };
}

function normalizeSceneProfile(
  value: Partial<SceneLaunchProfile> | null | undefined,
  scene: ObsScene
): SceneLaunchProfile {
  return {
    sceneId: scene.id,
    sceneName: scene.name,
    textHookMode: isTextHookMode(value?.textHookMode) ? value.textHookMode : "none",
    ocrMode: isOcrMode(value?.ocrMode) ? value.ocrMode : "none",
    launchOverlay: Boolean(value?.launchOverlay),
    agentScriptPath:
      typeof value?.agentScriptPath === "string" ? value.agentScriptPath : "",
    launchDelaySeconds: normalizeLaunchDelaySeconds(value?.launchDelaySeconds)
  };
}

function normalizeSharedSettings(
  value: Partial<GameSettings> | null | undefined
): SharedGameSettings {
  return {
    agentPath: typeof value?.agentPath === "string" ? value.agentPath : "",
    agentScriptsPath:
      typeof value?.agentScriptsPath === "string" ? value.agentScriptsPath : "",
    textractorPath64:
      typeof value?.textractorPath64 === "string" ? value.textractorPath64 : "",
    textractorPath32:
      typeof value?.textractorPath32 === "string" ? value.textractorPath32 : "",
    lunaTranslatorPath:
      typeof value?.lunaTranslatorPath === "string" ? value.lunaTranslatorPath : "",
    launchAgentMinimized: Boolean(value?.launchAgentMinimized),
    launchTextractorMinimized: Boolean(value?.launchTextractorMinimized),
    launchLunaTranslatorMinimized: Boolean(value?.launchLunaTranslatorMinimized),
    forceManualOcrAllProfiles: Boolean(value?.forceManualOcrAllProfiles),
    ignoreActiveSceneForOcr: Boolean(value?.ignoreActiveSceneForOcr)
  };
}

function formatCandidateReasonKey(reason?: string): string {
  if (reason === "matched_explicit_id") {
    return "launcher.scriptPicker.explicitId";
  }
  if (reason === "matched_title_id") {
    return "launcher.scriptPicker.titleId";
  }
  if (reason === "matched_name") {
    return "launcher.scriptPicker.nameMatch";
  }
  if (reason === "matched_fuzzy_name") {
    return "launcher.scriptPicker.fuzzyMatch";
  }
  return "launcher.scriptPicker.possibleMatch";
}

function scoreToConfidence(score?: number): number | null {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return null;
  }
  return Math.max(0, Math.min(1, 1 - score));
}

function formatCandidateConfidencePercent(score?: number): string | null {
  const confidence = scoreToConfidence(score);
  if (confidence === null) {
    return null;
  }
  return String(Math.round(confidence * 100));
}

function isDownloadableTool(value: unknown): value is DownloadableTool {
  return value === "agent" || value === "textractor";
}

function normalizeProgress(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(1, value));
}

function toDownloadStage(value: unknown): DownloadStage | "" {
  if (
    value === "preparing" ||
    value === "fetch_release" ||
    value === "download_archive" ||
    value === "extract_archive" ||
    value === "download_data" ||
    value === "install_plugins" ||
    value === "finalize"
  ) {
    return value;
  }
  return "";
}

function formatDownloadSummary(
  toolLabel: string,
  message: string,
  progress: number | null
): string {
  const normalizedMessage = message.trim();
  const progressLabel =
    typeof progress === "number" ? `${Math.round(progress * 100)}%` : "";

  if (normalizedMessage && progressLabel) {
    return `${toolLabel}: ${normalizedMessage} (${progressLabel})`;
  }
  if (normalizedMessage) {
    return `${toolLabel}: ${normalizedMessage}`;
  }
  if (progressLabel) {
    return `${toolLabel}: ${progressLabel}`;
  }
  return `${toolLabel}: Downloading...`;
}

function WindowMatchPriority({ gameId, match, refresh }: {
  gameId: string;
  match: NonNullable<ObsScene["windowMatch"]>;
  refresh: () => Promise<void>;
}) {
  const t = useTranslation();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function changePriority(priority: string) {
    setSaving(true);
    setError("");
    try {
      await invokeIpc("obs.native.setMatchPriority", { game: gameId, priority, previousMatch: match });
    } catch (e) {
      setError(String(e));
    } finally {
      await refresh();
      setSaving(false);
    }
  }

  return <section className="ws-section automation-window-match">
    <h2><label htmlFor="native-window-match">{t("nativeReplay.matchPriority")}</label></h2>
    <select id="native-window-match" value={match.priority}
      disabled={saving || [match.title, match.app, match.window_class].filter(Boolean).length < 2}
      onChange={event => void changePriority(event.target.value)}>
      {match.title && <option value="title">{t("nativeReplay.matchTitle")}</option>}
      {match.app && <option value="executable">{t("nativeReplay.matchExecutable")}</option>}
      {match.window_class && <option value="class">{t("nativeReplay.matchClass")}</option>}
    </select>
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function GameAutomationTab({ active }: GameAutomationTabProps) {
  const t = useTranslation();
  const [workspaceView, setWorkspaceView] = useState<"scene" | "shared">("scene");
  const [sharedSettings, setSharedSettings] = useState<SharedGameSettings>(
    DEFAULT_SHARED_SETTINGS
  );
  const [obsScenes, setObsScenes] = useState<ObsScene[]>([]);
  const sceneListRevision = useRef(0);
  const [activeScene, setActiveScene] = useState<ObsScene | null>(null);
  const [configuredSceneId, setConfiguredSceneId] = useState("");
  const [sceneProfile, setSceneProfile] = useState<SceneLaunchProfile | null>(null);
  const overlayStartup = useOverlayStartupOptions(active);
  const overlayManaged = overlayStartup.options?.runOverlayOnStartup || overlayStartup.options?.runOverlayWithActiveGame;
  const [candidateDialog, setCandidateDialog] = useState<{
    sceneId: string;
    candidates: AgentScriptCandidate[];
    query: string;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [searchingAgentScripts, setSearchingAgentScripts] = useState(false);
  const [downloadingTool, setDownloadingTool] = useState<DownloadableTool | null>(null);
  const [downloadUiByTool, setDownloadUiByTool] = useState<
    Partial<Record<DownloadableTool, DownloadUiState>>
  >({});
  const getToolLabel = useCallback((tool: DownloadableTool): string => {
    if (tool === "agent") {
      return "Agent";
    }
    return "Textractor";
  }, []);

  const openToolReleasesPage = useCallback(async (tool: ToolName) => {
    try {
      const response = await invokeIpc<{ status?: string }>(
        "settings.openToolReleasesPage",
        { tool }
      );
      if (response?.status === "success") {
        const label = tool === "luna" ? "LunaTranslator" : tool === "agent" ? "Agent" : "Textractor";
        setStatusMessage(t("launcher.status.openedReleases", { label }));
        return;
      }
      setStatusMessage(t("launcher.status.failedOpenReleases"));
    } catch (error) {
      console.error("Failed to open releases page:", error);
      setStatusMessage(t("launcher.status.failedOpenReleases"));
    }
  }, [t]);

  const openDocumentation = useCallback(async () => {
    try {
      const response = await invokeIpc<{ success?: boolean; error?: string }>(
        "docs.openWindow",
        { url: DOCS_URLS.autolauncher }
      );
      if (response?.success) {
        return;
      }
      setStatusMessage(response?.error ?? t("launcher.status.failedOpenDocs"));
    } catch (error) {
      console.error("Failed to open documentation:", error);
      setStatusMessage(t("launcher.status.failedOpenDocs"));
    }
  }, [t]);

  const loadSharedSettings = useCallback(async () => {
    try {
      const fetched = await invokeIpc<Partial<GameSettings>>("settings.getGameSettings");
      setSharedSettings(normalizeSharedSettings(fetched));
    } catch (error) {
      console.error("Failed to load game settings:", error);
    }
  }, []);

  const refreshActiveScene = useCallback(async () => {
    try {
      const fetchedScene = await invokeIpc<ObsScene | null>("obs.getActiveScene");
      const nextScene = toObsScene(fetchedScene);
      setActiveScene((current) => {
        if (
          current &&
          nextScene &&
          current.id === nextScene.id &&
          current.name === nextScene.name
        ) {
          return current;
        }
        return nextScene;
      });
    } catch (error) {
      console.error("Failed to fetch active OBS scene:", error);
    }
  }, []);

  const loadObsScenes = useCallback(async () => {
    const revision = ++sceneListRevision.current;
    try {
      const fetchedScenes = await invokeIpc<unknown>("obs.getScenes", { includeWindowMatch: true });
      if (revision !== sceneListRevision.current) return;
      const nextScenes = toObsScenes(fetchedScenes);
      // Keep scene identity stable: polling must not cancel an in-flight profile
      // request or replace unsaved controls when OBS reports the same catalog.
      setObsScenes(current => retainEqual(current, nextScenes));
      setConfiguredSceneId((current) => {
        if (current && nextScenes.some((scene) => scene.id === current)) {
          return current;
        }
        return nextScenes[0]?.id ?? "";
      });
    } catch (error) {
      console.error("Failed to fetch OBS scenes:", error);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      return;
    }

    void loadSharedSettings();
    return startVisiblePolling(loadObsScenes, 5000);
  }, [active, loadObsScenes, loadSharedSettings]);

  useEffect(() => {
    if (!active) {
      return;
    }

    const removeStateListener = onIpc("state-changed", (_event, payload) => {
      const statePayload = payload as {
        key?: string;
        value?: unknown;
      };

      if (statePayload?.key !== "obs.activeScene") {
        return;
      }

      const nextScene = toObsScene(statePayload.value);
      if (!nextScene) {
        return;
      }

      setActiveScene((current) => {
        if (current && current.id === nextScene.id && current.name === nextScene.name) {
          return current;
        }
        return nextScene;
      });
    });

    const stop = startVisiblePolling(refreshActiveScene, 1000);

    return () => {
      removeStateListener();
      stop();
    };
  }, [active, refreshActiveScene]);

  useEffect(() => {
    if (!activeScene) {
      return;
    }
    setConfiguredSceneId(activeScene.id);
  }, [activeScene]);

  useEffect(() => {
    const removeDownloadProgressListener = onIpc(
      TOOL_DOWNLOAD_PROGRESS_CHANNEL,
      (_event, payload) => {
        const progressPayload = payload as DownloadProgressPayload;
        if (!isDownloadableTool(progressPayload?.tool)) {
          return;
        }

        const tool = progressPayload.tool;
        const nextMessage =
          typeof progressPayload.message === "string" ? progressPayload.message : "";
        const nextProgress = normalizeProgress(progressPayload.progress);
        const nextStage = toDownloadStage(progressPayload.stage);

        setDownloadUiByTool((current) => ({
          ...current,
          [tool]: {
            message: nextMessage,
            progress: nextProgress,
            stage: nextStage
          }
        }));

        if (downloadingTool === tool) {
          const toolLabel = getToolLabel(tool);
          setStatusMessage(formatDownloadSummary(toolLabel, nextMessage, nextProgress));
        }
      }
    );

    return () => {
      removeDownloadProgressListener();
    };
  }, [downloadingTool, getToolLabel]);

  const configuredScene =
    obsScenes.find((scene) => scene.id === configuredSceneId) ?? activeScene;

  useEffect(() => {
    setCandidateDialog(null);
  }, [configuredSceneId]);

  useEffect(() => {
    if (!configuredScene) {
      setSceneProfile(null);
      return;
    }

    let cancelled = false;
    const loadSceneProfile = async () => {
      try {
        const fetched = await invokeIpc<Partial<SceneLaunchProfile> | null>(
          "settings.getSceneLaunchProfile",
          configuredScene
        );
        if (!cancelled) setSceneProfile(normalizeSceneProfile(fetched, configuredScene));
      } catch (error) {
        console.error("Failed to load scene launch profile:", error);
        if (!cancelled) setSceneProfile(defaultSceneProfile(configuredScene));
      }
    };

    void loadSceneProfile();
    return () => { cancelled = true; };
  }, [configuredScene]);

  const saveSharedField = useCallback(
    async (
      field: "agentPath" | "agentScriptsPath" | "textractorPath64" | "textractorPath32" | "lunaTranslatorPath",
      rawValue: string
    ) => {
      const trimmedValue = rawValue.trim();
      setSharedSettings((current) => ({
        ...current,
        [field]: trimmedValue
      }));

      const payload = { [field]: trimmedValue } as Partial<SharedGameSettings>;
      await invokeIpc("settings.saveGameSettings", payload);
      setStatusMessage(t("launcher.status.savedShared"));
    },
    [t]
  );

  const saveSharedToggle = useCallback(
    async (
      field:
        | "launchAgentMinimized"
        | "launchTextractorMinimized"
        | "launchLunaTranslatorMinimized"
        | "forceManualOcrAllProfiles"
        | "ignoreActiveSceneForOcr",
      value: boolean
    ) => {
      setSharedSettings((current) => ({
        ...current,
        [field]: value
      }));

      await invokeIpc("settings.saveGameSettings", { [field]: value });
      setStatusMessage(t("launcher.status.savedShared"));
    },
    [t]
  );

  const pickPath = useCallback(
    async (channel: string, field: keyof SharedGameSettings) => {
      const result = await invokeIpc<{ status?: string; path?: string }>(channel);
      if (result?.status !== "success" || typeof result.path !== "string") {
        return;
      }

      setSharedSettings((current) => ({
        ...current,
        [field]: result.path ?? ""
      }));
      setStatusMessage(t("launcher.status.updatedPath"));
    },
    [t]
  );

  const patchSceneProfile = useCallback(
    async (
      patch: Partial<
        Pick<
          SceneLaunchProfile,
          "textHookMode" | "ocrMode" | "launchOverlay" | "agentScriptPath" | "launchDelaySeconds"
        >
      >
    ) => {
      if (!configuredScene) {
        return;
      }

      const current = sceneProfile ?? defaultSceneProfile(configuredScene);
      const next: SceneLaunchProfile = {
        ...current,
        ...patch,
        sceneId: configuredScene.id,
        sceneName: configuredScene.name,
        agentScriptPath:
          typeof patch.agentScriptPath === "string"
            ? patch.agentScriptPath.trim()
            : current.agentScriptPath,
        launchDelaySeconds:
          typeof patch.launchDelaySeconds === "number"
            ? normalizeLaunchDelaySeconds(patch.launchDelaySeconds)
            : current.launchDelaySeconds
      };

      setSceneProfile(next);
      await invokeIpc("settings.saveSceneLaunchProfile", {
        scene: configuredScene,
        textHookMode: next.textHookMode,
        ocrMode: next.ocrMode,
        launchOverlay: next.launchOverlay,
        agentScriptPath: next.agentScriptPath,
        launchDelaySeconds: next.launchDelaySeconds
      });
      setStatusMessage(t("launcher.status.savedScene", { scene: configuredScene.name }));
    },
    [configuredScene, sceneProfile, t]
  );

  const pickSceneAgentScript = useCallback(async () => {
    if (!configuredScene || !sceneProfile) {
      return;
    }

    const result = await invokeIpc<{ status?: string; path?: string }>(
      "settings.selectAgentScriptPath",
      {
        path: sceneProfile.agentScriptPath || sharedSettings.agentScriptsPath
      }
    );
    if (result?.status !== "success" || typeof result.path !== "string") {
      return;
    }

    await patchSceneProfile({ agentScriptPath: result.path });
    setStatusMessage(t("launcher.status.updatedScript", { scene: configuredScene.name }));
  }, [configuredScene, patchSceneProfile, sceneProfile, sharedSettings.agentScriptsPath, t]);

  const openSceneAgentScriptSearchDialog = useCallback(async () => {
    if (!configuredScene || !sceneProfile || searchingAgentScripts) {
      return;
    }

    setSearchingAgentScripts(true);
    try {
      const fallbackPath =
        sharedSettings.agentScriptsPath.trim() || sceneProfile.agentScriptPath.trim();
      const [resolvedResultSettled, listResultSettled] = await Promise.allSettled([
        invokeIpc<ResolveAgentScriptResponse>("settings.resolveAgentScriptForScene", {
          scene: configuredScene
        }),
        invokeIpc<ListAgentScriptsResponse>("settings.listAgentScripts", {
          path: fallbackPath
        })
      ]);

      let resolvedResult: ResolveAgentScriptResponse | null = null;
      if (resolvedResultSettled.status === "fulfilled") {
        resolvedResult = resolvedResultSettled.value;
      } else {
        console.warn("Failed to resolve ranked script suggestions:", resolvedResultSettled.reason);
      }

      if (listResultSettled.status !== "fulfilled") {
        console.error("Failed to list agent scripts:", listResultSettled.reason);
        setStatusMessage(t("launcher.status.failedListScripts", { scene: configuredScene.name }));
        return;
      }

      const listedScripts = Array.isArray(listResultSettled.value?.scripts)
        ? listResultSettled.value.scripts.filter(
            (scriptPath): scriptPath is string =>
              typeof scriptPath === "string" && scriptPath.trim().length > 0
          )
        : [];

      if (listedScripts.length === 0) {
        setStatusMessage(
          listResultSettled.value?.message ??
            t("launcher.status.noScriptsFound", { scene: configuredScene.name })
        );
        return;
      }

      const resolvedCandidates = Array.isArray(resolvedResult?.candidates)
        ? resolvedResult.candidates.filter(
            (candidate): candidate is AgentScriptCandidate =>
              Boolean(candidate && typeof candidate.path === "string" && candidate.path.trim())
          )
        : [];

      const configuredScriptPath = sceneProfile.agentScriptPath.trim();
      const mergedCandidates = buildAgentScriptCandidateList({
        searchContext: {
          sceneName: configuredScene.name,
          windowTitle: resolvedResult?.windowTitle,
          processName: resolvedResult?.processName,
        },
        scripts: listedScripts,
        resolvedCandidates,
        resolvedPath:
          configuredScriptPath || (
            resolvedResult?.status === "success" &&
            typeof resolvedResult.path === "string" &&
            resolvedResult.path.trim()
            ? resolvedResult.path
            : null
          ),
        resolvedReason: configuredScriptPath ? "matched_explicit_path" : resolvedResult?.reason,
        resolvedScore: configuredScriptPath ? 0 : undefined,
      });

      setCandidateDialog({
        sceneId: configuredScene.id,
        query: "",
        candidates: mergedCandidates
      });
    } finally {
      setSearchingAgentScripts(false);
    }
  }, [configuredScene, sceneProfile, searchingAgentScripts, sharedSettings.agentScriptsPath, t]);

  const pickCandidateScript = useCallback(
    async (candidatePath: string) => {
      if (!configuredScene || !candidatePath.trim()) {
        return;
      }
      await patchSceneProfile({ agentScriptPath: candidatePath });
      setCandidateDialog(null);
      setStatusMessage(t("launcher.status.selectedScript", { scene: configuredScene.name }));
    },
    [configuredScene, patchSceneProfile, t]
  );

  const handleDownloadTool = useCallback(
    async (tool: DownloadableTool) => {
      if (downloadingTool) {
        return;
      }

      const toolLabel = getToolLabel(tool);
      setDownloadingTool(tool);
      setDownloadUiByTool((current) => ({
        ...current,
        [tool]: {
          message: `Preparing ${toolLabel} download...`,
          progress: null,
          stage: "preparing"
        }
      }));
      setStatusMessage(t("launcher.status.downloadPreparing", { tool: toolLabel }));

      try {
        const result = await invokeIpc<DownloadToolResponse>(
          "settings.downloadAndInstallTool",
          { tool }
        );

        if (result?.status === "success") {
          const nextPaths = result.paths ?? {};
          setSharedSettings((current) => ({
            ...current,
            agentPath:
              typeof nextPaths.agentPath === "string"
                ? nextPaths.agentPath
                : current.agentPath,
            agentScriptsPath:
              typeof nextPaths.agentScriptsPath === "string"
                ? nextPaths.agentScriptsPath
                : current.agentScriptsPath,
            textractorPath64:
              typeof nextPaths.textractorPath64 === "string"
                ? nextPaths.textractorPath64
                : current.textractorPath64,
            textractorPath32:
              typeof nextPaths.textractorPath32 === "string"
                ? nextPaths.textractorPath32
                : current.textractorPath32,
            lunaTranslatorPath:
              typeof nextPaths.lunaTranslatorPath === "string"
                ? nextPaths.lunaTranslatorPath
                : current.lunaTranslatorPath
          }));

          const versionLabel =
            typeof result.releaseTag === "string" && result.releaseTag.trim().length > 0
              ? ` (${result.releaseTag})`
              : "";
          const installMessage =
            typeof result.message === "string" && result.message.trim()
              ? ` ${result.message.trim()}`
              : "";
          setDownloadUiByTool((current) => ({
            ...current,
            [tool]: {
              message: `Installed ${toolLabel}${versionLabel}.`,
              progress: 1,
              stage: "finalize"
            }
          }));
          setStatusMessage(`Installed ${toolLabel}${versionLabel}.${installMessage}`.trim());
          return;
        }

        if (result?.status === "asset_not_found") {
          setDownloadUiByTool((current) => ({
            ...current,
            [tool]: {
              message:
                result.message ??
                `No matching ${toolLabel} download was found in the latest release.`,
              progress: null,
              stage: "finalize"
            }
          }));
          setStatusMessage(
            result.message ??
              `No matching ${toolLabel} download was found in the latest release. Opened releases page.`
          );
          return;
        }

        if (result?.status === "canceled") {
          setDownloadUiByTool((current) => ({
            ...current,
            [tool]: {
              message: `Download canceled for ${toolLabel}.`,
              progress: null,
              stage: "finalize"
            }
          }));
          setStatusMessage(`Download canceled for ${toolLabel}.`);
          return;
        }

        setDownloadUiByTool((current) => ({
          ...current,
          [tool]: {
            message: result?.message ?? `Failed to install ${toolLabel}.`,
            progress: null,
            stage: "finalize"
          }
        }));
        setStatusMessage(result?.message ?? `Failed to install ${toolLabel}.`);
      } catch (error) {
        console.error(`Failed to download/install ${toolLabel}:`, error);
        setDownloadUiByTool((current) => ({
          ...current,
          [tool]: {
            message: `Failed to install ${toolLabel}.`,
            progress: null,
            stage: "finalize"
          }
        }));
        setStatusMessage(`Failed to install ${toolLabel}.`);
      } finally {
        setDownloadingTool(null);
      }
    },
    [downloadingTool, getToolLabel, t]
  );

  const getDownloadButtonLabel = useCallback(
    (tool: DownloadableTool): string => {
      if (downloadingTool !== tool) {
        return t("launcher.shared.download");
      }
      const progress = downloadUiByTool[tool]?.progress ?? null;
      if (typeof progress === "number") {
        return t("launcher.shared.downloadingPercent", { percent: String(Math.round(progress * 100)) });
      }
      return t("launcher.shared.downloading");
    },
    [downloadingTool, downloadUiByTool, t]
  );

  const getDownloadButtonStyle = useCallback(
    (tool: DownloadableTool): Record<string, string> | undefined => {
      if (downloadingTool !== tool) {
        return undefined;
      }
      const progress = downloadUiByTool[tool]?.progress ?? null;
      if (typeof progress !== "number") {
        return undefined;
      }
      const progressPercent = Math.round(progress * 100);
      return {
        backgroundImage: `linear-gradient(90deg, var(--gsm-success) ${progressPercent}%, var(--gsm-surface-2) ${progressPercent}%)`
      };
    },
    [downloadingTool, downloadUiByTool]
  );

  const activeDownloadSummary =
    downloadingTool && downloadUiByTool[downloadingTool]
      ? formatDownloadSummary(
          getToolLabel(downloadingTool),
          downloadUiByTool[downloadingTool]?.message ?? "",
          downloadUiByTool[downloadingTool]?.progress ?? null
        )
      : "";

  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div className="gsm-workspace automation-desk">
        <aside className="ws-sidebar">
          <div className="ws-brand">
            <span className="ws-brand-mark"><WorkspaceIcon name="layout" /></span>
            <div>
              <strong>{t("launcher.workspace.brand")}</strong>
              <span>{t("launcher.workspace.tagline")}</span>
            </div>
          </div>
          <div className="automation-scene-picker">
            <div className="automation-scene-heading">
              <label htmlFor="launcher-scene-selector">
                {t("launcher.scene.configureScene")}
              </label>
              <button type="button" aria-label={t("launcher.scene.refresh")}
                onClick={() => void loadObsScenes()}>
                <WorkspaceIcon name="updates" />
              </button>
            </div>
            <select id="launcher-scene-selector" value={configuredSceneId}
              disabled={obsScenes.length === 0}
              onChange={(event) => setConfiguredSceneId(event.target.value)}>
              {obsScenes.length === 0 && <option value="">{t("launcher.scene.noScenesFound")}</option>}
              {obsScenes.map((scene) => <option key={scene.id} value={scene.id}>{scene.name}</option>)}
            </select>
            <p>{t("launcher.workspace.sceneHint")}</p>
          </div>
          <WorkspaceNavigation
            prefix="automation"
            items={[
              { id: "scene", label: t("launcher.workspace.sceneTitle"), icon: "play" },
              { id: "shared", label: t("launcher.workspace.sharedTitle"), icon: "advanced" },
            ]}
            value={workspaceView}
            onChange={setWorkspaceView}
            label={t("launcher.title")}
          />
          <div className="ws-sidebar-footer automation-session">
            <span className={"ws-state " + (activeScene ? "is-running" : "")}>
              <i aria-hidden="true" />{t("launcher.scene.activeScene")}
            </span>
            <strong>{activeScene?.name ?? t("launcher.scene.notSelected")}</strong>
            <button type="button" onClick={() => void openDocumentation()}>
              {t("launcher.docsButton")}<WorkspaceIcon name="arrow" />
            </button>
          </div>
        </aside>
        <main className="ws-main">
          <header className="ws-page-header">
            <div>
              <h1>{t(workspaceView === "scene" ? "launcher.workspace.sceneTitle" : "launcher.workspace.sharedTitle")}</h1>
            </div>
            <span className="ws-state automation-autosave"><WorkspaceIcon name="check" />{t("launcher.workspace.autosave")}</span>
          </header>
          <div className="ws-pages">
            <section id="automation-view-scene" className="ws-view" role="tabpanel"
              aria-labelledby="automation-nav-scene" hidden={workspaceView !== "scene"} tabIndex={0}>
              <div className="automation-scene-content">
              {configuredScene && sceneProfile && sceneProfile.sceneId === configuredScene.id ? (
                <>
                  <section className="ws-section automation-capture" aria-labelledby="automation-ocr-heading">
                  <h2 id="automation-ocr-heading">{t("launcher.scene.ocrMode")}</h2>
                  <div className="launcher-mode-grid" role="radiogroup" aria-labelledby="automation-ocr-heading">
                    <label className="launcher-mode-item" data-tip={t(TOOLTIPS.ocrNone)}>
                      <input
                        type="radio"
                        name={`ocr-mode-${configuredScene.id}`}
                        data-tip={t(TOOLTIPS.ocrNone)}
                        checked={sceneProfile.ocrMode === "none"}
                        onChange={() => void patchSceneProfile({ ocrMode: "none" })}
                      />
                      <span><strong>{t("launcher.scene.ocrNone")}</strong><small>{t("launcher.workspace.ocrNoneHint")}</small></span>
                    </label>
                    <label className="launcher-mode-item" data-tip={t(TOOLTIPS.ocrAuto)}>
                      <input
                        type="radio"
                        name={`ocr-mode-${configuredScene.id}`}
                        data-tip={t(TOOLTIPS.ocrAuto)}
                        checked={sceneProfile.ocrMode === "auto"}
                        onChange={() => void patchSceneProfile({ ocrMode: "auto" })}
                      />
                      <span><strong>{t("launcher.scene.ocrAuto")}</strong><small>{t("launcher.workspace.ocrAutoHint")}</small></span>
                    </label>
                    <label className="launcher-mode-item" data-tip={t(TOOLTIPS.ocrManual)}>
                      <input
                        type="radio"
                        name={`ocr-mode-${configuredScene.id}`}
                        data-tip={t(TOOLTIPS.ocrManual)}
                        checked={sceneProfile.ocrMode === "manual"}
                        onChange={() => void patchSceneProfile({ ocrMode: "manual" })}
                      />
                      <span><strong>{t("launcher.scene.ocrManual")}</strong><small>{t("launcher.workspace.ocrManualHint")}</small></span>
                    </label>
                  </div>

                  </section>
                  <section className="ws-section automation-overlay">
                  <div className="input-group automation-toggle-row">
                    <label
                      htmlFor={`scene-launch-overlay-${configuredScene.id}`}
                      data-tip={t(TOOLTIPS.launchOverlay)}
                    >
                      <strong>{t("launcher.scene.launchOverlay")}</strong>
                      <span>{t("launcher.workspace.overlayHint")}</span>
                      {overlayManaged &&
                        <span className="automation-managed-note">{t("launcher.workspace.overlayManaged")}</span>}
                    </label>
                    <input
                      id={`scene-launch-overlay-${configuredScene.id}`}
                      type="checkbox"
                      data-tip={t(TOOLTIPS.launchOverlay)}
                      checked={sceneProfile.launchOverlay}
                      disabled={!overlayStartup.options || overlayStartup.saving || overlayManaged}
                      onChange={(event) =>
                        void patchSceneProfile({ launchOverlay: event.target.checked })
                      }
                    />
                  </div>

                  <button type="button" className="secondary" onClick={() => {
                    setWorkspaceView("shared");
                    document.getElementById("automation-nav-shared")?.focus();
                  }}>{t("home.overlay.startupSettings")}</button>
                  </section>
                  {configuredScene.windowMatch && <WindowMatchPriority key={configuredScene.id}
                    gameId={configuredScene.id} match={configuredScene.windowMatch} refresh={loadObsScenes} />}
                  <SceneSwitcherSettings key={`switcher-${configuredScene.id}`} scene={configuredScene} />

                  <section
                    className="ws-section launcher-legacy-settings"
                    aria-labelledby="launcher-legacy-title"
                  >
                    <h2 id="launcher-legacy-title" className="launcher-legacy-heading" data-tip={t(TOOLTIPS.textHookMode)}>
                      <span>{t("launcher.scene.textHookLauncher")}</span>
                      <span className="launcher-legacy-badge">{t("launcher.legacyBadge")}</span>
                    </h2>
                    <div className="form-group launcher-legacy-settings-body">
                      <p className="muted" data-tip={t(TOOLTIPS.textHookMode)}>
                        {t("launcher.scene.textHookLegacyHint")}
                      </p>
                      <div className="launcher-mode-grid">
                        <label className="launcher-mode-item" data-tip={t(TOOLTIPS.textHookNone)}>
                          <input
                            type="radio"
                            name={`text-hook-${configuredScene.id}`}
                            data-tip={t(TOOLTIPS.textHookNone)}
                            checked={sceneProfile.textHookMode === "none"}
                            onChange={() => void patchSceneProfile({ textHookMode: "none" })}
                          />
                          {t("launcher.scene.modeNone")}
                        </label>
                        <label className="launcher-mode-item" data-tip={t(TOOLTIPS.textHookAgent)}>
                          <input
                            type="radio"
                            name={`text-hook-${configuredScene.id}`}
                            data-tip={t(TOOLTIPS.textHookAgent)}
                            checked={sceneProfile.textHookMode === "agent"}
                            onChange={() => void patchSceneProfile({ textHookMode: "agent" })}
                          />
                          {t("launcher.scene.modeAgent")}
                        </label>
                        <label className="launcher-mode-item" data-tip={t(TOOLTIPS.textHookTextractor)}>
                          <input
                            type="radio"
                            name={`text-hook-${configuredScene.id}`}
                            data-tip={t(TOOLTIPS.textHookTextractor)}
                            checked={sceneProfile.textHookMode === "textractor"}
                            onChange={() =>
                              void patchSceneProfile({ textHookMode: "textractor" })
                            }
                          />
                          {t("launcher.scene.modeTextractor")}
                        </label>
                        <label className="launcher-mode-item" data-tip={t(TOOLTIPS.textHookLuna)}>
                          <input
                            type="radio"
                            name={`text-hook-${configuredScene.id}`}
                            data-tip={t(TOOLTIPS.textHookLuna)}
                            checked={sceneProfile.textHookMode === "luna"}
                            onChange={() => void patchSceneProfile({ textHookMode: "luna" })}
                          />
                          {t("launcher.scene.modeLuna")}
                        </label>
                      </div>

                      <div className="input-group">
                        <label
                          htmlFor={`scene-launch-delay-${configuredScene.id}`}
                          data-tip={t(TOOLTIPS.launchDelay)}
                        >
                          {t("launcher.scene.launchDelay")}
                        </label>
                        <input
                          id={`scene-launch-delay-${configuredScene.id}`}
                          type="number"
                          min={0}
                          max={300}
                          step={0.1}
                          data-tip={t(TOOLTIPS.launchDelay)}
                          value={sceneProfile.launchDelaySeconds}
                          onChange={(event) => {
                            const next = Number.parseFloat(event.target.value);
                            setSceneProfile((current) =>
                              current
                                ? {
                                    ...current,
                                    launchDelaySeconds: Number.isFinite(next)
                                      ? normalizeLaunchDelaySeconds(next)
                                      : 0
                                  }
                                : current
                            );
                          }}
                          onBlur={(event) => {
                            const next = Number.parseFloat(event.target.value);
                            void patchSceneProfile({
                              launchDelaySeconds: Number.isFinite(next)
                                ? normalizeLaunchDelaySeconds(next)
                                : 0
                            });
                          }}
                        />
                      </div>

                      {sceneProfile.textHookMode === "agent" ? (
                        <div className="form-group">
                          <div className="input-group">
                            <label
                              htmlFor={`scene-agent-script-${configuredScene.id}`}
                              data-tip={t(TOOLTIPS.agentScript)}
                            >
                              {t("launcher.scene.agentScript")}
                            </label>
                            <input
                              id={`scene-agent-script-${configuredScene.id}`}
                              type="text"
                              data-tip={t(TOOLTIPS.agentScript)}
                              value={sceneProfile.agentScriptPath}
                              onChange={(event) => {
                                const nextPath = event.target.value;
                                setSceneProfile((current) =>
                                  current ? { ...current, agentScriptPath: nextPath } : current
                                );
                              }}
                              onBlur={(event) =>
                                void patchSceneProfile({
                                  agentScriptPath: event.target.value
                                })
                              }
                            />
                            <button
                              type="button"
                              className="secondary"
                              disabled={searchingAgentScripts}
                              onClick={() => {
                                void openSceneAgentScriptSearchDialog();
                              }}
                            >
                              {searchingAgentScripts ? t("texthook.agent.searching") : t("launcher.scene.search")}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                void pickSceneAgentScript();
                              }}
                            >
                              {t("launcher.shared.browse")}
                            </button>
                          </div>
                          <p className="muted" data-tip={t(TOOLTIPS.searchScript)}>
                            {t("launcher.scene.searchHint")}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  </section>
                </>
              ) : (
                <p className="muted" data-tip={t(TOOLTIPS.noScene)}>
                  {t("launcher.scene.noSceneHint")}
                </p>
              )}
            </div>
          </section>

          <section id="automation-view-shared" className="ws-view" role="tabpanel"
            aria-labelledby="automation-nav-shared" hidden={workspaceView !== "shared"} tabIndex={0}>
          <section className="ws-section">
            <h2>{t("home.overlay.startupSettings")}</h2>
            <OverlayStartupOptions state={overlayStartup} prefix="automation" />
          </section>
          <section className="ws-section automation-overrides">
            <h2 data-tip={t(TOOLTIPS.sharedAutomationSettings)}>
              {t("launcher.shared.title")}
            </h2>
            <div className="form-group">
              <div className="input-group">
                <label
                  htmlFor="force-manual-ocr-all-profiles"
                  data-tip={t(TOOLTIPS.forceManualOcrAllProfiles)}
                >
                  <strong>{t("launcher.shared.forceManualOcrAllProfiles")}</strong>
                  <span>{t("launcher.workspace.manualOcrHint")}</span>
                </label>
                <input
                  id="force-manual-ocr-all-profiles"
                  type="checkbox"
                  data-tip={t(TOOLTIPS.forceManualOcrAllProfiles)}
                  checked={sharedSettings.forceManualOcrAllProfiles}
                  onChange={(event) => {
                    void saveSharedToggle("forceManualOcrAllProfiles", event.target.checked);
                  }}
                />
              </div>

              <div className="input-group">
                <label
                  htmlFor="ignore-active-scene-for-ocr"
                  data-tip={t(TOOLTIPS.ignoreActiveSceneForOcr)}
                >
                  <strong>{t("launcher.shared.ignoreActiveSceneForOcr")}</strong>
                  <span>{t("launcher.workspace.ignoreSceneHint")}</span>
                </label>
                <input
                  id="ignore-active-scene-for-ocr"
                  type="checkbox"
                  data-tip={t(TOOLTIPS.ignoreActiveSceneForOcr)}
                  checked={sharedSettings.ignoreActiveSceneForOcr}
                  onChange={(event) => {
                    void saveSharedToggle("ignoreActiveSceneForOcr", event.target.checked);
                  }}
                />
              </div>

            </div>
          </section>

          <section className="automation-legacy-tools">
            <div className="launcher-card-header">
              <h2 className="launcher-card-title" data-tip={t(TOOLTIPS.toolPathsLegacy)}>
                {t("launcher.toolPaths.title")}
              </h2>
            </div>
            <div id="tool-paths-legacy-panel" className="form-group">
                <section
                  className="launcher-texthook-nudge"
                  aria-label={t("launcher.nudge.title")}
                >
                  <span className="launcher-texthook-nudge__icon" aria-hidden="true">
                    i
                  </span>
                  <div className="launcher-texthook-nudge__body">
                    <h2>{t("launcher.nudge.title")}</h2>
                    <p>{t("launcher.nudge.description")}</p>
                  </div>
                </section>

                <div className="input-group">
                  <label htmlFor="agent-path-input" data-tip={t(TOOLTIPS.agentPath)}>
                    {t("launcher.shared.agentPath")}
                  </label>
                  <input
                    id="agent-path-input"
                    type="text"
                    data-tip={t(TOOLTIPS.agentPath)}
                    value={sharedSettings.agentPath}
                    onChange={(event) => {
                      setSharedSettings((current) => ({
                        ...current,
                        agentPath: event.target.value
                      }));
                    }}
                    onBlur={(event) => void saveSharedField("agentPath", event.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => void pickPath("settings.selectAgentPath", "agentPath")}
                  >
                    {t("launcher.shared.browse")}
                  </button>
                  <button
                    type="button"
                    className="secondary launcher-download-button"
                    disabled={downloadingTool !== null}
                    style={getDownloadButtonStyle("agent")}
                    onClick={() => {
                      void handleDownloadTool("agent");
                    }}
                  >
                    {getDownloadButtonLabel("agent")}
                  </button>
                </div>

                <div className="input-group">
                  <label htmlFor="agent-scripts-path-input" data-tip={t(TOOLTIPS.agentScriptsPath)}>
                    {t("launcher.shared.agentScriptsPath")}
                  </label>
                  <input
                    id="agent-scripts-path-input"
                    type="text"
                    data-tip={t(TOOLTIPS.agentScriptsPath)}
                    value={sharedSettings.agentScriptsPath}
                    onChange={(event) => {
                      setSharedSettings((current) => ({
                        ...current,
                        agentScriptsPath: event.target.value
                      }));
                    }}
                    onBlur={(event) =>
                      void saveSharedField("agentScriptsPath", event.target.value)
                    }
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void pickPath("settings.selectAgentScriptsPath", "agentScriptsPath")
                    }
                  >
                    {t("launcher.shared.browse")}
                  </button>
                </div>

                <div className="input-group">
                  <label htmlFor="textractor-64-path-input" data-tip={t(TOOLTIPS.textractor64)}>
                    {t("launcher.shared.textractor64")}
                  </label>
                  <input
                    id="textractor-64-path-input"
                    type="text"
                    data-tip={t(TOOLTIPS.textractor64)}
                    value={sharedSettings.textractorPath64}
                    onChange={(event) => {
                      setSharedSettings((current) => ({
                        ...current,
                        textractorPath64: event.target.value
                      }));
                    }}
                    onBlur={(event) =>
                      void saveSharedField("textractorPath64", event.target.value)
                    }
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void pickPath("settings.selectTextractorPath64", "textractorPath64")
                    }
                  >
                    {t("launcher.shared.browse")}
                  </button>
                  <button
                    type="button"
                    className="secondary launcher-download-button"
                    disabled={downloadingTool !== null}
                    style={getDownloadButtonStyle("textractor")}
                    onClick={() => {
                      void handleDownloadTool("textractor");
                    }}
                  >
                    {getDownloadButtonLabel("textractor")}
                  </button>
                </div>

                <div className="input-group">
                  <label htmlFor="textractor-32-path-input" data-tip={t(TOOLTIPS.textractor32)}>
                    {t("launcher.shared.textractor32")}
                  </label>
                  <input
                    id="textractor-32-path-input"
                    type="text"
                    data-tip={t(TOOLTIPS.textractor32)}
                    value={sharedSettings.textractorPath32}
                    onChange={(event) => {
                      setSharedSettings((current) => ({
                        ...current,
                        textractorPath32: event.target.value
                      }));
                    }}
                    onBlur={(event) =>
                      void saveSharedField("textractorPath32", event.target.value)
                    }
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void pickPath("settings.selectTextractorPath32", "textractorPath32")
                    }
                  >
                    {t("launcher.shared.browse")}
                  </button>
                </div>

                <div className="input-group">
                  <label htmlFor="luna-path-input" data-tip={t(TOOLTIPS.lunaPath)}>
                    {t("launcher.shared.lunaPath")}
                  </label>
                  <input
                    id="luna-path-input"
                    type="text"
                    data-tip={t(TOOLTIPS.lunaPath)}
                    value={sharedSettings.lunaTranslatorPath}
                    onChange={(event) => {
                      setSharedSettings((current) => ({
                        ...current,
                        lunaTranslatorPath: event.target.value
                      }));
                    }}
                    onBlur={(event) =>
                      void saveSharedField("lunaTranslatorPath", event.target.value)
                    }
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void pickPath("settings.selectLunaTranslatorPath", "lunaTranslatorPath")
                    }
                  >
                    {t("launcher.shared.browse")}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={downloadingTool !== null}
                    onClick={() => {
                      void openToolReleasesPage("luna");
                    }}
                  >
                    {t("launcher.shared.download")}
                  </button>
                </div>

                <p className="muted" data-tip={t(TOOLTIPS.toolPathsLegacy)}>
                  {t("launcher.shared.disclaimer")}
                </p>
                {activeDownloadSummary ? (
                  <p className="muted launcher-download-status" aria-live="polite">
                    {activeDownloadSummary}
                  </p>
                ) : null}

                <div className="input-group">
                  <label htmlFor="launch-agent-minimized" data-tip={t(TOOLTIPS.launchAgentMinimized)}>
                    {t("launcher.shared.launchAgentMinimized")}
                  </label>
                  <input
                    id="launch-agent-minimized"
                    type="checkbox"
                    data-tip={t(TOOLTIPS.launchAgentMinimized)}
                    checked={sharedSettings.launchAgentMinimized}
                    onChange={(event) => {
                      void saveSharedToggle("launchAgentMinimized", event.target.checked);
                    }}
                  />
                </div>

              {/* <div className="input-group">
                <label
                  htmlFor="launch-textractor-minimized"
                  data-tip={t(TOOLTIPS.launchTextractorMinimized)}
                >
                  Launch Textractor Minimized:
                </label>
                <input
                  id="launch-textractor-minimized"
                  type="checkbox"
                  data-tip={t(TOOLTIPS.launchTextractorMinimized)}
                  checked={sharedSettings.launchTextractorMinimized}
                  onChange={(event) => {
                    void saveSharedToggle("launchTextractorMinimized", event.target.checked);
                  }}
                />
              </div>

              <div className="input-group">
                <label
                  htmlFor="launch-luna-minimized"
                  data-tip={t(TOOLTIPS.launchLunaTranslatorMinimized)}
                >
                  Launch LunaTranslator Minimized:
                </label>
                <input
                  id="launch-luna-minimized"
                  type="checkbox"
                  data-tip={t(TOOLTIPS.launchLunaTranslatorMinimized)}
                  checked={sharedSettings.launchLunaTranslatorMinimized}
                  onChange={(event) => {
                    void saveSharedToggle("launchLunaTranslatorMinimized", event.target.checked);
                  }}
                />
              </div> */}
              </div>
          </section>

          </section>
          </div>
          {statusMessage && <p className="automation-status" role="status">{statusMessage}</p>}
        </main>
      </div>

      {candidateDialog && configuredScene && candidateDialog.sceneId === configuredScene.id ? (
        <AgentScriptSearchDialog
          candidates={candidateDialog.candidates}
          query={candidateDialog.query}
          selectedPath={sceneProfile?.agentScriptPath}
          title={(filteredCount, totalCount) =>
            t("launcher.scriptPicker.title", {
              filtered: String(filteredCount),
              total: String(totalCount)
            })
          }
          titleTooltip={t(TOOLTIPS.candidatePicker)}
          closeLabel={t("launcher.scriptPicker.close")}
          searchPlaceholder={t("launcher.scriptPicker.searchPlaceholder")}
          noResultsLabel={t("launcher.scriptPicker.noResults")}
          onClose={() => setCandidateDialog(null)}
          onQueryChange={(query) => {
            setCandidateDialog((current) =>
              current ? { ...current, query } : current
            );
          }}
          onSelect={(candidatePath) => {
            void pickCandidateScript(candidatePath);
          }}
          getCandidateMeta={(candidate) => {
            const reasonLabel = t(formatCandidateReasonKey(candidate.reason));
            const confidencePercent = formatCandidateConfidencePercent(candidate.score);
            return confidencePercent
              ? `${reasonLabel} | ${t("launcher.scriptPicker.matchPercent", { percent: confidencePercent })}`
              : reasonLabel;
          }}
          getCandidateTitle={(candidate) => {
            const reasonLabel = t(formatCandidateReasonKey(candidate.reason));
            return `${reasonLabel} | ${candidate.path}`;
          }}
        />
      ) : null}
    </div>
  );
}
