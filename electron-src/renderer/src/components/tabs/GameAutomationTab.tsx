import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildAgentScriptCandidateList,
  type AgentScriptCandidate,
} from "../../../../shared/agent_scripts";
import { DOCS_URLS } from "../../../../shared/docs";
import { normalizeGameLaunchOptions, type GameLaunchOptions } from "../../../../shared/game_launcher";
import type { WindowSceneSwitcherRule } from "../../../../shared/window_scene_switcher";
import { useTranslation } from "../../i18n";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { isSavedGame } from "../../lib/readerLibrary";
import { useActiveScene } from "../../lib/useActiveScene";
import { retainEqual, startVisiblePolling } from "../../lib/visiblePolling";
import type { GameSettings, ObsScene, SceneLaunchProfile } from "../../types/models";
import { AgentScriptDisplay } from "../AgentScriptDisplay";
import { AgentScriptSearchDialog } from "../AgentScriptSearchDialog";
import { GameBackgroundSettings } from "../GameBackgroundSettings";
import { SceneSwitcherSettings } from "../SceneSwitcherSettings";
import { WorkspaceIcon, WorkspaceNavigation } from "../Workspace";
import { AutomationGameList } from "./AutomationGameList";
import {
  basenameFromPath,
  DEFAULT_SHARED_AUTOMATION,
  findMiningProfileForScene,
  findSceneLaunchProfile,
  hookEngineLabelKey,
  hookProfileHasTarget,
  normalizeHookProfilesMap,
  normalizeLaunchDelaySeconds,
  normalizeSceneProfile,
  normalizeSharedAutomation,
  resolveHookProfileForScene,
  toObsScenes,
  upsertSceneProfileInList,
  type GsmProfileMap,
  type SavedHookProfileSummary,
  type SharedAutomationSettings,
} from "./automationHelpers";
import { AutomationLaunchEditor } from "./AutomationLaunchEditor";
import { OverlayStartupOptions, useOverlayStartupOptions } from "./OverlayStartupOptions";
import { useAutomationEditor } from "./useAutomationEditor";
import "./GameAutomationTab.css";

interface GameAutomationTabProps {
  onChooseGame?: () => void;
  onAddGame?: () => void;
  onOpenGameInReader?: (scene: ObsScene) => void;
  onOpenTextHook?: () => void;
  onOpenOcr?: () => void;
  active: boolean;
}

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

interface AllSwitcherRulesResponse {
  supported?: boolean;
  collectionName?: string;
  migrationReady?: boolean;
  rules?: WindowSceneSwitcherRule[];
}

const TOOLTIPS = {
  forceManualOcrAllProfiles: "launcher.tooltips.forceManualOcrAllProfiles",
  ignoreActiveSceneForOcr: "launcher.tooltips.ignoreActiveSceneForOcr",
  launchOverlay: "launcher.tooltips.launchOverlay",
  launchDelay: "launcher.tooltips.launchDelay",
  agentScriptsPath: "launcher.tooltips.agentScriptsPath",
  candidatePicker: "launcher.tooltips.candidatePicker",
} as const;

function gameSource(scene: ObsScene) {
  return {
    async load() {
      const settings = await invokeIpc<Partial<SceneLaunchProfile> | null>(
        "settings.getSceneLaunchProfile",
        scene,
      );
      return normalizeSceneProfile(settings, scene);
    },
    write: (changes: Partial<SceneLaunchProfile>) =>
      invokeIpc<{ success: boolean }>("settings.saveSceneLaunchProfile", { scene, ...changes }),
  };
}

function formatCandidateReasonKey(reason?: string): string {
  if (reason === "matched_explicit_id") return "launcher.scriptPicker.explicitId";
  if (reason === "matched_title_id") return "launcher.scriptPicker.titleId";
  if (reason === "matched_name") return "launcher.scriptPicker.nameMatch";
  if (reason === "matched_fuzzy_name") return "launcher.scriptPicker.fuzzyMatch";
  return "launcher.scriptPicker.possibleMatch";
}

function formatCandidateConfidencePercent(score?: number): string | null {
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  const confidence = Math.max(0, Math.min(1, 1 - score));
  return String(Math.round(confidence * 100));
}

function WindowMatchPriority({
  gameId,
  match,
  refresh,
}: {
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
      await invokeIpc("obs.native.setMatchPriority", {
        game: gameId,
        priority,
        previousMatch: match,
      });
    } catch (e) {
      setError(String(e));
    } finally {
      await refresh();
      setSaving(false);
    }
  }

  return (
    <div className="automation-window-match">
      <div className="automation-field-row">
        <label htmlFor="native-window-match">{t("nativeReplay.matchPriority")}</label>
        <select
          id="native-window-match"
          value={match.priority}
          disabled={saving || [match.title, match.app, match.window_class].filter(Boolean).length < 2}
          onChange={(event) => void changePriority(event.target.value)}
        >
          {match.title && <option value="title">{t("nativeReplay.matchTitle")}</option>}
          {match.app && <option value="executable">{t("nativeReplay.matchExecutable")}</option>}
          {match.window_class && <option value="class">{t("nativeReplay.matchClass")}</option>}
        </select>
      </div>
      {error && <p className="automation-error-text" role="alert">{error}</p>}
    </div>
  );
}

export function GameAutomationTab({
  active,
  onChooseGame,
  onAddGame,
  onOpenGameInReader,
  onOpenTextHook,
  onOpenOcr,
}: GameAutomationTabProps) {
  const t = useTranslation();
  const platform = window.gsmEnv?.platform ?? "win32";
  const isWindows = platform === "win32";
  const canTextHook = isWindows || platform === "linux";

  const [workspaceView, setWorkspaceView] = useState<"games" | "shared">("games");
  const [obsScenes, setObsScenes] = useState<ObsScene[]>([]);
  const [scenesLoaded, setScenesLoaded] = useState(false);
  const [scenesError, setScenesError] = useState(false);
  const [pinnedSceneId, setPinnedSceneId] = useState<string | null>(null);
  const [allSceneProfiles, setAllSceneProfiles] = useState<SceneLaunchProfile[]>([]);
  const [hookProfiles, setHookProfiles] = useState<Record<string, SavedHookProfileSummary>>({});
  const [switcherRules, setSwitcherRules] = useState<Record<string, WindowSceneSwitcherRule>>({});
  const [launchOptionsByScene, setLaunchOptionsByScene] = useState<Record<string, GameLaunchOptions>>({});
  const [gsmProfiles, setGsmProfiles] = useState<GsmProfileMap | null>(null);
  const [savingMiningProfile, setSavingMiningProfile] = useState(false);
  const [miningProfileError, setMiningProfileError] = useState("");
  const [savingHookAuto, setSavingHookAuto] = useState(false);
  const [hookAutoError, setHookAutoError] = useState("");
  const [switchingGame, setSwitchingGame] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [searchingAgentScripts, setSearchingAgentScripts] = useState(false);
  const [candidateDialog, setCandidateDialog] = useState<{
    sceneId: string;
    candidates: AgentScriptCandidate[];
    query: string;
  } | null>(null);

  const sceneListRevision = useRef(0);
  const metadataRevision = useRef(0);
  const activeScene = useActiveScene(active);

  const sharedSource = useMemo(
    () => ({
      async load() {
        const settings = await invokeIpc<Partial<GameSettings>>("settings.getGameSettings");
        if (!settings) throw new Error("Missing shared game settings");
        if (Array.isArray(settings.sceneProfiles)) {
          setAllSceneProfiles((current) =>
            retainEqual(
              current,
              settings.sceneProfiles!.filter(
                (item): item is SceneLaunchProfile => Boolean(item && typeof item.sceneName === "string"),
              ),
            ),
          );
        }
        return normalizeSharedAutomation(settings);
      },
      write: (changes: Partial<SharedAutomationSettings>) =>
        invokeIpc<{ success: boolean }>("settings.saveGameSettings", changes),
    }),
    [],
  );

  const shared = useAutomationEditor(active, sharedSource);
  const sharedSettings = shared.value ?? DEFAULT_SHARED_AUTOMATION;
  const { edit: editSharedSettings, save: saveSharedSettings } = shared;

  const savedGames = useMemo(() => {
    const list = obsScenes.filter(isSavedGame);
    if (activeScene && isSavedGame(activeScene) && !list.some((s) => s.id === activeScene.id)) {
      return [activeScene, ...list];
    }
    return list;
  }, [obsScenes, activeScene]);

  const selectedScene = useMemo(() => {
    if (pinnedSceneId) {
      const pinned = savedGames.find((s) => s.id === pinnedSceneId);
      if (pinned) return pinned;
    }
    if (activeScene && isSavedGame(activeScene)) {
      const match = savedGames.find((s) => s.id === activeScene.id);
      if (match) return match;
    }
    return savedGames[0] ?? null;
  }, [pinnedSceneId, savedGames, activeScene]);

  // Clear pin if the pinned game was removed from the library.
  useEffect(() => {
    if (pinnedSceneId && !savedGames.some((s) => s.id === pinnedSceneId)) {
      setPinnedSceneId(null);
    }
  }, [pinnedSceneId, savedGames]);

  const selectedSceneKeyId = selectedScene?.id ?? null;
  const selectedSceneKeyName = selectedScene?.name ?? null;
  const sceneEditorSource = useMemo(
    () =>
      selectedSceneKeyId && selectedSceneKeyName
        ? gameSource({ id: selectedSceneKeyId, name: selectedSceneKeyName })
        : null,
    [selectedSceneKeyId, selectedSceneKeyName],
  );
  const game = useAutomationEditor(active, sceneEditorSource);
  const sceneProfile = game.value;
  const editor = workspaceView === "games" ? game : shared;

  const overlayStartup = useOverlayStartupOptions(active);
  const overlayManaged = Boolean(
    overlayStartup.options?.runOverlayOnStartup || overlayStartup.options?.runOverlayWithActiveGame,
  );
  const isSelectedActive = Boolean(selectedScene && activeScene && selectedScene.id === activeScene.id);

  const patchSceneProfile = useCallback(
    (changes: Partial<SceneLaunchProfile>) => {
      game.save(changes);
      if (selectedScene && sceneProfile) {
        const nextProfile = { ...sceneProfile, ...changes, sceneId: selectedScene.id, sceneName: selectedScene.name };
        setAllSceneProfiles((current) => upsertSceneProfileInList(current, nextProfile));
      }
    },
    [game, selectedScene, sceneProfile],
  );

  const loadObsScenes = useCallback(async () => {
    const revision = ++sceneListRevision.current;
    try {
      const fetched = await invokeIpc<unknown>("obs.getScenes", { includeWindowMatch: true });
      if (revision !== sceneListRevision.current) return;
      const nextScenes = toObsScenes(fetched);
      setObsScenes((current) => retainEqual(current, nextScenes));
      setScenesError(false);
    } catch (error) {
      console.error("Failed to fetch OBS scenes:", error);
      if (revision === sceneListRevision.current) {
        setScenesError(true);
      }
    } finally {
      if (revision === sceneListRevision.current) {
        setScenesLoaded(true);
      }
    }
  }, []);

  const loadSwitcherRules = useCallback(async () => {
    if (!isWindows) return;
    try {
      const response = await invokeIpc<AllSwitcherRulesResponse | null>("scene-switcher.getAllRules");
      if (!response || !Array.isArray(response.rules)) return;
      const next: Record<string, WindowSceneSwitcherRule> = {};
      for (const rule of response.rules) {
        if (rule && typeof rule.sceneUuid === "string" && rule.sceneUuid) {
          next[rule.sceneUuid] = rule;
        }
      }
      setSwitcherRules((current) => retainEqual(current, next));
    } catch {
      // Scene switcher may be unavailable when OBS is offline.
    }
  }, [isWindows]);

  const loadLaunchOptions = useCallback(async () => {
    if (!isWindows) return;
    try {
      const raw = await invokeIpc<Record<string, unknown> | null>("game-launcher.getAllOptions");
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      const next: Record<string, GameLaunchOptions> = {};
      for (const [id, entry] of Object.entries(raw)) {
        if (entry && typeof entry === "object") {
          next[id] = normalizeGameLaunchOptions(entry);
        }
      }
      setLaunchOptionsByScene((current) => retainEqual(current, next));
    } catch {
      // Keep previous launch badges if unavailable.
    }
  }, [isWindows]);

  const loadHookProfiles = useCallback(async () => {
    if (!canTextHook) return;
    try {
      const raw = await invokeIpc<unknown>("texthook.getAllProfiles");
      const next = normalizeHookProfilesMap(raw);
      setHookProfiles((current) => retainEqual(current, next));
    } catch {
      // TextHook profiles stay best-effort for hub badges.
    }
  }, [canTextHook]);

  const loadGsmProfiles = useCallback(async () => {
    try {
      const result = await invokeIpc<GsmProfileMap | null>("settings.listGSMProfiles");
      if (result && Array.isArray(result.profiles)) {
        setGsmProfiles((current) => retainEqual(current, result));
      }
    } catch {
      // Mining profile list is optional when settings service is unavailable.
    }
  }, []);

  const loadSceneProfilesSnapshot = useCallback(async () => {
    try {
      const settings = await invokeIpc<Partial<GameSettings> | null>("settings.getGameSettings");
      if (Array.isArray(settings?.sceneProfiles)) {
        const list = settings.sceneProfiles.filter(
          (item): item is SceneLaunchProfile => Boolean(item && typeof item.sceneName === "string"),
        );
        setAllSceneProfiles((current) => retainEqual(current, list));
      }
    } catch {
      // Shared editor surfaces load failures cleanly.
    }
  }, []);

  const refreshHub = useCallback(async () => {
    const rev = ++metadataRevision.current;
    await Promise.all([
      loadObsScenes(),
      loadSceneProfilesSnapshot(),
      loadHookProfiles(),
      loadSwitcherRules(),
      loadLaunchOptions(),
      loadGsmProfiles(),
    ]);
    if (rev !== metadataRevision.current) return;
  }, [
    loadObsScenes,
    loadSceneProfilesSnapshot,
    loadHookProfiles,
    loadSwitcherRules,
    loadLaunchOptions,
    loadGsmProfiles,
  ]);

  useEffect(() => {
    if (!active) return;
    const stopPolling = startVisiblePolling(refreshHub, 5000);
    const offSwitcher = onIpc("scene-switcher.stateChanged", () => {
      void loadSwitcherRules();
    });
    const offLaunch = onIpc("game-launcher.changed", () => {
      void loadLaunchOptions();
    });
    const offMining = onIpc("settings.mining.changed", () => {
      void loadGsmProfiles();
    });
    return () => {
      stopPolling();
      offSwitcher();
      offLaunch();
      offMining();
    };
  }, [active, refreshHub, loadSwitcherRules, loadLaunchOptions, loadGsmProfiles]);

  useEffect(() => {
    setCandidateDialog(null);
    setStatusMessage("");
    setHookAutoError("");
    setMiningProfileError("");
    setSwitchError("");
  }, [selectedScene?.id]);

  const openDocumentation = useCallback(async () => {
    try {
      const response = await invokeIpc<{ success?: boolean; error?: string }>("docs.openWindow", {
        url: DOCS_URLS.autolauncher,
      });
      if (response?.success) return;
      setStatusMessage(response?.error ?? t("launcher.status.failedOpenDocs"));
    } catch (error) {
      console.error("Failed to open documentation:", error);
      setStatusMessage(t("launcher.status.failedOpenDocs"));
    }
  }, [t]);

  const handleSelectGame = useCallback(
    (scene: ObsScene) => {
      if (activeScene && scene.id === activeScene.id) {
        setPinnedSceneId(null);
      } else {
        setPinnedSceneId(scene.id);
      }
    },
    [activeScene],
  );

  const handleSwitchActiveGame = useCallback(async () => {
    if (!selectedScene || switchingGame) return;
    setSwitchingGame(true);
    setSwitchError("");
    try {
      await invokeIpc("obs.switchScene.id", selectedScene.id);
      setPinnedSceneId(null);
    } catch {
      setSwitchError(t("launcher.hub.switchFailed", { game: selectedScene.name }));
    } finally {
      setSwitchingGame(false);
    }
  }, [selectedScene, switchingGame, t]);

  const handleLaunchOptionsSaved = useCallback((sceneId: string, saved: GameLaunchOptions) => {
    setLaunchOptionsByScene((current) => ({ ...current, [sceneId]: saved }));
  }, []);

  const pickAgentScriptsFolder = useCallback(async () => {
    try {
      const result = await invokeIpc<{ status?: string; path?: string }>(
        "settings.selectAgentScriptsPath",
      );
      if (result?.status !== "success" || typeof result.path !== "string") return;
      editSharedSettings({ agentScriptsPath: result.path.trim() });
      setStatusMessage(t("launcher.status.updatedPath"));
    } catch {
      setStatusMessage(t("launcher.status.pathError"));
    }
  }, [editSharedSettings, t]);

  const pickSceneAgentScript = useCallback(async () => {
    if (!selectedScene || !sceneProfile) return;
    try {
      const result = await invokeIpc<{ status?: string; path?: string }>(
        "settings.selectAgentScriptPath",
        { path: sceneProfile.agentScriptPath || sharedSettings.agentScriptsPath },
      );
      if (result?.status === "success" && typeof result.path === "string") {
        patchSceneProfile({ agentScriptPath: result.path });
      }
    } catch {
      setStatusMessage(t("launcher.status.pathError"));
    }
  }, [selectedScene, patchSceneProfile, sceneProfile, sharedSettings.agentScriptsPath, t]);

  const openSceneAgentScriptSearchDialog = useCallback(async () => {
    if (!selectedScene || !sceneProfile || searchingAgentScripts) return;
    setSearchingAgentScripts(true);
    try {
      const fallbackPath =
        sharedSettings.agentScriptsPath.trim() || sceneProfile.agentScriptPath.trim();
      const [resolvedSettled, listSettled] = await Promise.allSettled([
        invokeIpc<ResolveAgentScriptResponse>("settings.resolveAgentScriptForScene", {
          scene: selectedScene,
        }),
        invokeIpc<ListAgentScriptsResponse>("settings.listAgentScripts", {
          path: fallbackPath,
        }),
      ]);

      const resolved = resolvedSettled.status === "fulfilled" ? resolvedSettled.value : null;
      if (listSettled.status !== "fulfilled") {
        setStatusMessage(t("launcher.status.failedListScripts", { scene: selectedScene.name }));
        return;
      }

      const listedScripts = Array.isArray(listSettled.value?.scripts)
        ? listSettled.value.scripts.filter(
            (scriptPath): scriptPath is string =>
              typeof scriptPath === "string" && scriptPath.trim().length > 0,
          )
        : [];

      if (listedScripts.length === 0) {
        setStatusMessage(
          listSettled.value?.message ??
            t("launcher.status.noScriptsFound", { scene: selectedScene.name }),
        );
        return;
      }

      const resolvedCandidates = Array.isArray(resolved?.candidates)
        ? resolved.candidates.filter(
            (candidate): candidate is AgentScriptCandidate =>
              Boolean(candidate && typeof candidate.path === "string" && candidate.path.trim()),
          )
        : [];

      const configuredScriptPath = sceneProfile.agentScriptPath.trim();
      const mergedCandidates = buildAgentScriptCandidateList({
        searchContext: {
          sceneName: selectedScene.name,
          windowTitle: resolved?.windowTitle,
          processName: resolved?.processName,
        },
        scripts: listedScripts,
        resolvedCandidates,
        resolvedPath:
          configuredScriptPath ||
          (resolved?.status === "success" &&
          typeof resolved.path === "string" &&
          resolved.path.trim()
            ? resolved.path
            : null),
        resolvedReason: configuredScriptPath ? "matched_explicit_path" : resolved?.reason,
        resolvedScore: configuredScriptPath ? 0 : undefined,
      });

      setCandidateDialog({
        sceneId: selectedScene.id,
        query: "",
        candidates: mergedCandidates,
      });
    } finally {
      setSearchingAgentScripts(false);
    }
  }, [selectedScene, sceneProfile, searchingAgentScripts, sharedSettings.agentScriptsPath, t]);

  const pickCandidateScript = useCallback(
    (candidatePath: string) => {
      if (!selectedScene || !candidatePath.trim()) return;
      patchSceneProfile({ agentScriptPath: candidatePath.trim() });
      setCandidateDialog(null);
    },
    [selectedScene, patchSceneProfile],
  );

  // Derived metadata for the selected game
  const selectedHookMatch = useMemo(() => {
    if (!selectedScene || !canTextHook) return null;
    return resolveHookProfileForScene(hookProfiles, selectedScene, {
      sceneProfile: sceneProfile ?? findSceneLaunchProfile(allSceneProfiles, selectedScene),
      launchOptions: launchOptionsByScene[selectedScene.id],
      switcherRule: switcherRules[selectedScene.id],
    });
  }, [
    selectedScene,
    canTextHook,
    hookProfiles,
    sceneProfile,
    allSceneProfiles,
    launchOptionsByScene,
    switcherRules,
  ]);

  const toggleIntegratedAutoHook = useCallback(
    async (enabled: boolean) => {
      if (!selectedScene || !selectedHookMatch || savingHookAuto) return;
      setSavingHookAuto(true);
      setHookAutoError("");
      const { profile, inherited } = selectedHookMatch;
      try {
        const result = await invokeIpc<{ success?: boolean; profile?: SavedHookProfileSummary }>(
          "texthook.saveProfile",
          {
            ...(inherited ? profile : {}),
            exeName: profile.exeName,
            sceneId: selectedScene.id,
            autoHook: enabled,
          },
        );
        if (!result?.success) {
          setHookAutoError(t("launcher.status.saveFailed"));
          return;
        }
        const updated: SavedHookProfileSummary = result.profile ?? {
          ...profile,
          sceneId: selectedScene.id,
          autoHook: enabled,
        };
        setHookProfiles((current) => ({
          ...current,
          [`scene:${selectedScene.id.toLowerCase()}`]: updated,
        }));
      } catch {
        setHookAutoError(t("launcher.status.saveFailed"));
      } finally {
        setSavingHookAuto(false);
      }
    },
    [selectedScene, selectedHookMatch, savingHookAuto, t],
  );

  const assignMiningProfile = useCallback(
    async (profileName: string) => {
      if (!selectedScene || savingMiningProfile) return;
      setSavingMiningProfile(true);
      setMiningProfileError("");
      try {
        await invokeIpc("settings.relateSceneToProfile", {
          sceneName: selectedScene.name,
          profileName,
          createNew: false,
        });
        await loadGsmProfiles();
      } catch {
        setMiningProfileError(t("launcher.status.saveFailed"));
      } finally {
        setSavingMiningProfile(false);
      }
    },
    [selectedScene, savingMiningProfile, loadGsmProfiles, t],
  );

  const selectedHookProfile = selectedHookMatch?.profile ?? null;
  const selectedHookHasTarget = hookProfileHasTarget(selectedHookProfile);
  const selectedAutoHookActive = Boolean(selectedHookProfile?.autoHook && selectedHookHasTarget);
  const selectedLegacyHookActive = Boolean(
    canTextHook && !selectedAutoHookActive && sceneProfile && sceneProfile.textHookMode !== "none",
  );
  const showInlineAttachDelay = canTextHook && (selectedAutoHookActive || selectedLegacyHookActive);
  const dualCaptureWarning = Boolean(
    sceneProfile?.ocrMode === "auto" && (selectedAutoHookActive || selectedLegacyHookActive),
  );
  const selectedMiningProfile = selectedScene
    ? findMiningProfileForScene(gsmProfiles, selectedScene.name)
    : null;
  const selectedExeHint = selectedScene
    ? basenameFromPath(launchOptionsByScene[selectedScene.id]?.executablePath) ||
      selectedHookProfile?.exeName ||
      basenameFromPath(sceneProfile?.gameExecutablePath) ||
      switcherRules[selectedScene.id]?.executableName ||
      selectedScene.windowMatch?.app ||
      ""
    : "";

  const automatedGamesCount = useMemo(() => {
    let count = 0;
    for (const scene of savedGames) {
      const profile = findSceneLaunchProfile(allSceneProfiles, scene);
      const switcher = switcherRules[scene.id];
      const hook = canTextHook
        ? resolveHookProfileForScene(hookProfiles, scene, {
            sceneProfile: profile,
            launchOptions: launchOptionsByScene[scene.id],
            switcherRule: switcher,
          })
        : null;
      const hasAny =
        Boolean(profile && profile.ocrMode !== "none") ||
        Boolean(!overlayManaged && profile?.launchOverlay) ||
        Boolean(hook?.profile.autoHook && hookProfileHasTarget(hook.profile)) ||
        Boolean(canTextHook && profile && profile.textHookMode !== "none") ||
        Boolean(isWindows && switcher?.enabled);
      if (hasAny) count++;
    }
    return count;
  }, [savedGames, allSceneProfiles, switcherRules, hookProfiles, launchOptionsByScene, overlayManaged, isWindows, canTextHook]);

  const attachDelayControl = selectedScene && sceneProfile && (
    <div className="automation-field-row automation-delay-row">
      <label
        htmlFor={`scene-launch-delay-${selectedScene.id}`}
        data-tip={t(TOOLTIPS.launchDelay)}
      >
        {t("launcher.scene.launchDelay")}
      </label>
      <input
        id={`scene-launch-delay-${selectedScene.id}`}
        type="number"
        min={0}
        max={60}
        step={0.1}
        data-tip={t(TOOLTIPS.launchDelay)}
        key={`${selectedScene.id}-${sceneProfile.launchDelaySeconds}`}
        defaultValue={sceneProfile.launchDelaySeconds}
        onBlur={(event) => {
          const seconds = normalizeLaunchDelaySeconds(event.currentTarget.valueAsNumber);
          event.currentTarget.value = String(seconds);
          if (seconds !== sceneProfile.launchDelaySeconds) {
            patchSceneProfile({ launchDelaySeconds: seconds });
          }
        }}
      />
    </div>
  );

  const addGameAction = onAddGame ?? onChooseGame;

  return (
    <div className={`tab-panel ${active ? "active" : ""}`}>
      <div className="gsm-workspace automation-desk">
        <main className="ws-main">
          <header className="ws-page-header">
            <div className="automation-page-title">
              <h1>
                {t(workspaceView === "games" ? "launcher.title" : "launcher.workspace.sharedTitle")}
              </h1>
              {workspaceView === "games" && savedGames.length > 0 && (
                <p className="automation-page-summary">
                  {t("launcher.hub.summaryCount", {
                    total: String(savedGames.length),
                    automated: String(automatedGamesCount),
                  })}
                </p>
              )}
            </div>
            {editor.status === "saveFailed" ? (
              <div className="automation-retry" role="alert">
                {t("launcher.status.saveFailed")}
                <button type="button" className="secondary" onClick={editor.retry}>
                  {t("settings.workspace.retry")}
                </button>
              </div>
            ) : (
              <span role="status" className="ws-state automation-autosave">
                {editor.status === "saving" && t("settings.workspace.saving")}
                {editor.status === "saved" && (
                  <>
                    <WorkspaceIcon name="check" />
                    {t("launcher.status.saved")}
                  </>
                )}
                {editor.status === "ready" && t("launcher.workspace.autosave")}
              </span>
            )}
          </header>

          <div className="ws-section-bar">
            <WorkspaceNavigation
              prefix="automation"
              items={[
                { id: "games", label: t("launcher.hub.gamesTab") },
                { id: "shared", label: t("launcher.workspace.sharedTitle") },
              ]}
              value={workspaceView}
              onChange={setWorkspaceView}
              label={t("launcher.title")}
            />
            <div className="ws-header-actions automation-session">
              {addGameAction && (
                <button type="button" onClick={addGameAction}>
                  <WorkspaceIcon name="add" />
                  {t(onAddGame ? "home.workspace.addGame" : "home.workspace.chooseGame")}
                </button>
              )}
              <button type="button" onClick={() => void openDocumentation()}>
                {t("launcher.docsButton")}
                <WorkspaceIcon name="external" />
              </button>
            </div>
          </div>

          <div className="ws-pages">
            <section
              id="automation-view-games"
              className="ws-view automation-games-view"
              role="tabpanel"
              aria-labelledby="automation-nav-games"
              hidden={workspaceView !== "games"}
              tabIndex={0}
            >
              {!scenesLoaded && savedGames.length === 0 ? (
                <div className="automation-empty-state" role="status">
                  <p className="muted">{t("onboarding.loading")}</p>
                </div>
              ) : scenesError && savedGames.length === 0 ? (
                <div className="automation-empty-state" role="alert">
                  <h2>{t("home.workspace.libraryError")}</h2>
                  <p className="muted">{t("launcher.status.loadFailed")}</p>
                  <button type="button" className="ws-primary" onClick={() => void refreshHub()}>
                    {t("settings.workspace.retry")}
                  </button>
                </div>
              ) : savedGames.length === 0 ? (
                <div className="automation-empty-state">
                  <span className="automation-empty-icon">
                    <WorkspaceIcon name="play" />
                  </span>
                  <h2>{t("launcher.hub.emptyTitle")}</h2>
                  <p className="muted">{t("launcher.hub.emptyDescription")}</p>
                  <div className="automation-empty-actions">
                    {addGameAction && (
                      <button type="button" className="ws-primary" onClick={addGameAction}>
                        {t(onAddGame ? "home.workspace.addGame" : "home.workspace.chooseGame")}
                      </button>
                    )}
                    <button type="button" className="secondary" onClick={() => void refreshHub()}>
                      {t("launcher.scene.refresh")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="automation-hub">
                  <AutomationGameList
                    games={savedGames}
                    activeSceneId={activeScene?.id ?? null}
                    selectedSceneId={selectedScene?.id ?? null}
                    sceneProfiles={allSceneProfiles}
                    hookProfiles={hookProfiles}
                    switcherRules={switcherRules}
                    launchOptions={launchOptionsByScene}
                    overlayManaged={overlayManaged}
                    isWindows={isWindows}
                    canTextHook={canTextHook}
                    followingActive={pinnedSceneId === null}
                    onSelect={handleSelectGame}
                    onFollowActive={() => setPinnedSceneId(null)}
                    onRefresh={() => void refreshHub()}
                  />

                  <div className="automation-detail-pane">
                    {selectedScene ? (
                      <>
                        <header className="automation-detail-header">
                          <div className="automation-detail-identity">
                            <h2>{selectedScene.name}</h2>
                            <div className="automation-detail-meta">
                              {isSelectedActive ? (
                                <span className="automation-live-pill">
                                  <span className="automation-active-dot" aria-hidden="true" />
                                  {t("launcher.hub.activeGameStatus")}
                                </span>
                              ) : (
                                <span className="automation-meta-chip">
                                  {t("launcher.hub.inactiveGameStatus")}
                                </span>
                              )}
                              {selectedMiningProfile && (
                                <span className="automation-meta-chip">
                                  {t("launcher.hub.profileChip", { profile: selectedMiningProfile })}
                                </span>
                              )}
                              {selectedExeHint && (
                                <span className="automation-meta-chip automation-mono">
                                  {selectedExeHint}
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="automation-detail-actions">
                            {!isSelectedActive && (
                              <button
                                type="button"
                                className="secondary"
                                disabled={switchingGame}
                                onClick={() => void handleSwitchActiveGame()}
                              >
                                {t("launcher.hub.switchToGame")}
                              </button>
                            )}
                            {(onOpenGameInReader || onChooseGame) && (
                              <button
                                type="button"
                                className="secondary"
                                onClick={() =>
                                  onOpenGameInReader
                                    ? onOpenGameInReader(selectedScene)
                                    : onChooseGame?.()
                                }
                              >
                                {t("launcher.hub.openInReader")}
                                <WorkspaceIcon name="arrow" />
                              </button>
                            )}
                          </div>
                        </header>

                        {switchError && (
                          <p className="automation-inline-note automation-inline-note--error" role="alert">
                            {switchError}
                          </p>
                        )}

                        {game.status === "loadFailed" ? (
                          <section className="automation-card">
                            <div className="automation-retry" role="alert">
                              {t("launcher.status.loadFailed")}
                              <button type="button" className="secondary" onClick={game.retry}>
                                {t("settings.workspace.retry")}
                              </button>
                            </div>
                          </section>
                        ) : !sceneProfile || sceneProfile.sceneId !== selectedScene.id ? (
                          <section className="automation-card" role="status">
                            <p className="muted">{t("onboarding.loading")}</p>
                          </section>
                        ) : (
                          <div className="automation-pipeline">
                            {/* Stage 1: Automatic Startup (Capture, Overlay, Profile) */}
                            <section
                              className="automation-card"
                              aria-labelledby="automation-startup-heading"
                            >
                              <div className="automation-card-heading">
                                <h3 id="automation-startup-heading">
                                  {t("launcher.hub.sectionStartup")}
                                </h3>
                                <p className="muted">{t("launcher.hub.sectionStartupHint")}</p>
                              </div>

                              {canTextHook && (
                                <div className="automation-subblock">
                                  <div className="automation-subblock-header">
                                    <h4>{t("launcher.hub.hookHeading")}</h4>
                                    {onOpenTextHook && (
                                      <button
                                        type="button"
                                        className="secondary automation-compact-btn"
                                        onClick={onOpenTextHook}
                                      >
                                        {t(
                                          selectedHookProfile
                                            ? "launcher.hub.configureHook"
                                            : "launcher.hub.setupHook",
                                        )}
                                        <WorkspaceIcon name="arrow" />
                                      </button>
                                    )}
                                  </div>

                                  {selectedHookProfile ? (
                                    <div className="automation-hook-card">
                                      <div className="automation-hook-card__info">
                                        <div className="automation-hook-card__title">
                                          <span className="automation-badge automation-badge--accent">
                                            {t(hookEngineLabelKey(selectedHookProfile.engine))}
                                          </span>
                                          <span className="automation-mono">
                                            {selectedHookProfile.exeName}
                                          </span>
                                          {selectedHookMatch?.inherited && (
                                            <span className="automation-badge automation-badge--neutral">
                                              {t("launcher.hub.hookSharedByExe")}
                                            </span>
                                          )}
                                        </div>
                                        {selectedHookProfile.engine === "agent" &&
                                        selectedHookProfile.agentScriptPath ? (
                                          <div className="automation-hook-card__target">
                                            <AgentScriptDisplay
                                              scriptPath={selectedHookProfile.agentScriptPath}
                                              showPath={false}
                                            />
                                          </div>
                                        ) : selectedHookProfile.hookFunction ||
                                          selectedHookProfile.manualHookCode ? (
                                          <div className="automation-hook-card__target automation-mono">
                                            {selectedHookProfile.hookFunction ||
                                              selectedHookProfile.manualHookCode}
                                          </div>
                                        ) : (
                                          <p className="muted">{t("launcher.hub.hookNoTarget")}</p>
                                        )}
                                      </div>

                                      <div className="input-group automation-toggle-row">
                                        <label htmlFor={`scene-auto-hook-${selectedScene.id}`}>
                                          <strong>{t("launcher.hub.hookAutoAttach")}</strong>
                                          <span>{t("launcher.hub.hookAutoAttachHint")}</span>
                                        </label>
                                        <input
                                          id={`scene-auto-hook-${selectedScene.id}`}
                                          type="checkbox"
                                          checked={selectedHookProfile.autoHook}
                                          disabled={savingHookAuto || !selectedHookHasTarget}
                                          onChange={(event) =>
                                            void toggleIntegratedAutoHook(event.target.checked)
                                          }
                                        />
                                      </div>
                                      {hookAutoError && (
                                        <p className="automation-error-text" role="alert">
                                          {hookAutoError}
                                        </p>
                                      )}
                                    </div>
                                  ) : (
                                    <p className="muted">{t("launcher.hub.noSavedHook")}</p>
                                  )}

                                  {selectedLegacyHookActive && (
                                    <div className="automation-inline-note">
                                      {t("launcher.hub.legacyFallbackActive", {
                                        engine: t(hookEngineLabelKey(sceneProfile.textHookMode)),
                                      })}
                                    </div>
                                  )}

                                  {showInlineAttachDelay && attachDelayControl}
                                </div>
                              )}

                              <div className="automation-subblock">
                                <div className="automation-subblock-header">
                                  <h4 id="automation-ocr-heading">{t("launcher.scene.ocrMode")}</h4>
                                  {onOpenOcr && (
                                    <button
                                      type="button"
                                      className="secondary automation-compact-btn"
                                      onClick={onOpenOcr}
                                    >
                                      {t("launcher.hub.openOcr")}
                                      <WorkspaceIcon name="arrow" />
                                    </button>
                                  )}
                                </div>
                                <div
                                  className="launcher-mode-grid"
                                  role="radiogroup"
                                  aria-labelledby="automation-ocr-heading"
                                >
                                  <label className="launcher-mode-item">
                                    <input
                                      type="radio"
                                      name={`ocr-mode-${selectedScene.id}`}
                                      checked={sceneProfile.ocrMode === "none"}
                                      onChange={() => patchSceneProfile({ ocrMode: "none" })}
                                    />
                                    <span>
                                      <strong>{t("launcher.scene.ocrNone")}</strong>
                                      <small>{t("launcher.workspace.ocrNoneHint")}</small>
                                    </span>
                                  </label>
                                  <label className="launcher-mode-item">
                                    <input
                                      type="radio"
                                      name={`ocr-mode-${selectedScene.id}`}
                                      checked={sceneProfile.ocrMode === "auto"}
                                      onChange={() => patchSceneProfile({ ocrMode: "auto" })}
                                    />
                                    <span>
                                      <strong>{t("launcher.scene.ocrAuto")}</strong>
                                      <small>{t("launcher.workspace.ocrAutoHint")}</small>
                                    </span>
                                  </label>
                                  <label className="launcher-mode-item">
                                    <input
                                      type="radio"
                                      name={`ocr-mode-${selectedScene.id}`}
                                      checked={sceneProfile.ocrMode === "manual"}
                                      onChange={() => patchSceneProfile({ ocrMode: "manual" })}
                                    />
                                    <span>
                                      <strong>{t("launcher.scene.ocrManual")}</strong>
                                      <small>{t("launcher.workspace.ocrManualHint")}</small>
                                    </span>
                                  </label>
                                </div>
                                {dualCaptureWarning && (
                                  <p
                                    className="automation-inline-note automation-inline-note--warning"
                                    role="status"
                                  >
                                    {t("launcher.hub.dualCaptureWarning")}
                                  </p>
                                )}
                                {sharedSettings.forceManualOcrAllProfiles &&
                                  sceneProfile.ocrMode === "none" && (
                                    <p className="automation-inline-note">
                                      {t("launcher.hub.manualOcrOverrideActive")}
                                    </p>
                                  )}
                              </div>

                              <div className="automation-subblock automation-overlay">
                                <div className="input-group automation-toggle-row">
                                  <label
                                    htmlFor={`scene-launch-overlay-${selectedScene.id}`}
                                    data-tip={t(TOOLTIPS.launchOverlay, {
                                      mode: t("home.overlay.manual"),
                                    })}
                                  >
                                    <strong>{t("launcher.scene.launchOverlay")}</strong>
                                    <span>
                                      {overlayManaged
                                        ? t("launcher.workspace.overlayManaged", {
                                            mode: t("home.overlay.manual"),
                                          })
                                        : t("launcher.workspace.overlayHint")}
                                    </span>
                                  </label>
                                  <input
                                    id={`scene-launch-overlay-${selectedScene.id}`}
                                    type="checkbox"
                                    data-tip={t(TOOLTIPS.launchOverlay, {
                                      mode: t("home.overlay.manual"),
                                    })}
                                    checked={sceneProfile.launchOverlay}
                                    disabled={
                                      !overlayStartup.options ||
                                      overlayStartup.saving ||
                                      overlayManaged
                                    }
                                    onChange={(event) =>
                                      patchSceneProfile({ launchOverlay: event.target.checked })
                                    }
                                  />
                                </div>

                                {overlayStartup.error && !overlayStartup.options && (
                                  <div className="automation-retry" role="alert">
                                    {t("home.overlay.settingsError")}
                                    <button
                                      type="button"
                                      className="secondary"
                                      onClick={overlayStartup.retry}
                                    >
                                      {t("settings.workspace.retry")}
                                    </button>
                                  </div>
                                )}

                                {overlayManaged && (
                                  <button
                                    type="button"
                                    className="secondary automation-compact-btn"
                                    onClick={() => {
                                      setWorkspaceView("shared");
                                      document.getElementById("automation-nav-shared")?.focus();
                                    }}
                                  >
                                    {t("home.overlay.startupSettings")}
                                  </button>
                                )}
                              </div>

                              {gsmProfiles && gsmProfiles.profiles.length > 0 && (
                                <div className="automation-subblock">
                                  <div className="automation-field-row automation-profile-row">
                                    <label htmlFor={`scene-mining-profile-${selectedScene.id}`}>
                                      <strong>{t("home.obs.profileLabel")}</strong>
                                      <span>{t("launcher.hub.miningProfileHint")}</span>
                                    </label>
                                    <select
                                      id={`scene-mining-profile-${selectedScene.id}`}
                                      value={selectedMiningProfile ?? gsmProfiles.currentProfile ?? ""}
                                      disabled={savingMiningProfile}
                                      onChange={(event) =>
                                        void assignMiningProfile(event.target.value)
                                      }
                                    >
                                      {gsmProfiles.profiles.map((profileName) => (
                                        <option key={profileName} value={profileName}>
                                          {profileName}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                  {miningProfileError && (
                                    <p className="automation-error-text" role="alert">
                                      {miningProfileError}
                                    </p>
                                  )}
                                </div>
                              )}
                            </section>

                            {/* Stage 2: Window Detection & Auto-Switching */}
                            {(isWindows || selectedScene.windowMatch) && (
                              <section
                                className="automation-card"
                                aria-labelledby="automation-detection-heading"
                              >
                                <div className="automation-card-heading">
                                  <h3 id="automation-detection-heading">
                                    {t("launcher.hub.sectionDetection")}
                                  </h3>
                                  <p className="muted">
                                    {t("launcher.hub.sectionDetectionHint")}
                                  </p>
                                </div>
                                {isWindows && (
                                  <SceneSwitcherSettings
                                    key={`switcher-${selectedScene.id}`}
                                    scene={selectedScene}
                                  />
                                )}
                                {selectedScene.windowMatch && (
                                  <WindowMatchPriority
                                    key={selectedScene.id}
                                    gameId={selectedScene.id}
                                    match={selectedScene.windowMatch}
                                    refresh={loadObsScenes}
                                  />
                                )}
                              </section>
                            )}

                            {/* Stage 3: Game Launch (Windows) */}
                            {isWindows && (
                              <section
                                className="automation-card"
                                aria-label={t("gameLauncher.title")}
                              >
                                <AutomationLaunchEditor
                                  key={selectedScene.id}
                                  sceneId={selectedScene.id}
                                  active={active && workspaceView === "games"}
                                  onSaved={handleLaunchOptionsSaved}
                                />
                              </section>
                            )}

                            {/* Stage 4: Background Game Behavior (Windows) */}
                            {isWindows && (
                              <section
                                className="automation-card"
                                aria-label={t("gameBackground.title")}
                              >
                                {isSelectedActive ? (
                                  <GameBackgroundSettings
                                    key={selectedScene.id}
                                    sceneId={selectedScene.id}
                                    active={active && workspaceView === "games"}
                                  />
                                ) : (
                                  <div className="automation-inactive-bg">
                                    <div>
                                      <h3>{t("gameBackground.title")}</h3>
                                      <p className="muted">
                                        {t("launcher.hub.backgroundNeedsActive")}
                                      </p>
                                    </div>
                                    <button
                                      type="button"
                                      className="secondary"
                                      disabled={switchingGame}
                                      onClick={() => void handleSwitchActiveGame()}
                                    >
                                      {t("launcher.hub.switchToGame")}
                                    </button>
                                  </div>
                                )}
                              </section>
                            )}

                            {/* Stage 5: Advanced / Legacy Fallback (Collapsed by default) */}
                            {canTextHook && (
                              <details
                                key={`advanced-${selectedScene.id}`}
                                className="automation-card automation-advanced-card"
                              >
                                <summary className="automation-advanced-summary">
                                  <span>{t("launcher.hub.advancedTitle")}</span>
                                  {sceneProfile.textHookMode !== "none" && (
                                    <span className="automation-badge automation-badge--neutral">
                                      {t("launcher.hub.badgeLegacyHook", {
                                        engine: t(hookEngineLabelKey(sceneProfile.textHookMode)),
                                      })}
                                    </span>
                                  )}
                                </summary>
                                <div className="automation-advanced-body">
                                  {!showInlineAttachDelay && attachDelayControl}

                                  <div className="automation-subblock">
                                    <h4>{t("launcher.hub.legacyFallbackHeading")}</h4>
                                    <p className="muted">{t("launcher.hub.legacyFallbackHint")}</p>
                                    <div
                                      className="launcher-mode-grid automation-legacy-grid"
                                      role="radiogroup"
                                      aria-label={t("launcher.hub.legacyFallbackHeading")}
                                    >
                                      <label className="launcher-mode-item">
                                        <input
                                          type="radio"
                                          name={`text-hook-${selectedScene.id}`}
                                          checked={sceneProfile.textHookMode === "none"}
                                          onChange={() =>
                                            patchSceneProfile({ textHookMode: "none" })
                                          }
                                        />
                                        <span>{t("launcher.scene.modeNone")}</span>
                                      </label>
                                      <label className="launcher-mode-item">
                                        <input
                                          type="radio"
                                          name={`text-hook-${selectedScene.id}`}
                                          checked={sceneProfile.textHookMode === "agent"}
                                          onChange={() =>
                                            patchSceneProfile({ textHookMode: "agent" })
                                          }
                                        />
                                        <span>{t("launcher.scene.modeAgent")}</span>
                                      </label>
                                      <label className="launcher-mode-item">
                                        <input
                                          type="radio"
                                          name={`text-hook-${selectedScene.id}`}
                                          checked={sceneProfile.textHookMode === "textractor"}
                                          onChange={() =>
                                            patchSceneProfile({ textHookMode: "textractor" })
                                          }
                                        />
                                        <span>{t("launcher.scene.modeTextractor")}</span>
                                      </label>
                                      <label className="launcher-mode-item">
                                        <input
                                          type="radio"
                                          name={`text-hook-${selectedScene.id}`}
                                          checked={sceneProfile.textHookMode === "luna"}
                                          onChange={() =>
                                            patchSceneProfile({ textHookMode: "luna" })
                                          }
                                        />
                                        <span>{t("launcher.scene.modeLuna")}</span>
                                      </label>
                                    </div>

                                    {sceneProfile.textHookMode === "agent" && (
                                      <div className="automation-field-row">
                                        <label htmlFor={`scene-agent-script-${selectedScene.id}`}>
                                          {t("launcher.scene.agentScript")}
                                        </label>
                                        <div className="automation-input-inline">
                                          <input
                                            id={`scene-agent-script-${selectedScene.id}`}
                                            type="text"
                                            value={sceneProfile.agentScriptPath}
                                            onChange={(event) =>
                                              game.edit({ agentScriptPath: event.target.value })
                                            }
                                            onBlur={(event) =>
                                              patchSceneProfile({
                                                agentScriptPath: event.target.value.trim(),
                                              })
                                            }
                                          />
                                          <button
                                            type="button"
                                            className="secondary"
                                            disabled={searchingAgentScripts}
                                            onClick={() => void openSceneAgentScriptSearchDialog()}
                                          >
                                            {searchingAgentScripts
                                              ? t("texthook.agent.searching")
                                              : t("launcher.scene.search")}
                                          </button>
                                          <button
                                            type="button"
                                            className="secondary"
                                            onClick={() => void pickSceneAgentScript()}
                                          >
                                            {t("launcher.shared.browse")}
                                          </button>
                                        </div>
                                        <p className="muted">{t("launcher.scene.searchHint")}</p>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </details>
                            )}
                          </div>
                        )}
                      </>
                    ) : null}
                  </div>
                </div>
              )}
            </section>

            {/* Global Rules Tab */}
            <section
              id="automation-view-shared"
              className="ws-view automation-shared-view"
              role="tabpanel"
              aria-labelledby="automation-nav-shared"
              hidden={workspaceView !== "shared"}
              tabIndex={0}
            >
              <div className="automation-shared-content">
                <section className="automation-card">
                  <div className="automation-card-heading">
                    <h2>{t("home.overlay.startupSettings")}</h2>
                    <p className="muted">{t("launcher.hub.globalOverlayHint")}</p>
                  </div>
                  <OverlayStartupOptions state={overlayStartup} prefix="automation" />
                </section>

                {shared.status === "loadFailed" ? (
                  <section className="automation-card">
                    <div className="automation-retry" role="alert">
                      {t("launcher.status.loadFailed")}
                      <button type="button" className="secondary" onClick={shared.retry}>
                        {t("settings.workspace.retry")}
                      </button>
                    </div>
                  </section>
                ) : !shared.value ? (
                  <p role="status" className="muted">
                    {t("onboarding.loading")}
                  </p>
                ) : (
                  <>
                    <section className="automation-card automation-overrides">
                      <div className="automation-card-heading">
                        <h2>{t("launcher.hub.globalOcrTitle")}</h2>
                        <p className="muted">{t("launcher.workspace.sharedDescription")}</p>
                      </div>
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
                              saveSharedSettings({
                                forceManualOcrAllProfiles: event.target.checked,
                              });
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
                              saveSharedSettings({
                                ignoreActiveSceneForOcr: event.target.checked,
                              });
                            }}
                          />
                        </div>
                      </div>
                    </section>

                    {canTextHook && (
                      <details className="automation-card automation-advanced-card">
                        <summary className="automation-advanced-summary">
                          <span>{t("launcher.hub.advancedTitle")}</span>
                          {sharedSettings.agentScriptsPath.trim() && (
                            <span className="automation-badge automation-badge--accent">
                              {t("launcher.hub.customScriptsBadge")}
                            </span>
                          )}
                        </summary>
                        <div className="automation-advanced-body">
                          <div className="automation-field-row">
                            <label
                              htmlFor="agent-scripts-path-input"
                              data-tip={t(TOOLTIPS.agentScriptsPath)}
                            >
                              {t("launcher.shared.agentScriptsPath")}
                            </label>
                            <div className="automation-input-inline">
                              <input
                                id="agent-scripts-path-input"
                                type="text"
                                data-tip={t(TOOLTIPS.agentScriptsPath)}
                                placeholder={t("launcher.hub.agentScriptsManagedPlaceholder")}
                                value={sharedSettings.agentScriptsPath}
                                onChange={(event) =>
                                  editSharedSettings({ agentScriptsPath: event.target.value })
                                }
                                onBlur={(event) =>
                                  saveSharedSettings({
                                    agentScriptsPath: event.target.value.trim(),
                                  })
                                }
                              />
                              <button
                                type="button"
                                className="secondary"
                                onClick={() => void pickAgentScriptsFolder()}
                              >
                                {t("launcher.shared.browse")}
                              </button>
                              {sharedSettings.agentScriptsPath.trim() && (
                                <button
                                  type="button"
                                  className="secondary"
                                  onClick={() => saveSharedSettings({ agentScriptsPath: "" })}
                                >
                                  {t("launcher.hub.resetToDefault")}
                                </button>
                              )}
                            </div>
                            <p className="muted">{t("launcher.hub.agentScriptsManagedHint")}</p>
                          </div>
                        </div>
                      </details>
                    )}
                  </>
                )}
              </div>
            </section>
          </div>
          {statusMessage && (
            <p className="automation-status" role="status">
              {statusMessage}
            </p>
          )}
        </main>
      </div>

      {candidateDialog && selectedScene && candidateDialog.sceneId === selectedScene.id ? (
        <AgentScriptSearchDialog
          candidates={candidateDialog.candidates}
          query={candidateDialog.query}
          selectedPath={sceneProfile?.agentScriptPath}
          title={(filteredCount, totalCount) =>
            t("launcher.scriptPicker.title", {
              filtered: String(filteredCount),
              total: String(totalCount),
            })
          }
          titleTooltip={t(TOOLTIPS.candidatePicker)}
          closeLabel={t("launcher.scriptPicker.close")}
          searchPlaceholder={t("launcher.scriptPicker.searchPlaceholder")}
          noResultsLabel={t("launcher.scriptPicker.noResults")}
          onClose={() => setCandidateDialog(null)}
          onQueryChange={(query) => {
            setCandidateDialog((current) => (current ? { ...current, query } : current));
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
