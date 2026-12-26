import { useActiveScene } from "../../lib/useActiveScene";
import { OverlayStartupOptions, useOverlayStartupOptions } from "./OverlayStartupOptions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAutomationEditor } from "./useAutomationEditor";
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
  onChooseGame?: () => void;
  onOpenTextHook?: () => void;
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
  sharedAutomationSettings: "launcher.tooltips.sharedAutomationSettings",
  toolPathsLegacy: "launcher.tooltips.toolPathsLegacy",
  agentPath: "launcher.tooltips.agentPath",
  agentScriptsPath: "launcher.tooltips.agentScriptsPath",
  textractor64: "launcher.tooltips.textractor64",
  textractor32: "launcher.tooltips.textractor32",
  lunaPath: "launcher.tooltips.lunaPath",
  launchAgentMinimized: "launcher.tooltips.launchAgentMinimized",
  forceManualOcrAllProfiles: "launcher.tooltips.forceManualOcrAllProfiles",
  ignoreActiveSceneForOcr: "launcher.tooltips.ignoreActiveSceneForOcr",
  textHookMode: "launcher.tooltips.textHookMode",
  textHookNone: "launcher.tooltips.textHookNone",
  textHookAgent: "launcher.tooltips.textHookAgent",
  textHookTextractor: "launcher.tooltips.textHookTextractor",
  textHookLuna: "launcher.tooltips.textHookLuna",
  launchDelay: "launcher.tooltips.launchDelay",
  agentScript: "launcher.tooltips.agentScript",
  launchOverlay: "launcher.tooltips.launchOverlay",
  searchScript: "launcher.tooltips.searchScript",
  candidatePicker: "launcher.tooltips.candidatePicker"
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

  const clamped = Math.max(0, Math.min(60, value));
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

const sharedSource = {
  async load() {
    const settings = await invokeIpc<Partial<GameSettings>>("settings.getGameSettings");
    if (!settings) throw new Error("Missing shared game settings");
    return normalizeSharedSettings(settings);
  },
  write: (changes: Partial<SharedGameSettings>) =>
    invokeIpc<{ success: boolean }>("settings.saveGameSettings", changes),
};

function gameSource(scene: ObsScene) {
  return {
    async load() {
      const settings = await invokeIpc<Partial<SceneLaunchProfile> | null>("settings.getSceneLaunchProfile", scene);
      return normalizeSceneProfile(settings, scene);
    },
    write: (changes: Partial<SceneLaunchProfile>) =>
      invokeIpc<{ success: boolean }>("settings.saveSceneLaunchProfile", { scene, ...changes }),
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
  downloading: string,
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
  return `${toolLabel}: ${downloading}`;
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

export function GameAutomationTab({ active, onChooseGame, onOpenTextHook }: GameAutomationTabProps) {
  const t = useTranslation();
  const [workspaceView, setWorkspaceView] = useState<"scene" | "shared">("scene");
  const shared = useAutomationEditor(active, sharedSource);
  const sharedSettings = shared.value ?? DEFAULT_SHARED_SETTINGS;
  const { edit: editSharedSettings, save: saveSharedSettings } = shared;
  const [obsScenes, setObsScenes] = useState<ObsScene[]>([]);
  const sceneListRevision = useRef(0);
  const activeScene = useActiveScene(active);
  const source = useMemo(() => activeScene ? gameSource(activeScene) : null, [activeScene]);
  const game = useAutomationEditor(active, source);
  const { value: sceneProfile, save: patchSceneProfile } = game;
  const editor = workspaceView === "scene" ? game : shared;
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

  const loadObsScenes = useCallback(async () => {
    const revision = ++sceneListRevision.current;
    try {
      const fetchedScenes = await invokeIpc<unknown>("obs.getScenes", { includeWindowMatch: true });
      if (revision !== sceneListRevision.current) return;
      const nextScenes = toObsScenes(fetchedScenes);
      // Keep scene identity stable: polling must not cancel an in-flight profile
      // request or replace unsaved controls when OBS reports the same catalog.
      setObsScenes(current => retainEqual(current, nextScenes));
    } catch (error) {
      console.error("Failed to fetch OBS scenes:", error);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      return;
    }

    return startVisiblePolling(loadObsScenes, 5000);
  }, [active, loadObsScenes]);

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
          setStatusMessage(formatDownloadSummary(toolLabel, t("launcher.shared.downloading"), nextMessage, nextProgress));
        }
      }
    );

    return () => {
      removeDownloadProgressListener();
    };
  }, [downloadingTool, getToolLabel, t]);

  const configuredScene =
    obsScenes.find((scene) => scene.id === activeScene?.id && scene.name === activeScene.name) ?? activeScene;

  useEffect(() => {
    setCandidateDialog(null);
    setStatusMessage("");
  }, [activeScene?.id]);

  const pickPath = useCallback(
    async (channel: string, field: keyof SharedGameSettings) => {
      try {
        const result = await invokeIpc<{ status?: string; path?: string }>(channel);
        if (result?.status !== "success" || typeof result.path !== "string") return;
        editSharedSettings({ [field]: result.path });
        setStatusMessage(t("launcher.status.updatedPath"));
      } catch {
        setStatusMessage(t("launcher.status.pathError"));
      }
    },
    [editSharedSettings, t]
  );

  const pickSceneAgentScript = useCallback(async () => {
    if (!configuredScene || !sceneProfile) {
      return;
    }

    try {
      const result = await invokeIpc<{ status?: string; path?: string }>(
        "settings.selectAgentScriptPath",
        { path: sceneProfile.agentScriptPath || sharedSettings.agentScriptsPath }
      );
      if (result?.status === "success" && typeof result.path === "string") {
        patchSceneProfile({ agentScriptPath: result.path });
      }
    } catch {
      setStatusMessage(t("launcher.status.pathError"));
    }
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
    (candidatePath: string) => {
      if (!configuredScene || !candidatePath.trim()) return;
      patchSceneProfile({ agentScriptPath: candidatePath.trim() });
      setCandidateDialog(null);
    },
    [configuredScene, patchSceneProfile]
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
          message: t("launcher.status.downloadPreparingShort", { tool: toolLabel }),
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
          const nextPaths = Object.fromEntries(
            Object.entries(result.paths ?? {}).filter(([, value]) => typeof value === "string")
          );
          editSharedSettings(nextPaths);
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
              message: t("launcher.status.downloadInstalled", {
                tool: toolLabel,
                version: versionLabel,
                message: ""
              }).trim(),
              progress: 1,
              stage: "finalize"
            }
          }));
          setStatusMessage(
            t("launcher.status.downloadInstalled", {
              tool: toolLabel,
              version: versionLabel,
              message: installMessage
            }).trim()
          );
          return;
        }

        if (result?.status === "asset_not_found") {
          setDownloadUiByTool((current) => ({
            ...current,
            [tool]: {
              message:
                result.message ??
                t("launcher.status.downloadNotFound", { tool: toolLabel }),
              progress: null,
              stage: "finalize"
            }
          }));
          setStatusMessage(
            result.message ??
              t("launcher.status.downloadNotFoundOpened", { tool: toolLabel })
          );
          return;
        }

        if (result?.status === "canceled") {
          const canceledMsg = t("launcher.status.downloadCanceled", { tool: toolLabel });
          setDownloadUiByTool((current) => ({
            ...current,
            [tool]: {
              message: canceledMsg,
              progress: null,
              stage: "finalize"
            }
          }));
          setStatusMessage(canceledMsg);
          return;
        }

        const failedMsg = result?.message ?? t("launcher.status.downloadFailed", { tool: toolLabel });
        setDownloadUiByTool((current) => ({
          ...current,
          [tool]: {
            message: failedMsg,
            progress: null,
            stage: "finalize"
          }
        }));
        setStatusMessage(failedMsg);
      } catch (error) {
        console.error(`Failed to download/install ${toolLabel}:`, error);
        const failedMsg = t("launcher.status.downloadFailed", { tool: toolLabel });
        setDownloadUiByTool((current) => ({
          ...current,
          [tool]: {
            message: failedMsg,
            progress: null,
            stage: "finalize"
          }
        }));
        setStatusMessage(failedMsg);
      } finally {
        setDownloadingTool(null);
      }
    },
    [downloadingTool, editSharedSettings, getToolLabel, t]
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

  const textHookShortcut = onOpenTextHook && (
    <div className="automation-hook-shortcut">
      <span>{t("launcher.scene.textHookLegacyHint")}</span>
      <button type="button" className="secondary" onClick={onOpenTextHook}>
        {t("app.tabs.textHook")}<WorkspaceIcon name="arrow" />
      </button>
    </div>
  );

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
            {activeScene && onChooseGame && (
              <button type="button" onClick={onChooseGame}>
                {t("home.workspace.chooseGame")}<WorkspaceIcon name="arrow" />
              </button>
            )}
            <button type="button" onClick={() => void openDocumentation()}>
              {t("launcher.docsButton")}<WorkspaceIcon name="arrow" />
            </button>
          </div>
        </aside>
        <main className="ws-main">
          <header className="ws-page-header">
            <div>
              <h1>{workspaceView === "scene" && activeScene
                ? t("launcher.workspace.gameHeading", { game: activeScene.name })
                : t(workspaceView === "scene" ? "launcher.workspace.sceneTitle" : "launcher.workspace.sharedTitle")}</h1>
            </div>
            {editor.status === "saveFailed" ? (
              <div className="automation-retry" role="alert">
                {t("launcher.status.saveFailed")}
                <button type="button" className="secondary" onClick={editor.retry}>{t("settings.workspace.retry")}</button>
              </div>
            ) : (
              <span role="status" className="ws-state automation-autosave">
                {editor.status === "saving" && t("settings.workspace.saving")}
                {editor.status === "saved" && <><WorkspaceIcon name="check" />{t("launcher.status.saved")}</>}
                {editor.status === "ready" && t("launcher.workspace.autosave")}
              </span>
            )}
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
                    <label className="launcher-mode-item">
                      <input
                        type="radio"
                        name={`ocr-mode-${configuredScene.id}`}
                        checked={sceneProfile.ocrMode === "none"}
                        onChange={() => patchSceneProfile({ ocrMode: "none" })}
                      />
                      <span><strong>{t("launcher.scene.ocrNone")}</strong><small>{t("launcher.workspace.ocrNoneHint")}</small></span>
                    </label>
                    <label className="launcher-mode-item">
                      <input
                        type="radio"
                        name={`ocr-mode-${configuredScene.id}`}
                        checked={sceneProfile.ocrMode === "auto"}
                        onChange={() => patchSceneProfile({ ocrMode: "auto" })}
                      />
                      <span><strong>{t("launcher.scene.ocrAuto")}</strong><small>{t("launcher.workspace.ocrAutoHint")}</small></span>
                    </label>
                    <label className="launcher-mode-item">
                      <input
                        type="radio"
                        name={`ocr-mode-${configuredScene.id}`}
                        checked={sceneProfile.ocrMode === "manual"}
                        onChange={() => patchSceneProfile({ ocrMode: "manual" })}
                      />
                      <span><strong>{t("launcher.scene.ocrManual")}</strong><small>{t("launcher.workspace.ocrManualHint")}</small></span>
                    </label>
                  </div>

                  </section>
                  <section className="ws-section automation-overlay">
                  <div className="input-group automation-toggle-row">
                    <label
                      htmlFor={`scene-launch-overlay-${configuredScene.id}`}
                      data-tip={t(TOOLTIPS.launchOverlay, { mode: t("home.overlay.manual") })}
                    >
                      <strong>{t("launcher.scene.launchOverlay")}</strong>
                      <span>{overlayManaged
                        ? t("launcher.workspace.overlayManaged", { mode: t("home.overlay.manual") })
                        : t("launcher.workspace.overlayHint")}</span>
                    </label>
                    <input
                      id={`scene-launch-overlay-${configuredScene.id}`}
                      type="checkbox"
                      data-tip={t(TOOLTIPS.launchOverlay, { mode: t("home.overlay.manual") })}
                      checked={sceneProfile.launchOverlay}
                      disabled={!overlayStartup.options || overlayStartup.saving || overlayManaged}
                      onChange={(event) =>
                        patchSceneProfile({ launchOverlay: event.target.checked })
                      }
                    />
                  </div>

                  {overlayStartup.error && !overlayStartup.options && (
                    <div className="automation-retry" role="alert">
                      {t("home.overlay.settingsError")}
                      <button type="button" className="secondary" onClick={overlayStartup.retry}>{t("settings.workspace.retry")}</button>
                    </div>
                  )}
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
                      {textHookShortcut}
                      <div className="launcher-mode-grid">
                        <label className="launcher-mode-item" data-tip={t(TOOLTIPS.textHookNone)}>
                          <input
                            type="radio"
                            name={`text-hook-${configuredScene.id}`}
                            data-tip={t(TOOLTIPS.textHookNone)}
                            checked={sceneProfile.textHookMode === "none"}
                            onChange={() => patchSceneProfile({ textHookMode: "none" })}
                          />
                          {t("launcher.scene.modeNone")}
                        </label>
                        <label className="launcher-mode-item" data-tip={t(TOOLTIPS.textHookAgent)}>
                          <input
                            type="radio"
                            name={`text-hook-${configuredScene.id}`}
                            data-tip={t(TOOLTIPS.textHookAgent)}
                            checked={sceneProfile.textHookMode === "agent"}
                            onChange={() => patchSceneProfile({ textHookMode: "agent" })}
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
                              patchSceneProfile({ textHookMode: "textractor" })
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
                            onChange={() => patchSceneProfile({ textHookMode: "luna" })}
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
                          max={60}
                          step={0.1}
                          data-tip={t(TOOLTIPS.launchDelay)}
                          key={configuredScene.id}
                          defaultValue={sceneProfile.launchDelaySeconds}
                          onBlur={event => {
                            const seconds = normalizeLaunchDelaySeconds(event.currentTarget.valueAsNumber);
                            event.currentTarget.value = String(seconds);
                            if (seconds !== sceneProfile.launchDelaySeconds) {
                              patchSceneProfile({ launchDelaySeconds: seconds });
                            }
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
                              onChange={event => game.edit({ agentScriptPath: event.target.value })}
                              onBlur={event => patchSceneProfile({ agentScriptPath: event.target.value.trim() })}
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
                <section className="ws-section">
                  {configuredScene && game.status === "loadFailed" ? (
                    <div className="automation-retry" role="alert">
                      {t("launcher.status.loadFailed")}
                      <button type="button" className="secondary" onClick={game.retry}>{t("settings.workspace.retry")}</button>
                    </div>
                  ) : (
                    <p className="muted">{activeScene === null ? t("launcher.scene.noSceneHint") : t("onboarding.loading")}</p>
                  )}
                  {activeScene === null && onChooseGame && (
                    <button type="button" className="ws-primary" onClick={onChooseGame}>
                      {t("home.workspace.chooseGame")}
                    </button>
                  )}
                </section>
              )}
            </div>
          </section>

          <section id="automation-view-shared" className="ws-view" role="tabpanel"
            aria-labelledby="automation-nav-shared" hidden={workspaceView !== "shared"} tabIndex={0}>
          <section className="ws-section">
            <h2>{t("home.overlay.startupSettings")}</h2>
            <OverlayStartupOptions state={overlayStartup} prefix="automation" />
          </section>
          {shared.status === "loadFailed" ? (
            <div className="automation-retry" role="alert">
              {t("launcher.status.loadFailed")}
              <button type="button" className="secondary" onClick={shared.retry}>{t("settings.workspace.retry")}</button>
            </div>
          ) : !shared.value ? <p role="status">{t("onboarding.loading")}</p> : <>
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
                    saveSharedSettings({ forceManualOcrAllProfiles: event.target.checked });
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
                    saveSharedSettings({ ignoreActiveSceneForOcr: event.target.checked });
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
                {textHookShortcut}

                <div className="input-group">
                  <label htmlFor="agent-path-input" data-tip={t(TOOLTIPS.agentPath)}>
                    {t("launcher.shared.agentPath")}
                  </label>
                  <input
                    id="agent-path-input"
                    type="text"
                    data-tip={t(TOOLTIPS.agentPath)}
                    value={sharedSettings.agentPath}
                    onChange={event => editSharedSettings({ agentPath: event.target.value })}
                    onBlur={event => saveSharedSettings({ agentPath: event.target.value.trim() })}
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
                    onChange={event => editSharedSettings({ agentScriptsPath: event.target.value })}
                    onBlur={event => saveSharedSettings({ agentScriptsPath: event.target.value.trim() })}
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
                    onChange={event => editSharedSettings({ textractorPath64: event.target.value })}
                    onBlur={event => saveSharedSettings({ textractorPath64: event.target.value.trim() })}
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
                    onChange={event => editSharedSettings({ textractorPath32: event.target.value })}
                    onBlur={event => saveSharedSettings({ textractorPath32: event.target.value.trim() })}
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
                    onChange={event => editSharedSettings({ lunaTranslatorPath: event.target.value })}
                    onBlur={event => saveSharedSettings({ lunaTranslatorPath: event.target.value.trim() })}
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
                      saveSharedSettings({ launchAgentMinimized: event.target.checked });
                    }}
                  />
                </div>

              </div>
          </section>
          </>}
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
