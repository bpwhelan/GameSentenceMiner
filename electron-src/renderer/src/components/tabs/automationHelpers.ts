import type { GameLaunchOptions } from "../../../../shared/game_launcher";
import type { WindowSceneSwitcherRule } from "../../../../shared/window_scene_switcher";
import type {
  GameSettings,
  ObsScene,
  SceneLaunchProfile,
  SceneOcrMode,
  SceneTextHookMode,
} from "../../types/models";

export type SharedAutomationSettings = Pick<
  GameSettings,
  "agentScriptsPath" | "forceManualOcrAllProfiles" | "ignoreActiveSceneForOcr"
>;

export interface SavedHookProfileSummary {
  sceneId?: string;
  exeName: string;
  engine: string;
  autoHook: boolean;
  hookId?: string | null;
  hookFunction?: string | null;
  manualHookCode?: string | null;
  agentScriptPath?: string | null;
  flushDelayMs?: number;
  adaptiveFlushDelay?: boolean;
  copyToClipboard?: boolean;
  agentDetached?: boolean;
}

export interface GsmProfileMap {
  profiles: string[];
  currentProfile: string;
  profileScenes: Record<string, string[]>;
}

export const DEFAULT_SHARED_AUTOMATION: SharedAutomationSettings = {
  agentScriptsPath: "",
  forceManualOcrAllProfiles: false,
  ignoreActiveSceneForOcr: false,
};

export function isTextHookMode(value: unknown): value is SceneTextHookMode {
  return value === "none" || value === "agent" || value === "textractor" || value === "luna";
}

export function isOcrMode(value: unknown): value is SceneOcrMode {
  return value === "none" || value === "auto" || value === "manual";
}

export function normalizeLaunchDelaySeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(60, value));
  return Math.round(clamped * 10) / 10;
}

export function toObsScene(value: unknown): ObsScene | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const scene = value as Partial<ObsScene>;
  if (typeof scene.id !== "string" || !scene.id || typeof scene.name !== "string" || !scene.name) {
    return null;
  }
  return { id: scene.id, name: scene.name, windowMatch: scene.windowMatch };
}

export function toObsScenes(value: unknown): ObsScene[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => toObsScene(entry))
    .filter((scene): scene is ObsScene => scene !== null);
}

export function normalizeSceneProfile(
  value: Partial<SceneLaunchProfile> | null | undefined,
  scene: ObsScene,
): SceneLaunchProfile {
  return {
    sceneId: scene.id,
    sceneName: scene.name,
    textHookMode: isTextHookMode(value?.textHookMode) ? value.textHookMode : "none",
    ocrMode: isOcrMode(value?.ocrMode) ? value.ocrMode : "none",
    launchOverlay: Boolean(value?.launchOverlay),
    agentScriptPath: typeof value?.agentScriptPath === "string" ? value.agentScriptPath : "",
    launchDelaySeconds: normalizeLaunchDelaySeconds(value?.launchDelaySeconds),
    gameExecutablePath:
      typeof value?.gameExecutablePath === "string" && value.gameExecutablePath.trim()
        ? value.gameExecutablePath.trim()
        : undefined,
  };
}

export function normalizeSharedAutomation(
  value: Partial<GameSettings> | null | undefined,
): SharedAutomationSettings {
  return {
    agentScriptsPath: typeof value?.agentScriptsPath === "string" ? value.agentScriptsPath : "",
    forceManualOcrAllProfiles: Boolean(value?.forceManualOcrAllProfiles),
    ignoreActiveSceneForOcr: Boolean(value?.ignoreActiveSceneForOcr),
  };
}

export function basenameFromPath(path: string | null | undefined): string {
  if (!path) return "";
  const trimmed = path.trim().replace(/^"+|"+$/g, "");
  if (!trimmed) return "";
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] ?? "";
}

export function findSceneLaunchProfile(
  profiles: readonly SceneLaunchProfile[],
  scene: ObsScene,
): SceneLaunchProfile | undefined {
  const byId = profiles.find((p) => p.sceneId && p.sceneId === scene.id);
  if (byId) return byId;
  const exact = profiles.find((p) => p.sceneName === scene.name);
  if (exact) return exact;
  const lower = scene.name.toLowerCase();
  return profiles.find((p) => p.sceneName.toLowerCase() === lower);
}

export function upsertSceneProfileInList(
  profiles: readonly SceneLaunchProfile[],
  updated: SceneLaunchProfile,
): SceneLaunchProfile[] {
  const index = profiles.findIndex((p) =>
    (updated.sceneId && p.sceneId === updated.sceneId) ||
    p.sceneName.toLowerCase() === updated.sceneName.toLowerCase(),
  );
  if (index === -1) return [...profiles, updated];
  const next = profiles.slice();
  next[index] = updated;
  return next;
}

export function normalizeHookProfilesMap(raw: unknown): Record<string, SavedHookProfileSummary> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, SavedHookProfileSummary> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const rec = value as Record<string, unknown>;
    const exeName = typeof rec.exeName === "string" ? rec.exeName.trim() : "";
    const engine = typeof rec.engine === "string" ? rec.engine.trim() : "";
    if (!exeName || !engine) continue;
    out[key.toLowerCase()] = {
      sceneId: typeof rec.sceneId === "string" && rec.sceneId.trim() ? rec.sceneId.trim() : undefined,
      exeName,
      engine,
      autoHook: rec.autoHook === true,
      hookId: typeof rec.hookId === "string" ? rec.hookId : null,
      hookFunction: typeof rec.hookFunction === "string" ? rec.hookFunction : null,
      manualHookCode: typeof rec.manualHookCode === "string" ? rec.manualHookCode : null,
      agentScriptPath: typeof rec.agentScriptPath === "string" ? rec.agentScriptPath : null,
      flushDelayMs: typeof rec.flushDelayMs === "number" ? rec.flushDelayMs : undefined,
      adaptiveFlushDelay: typeof rec.adaptiveFlushDelay === "boolean" ? rec.adaptiveFlushDelay : undefined,
      copyToClipboard: typeof rec.copyToClipboard === "boolean" ? rec.copyToClipboard : undefined,
      agentDetached: typeof rec.agentDetached === "boolean" ? rec.agentDetached : undefined,
    };
  }
  return out;
}

export function hookProfileHasTarget(profile: SavedHookProfileSummary | null | undefined): boolean {
  if (!profile) return false;
  if (profile.engine === "agent") {
    return Boolean(profile.agentScriptPath?.trim());
  }
  if (profile.engine === "luna" || profile.engine === "textractor") {
    return Boolean(
      profile.hookId?.trim() || profile.hookFunction?.trim() || profile.manualHookCode?.trim(),
    );
  }
  return false;
}

export function resolveHookProfileForScene(
  profiles: Record<string, SavedHookProfileSummary>,
  scene: ObsScene,
  hints: {
    sceneProfile?: SceneLaunchProfile;
    launchOptions?: GameLaunchOptions;
    switcherRule?: WindowSceneSwitcherRule;
  },
): { profile: SavedHookProfileSummary; inherited: boolean } | null {
  const byScene = profiles[`scene:${scene.id.toLowerCase()}`];
  if (byScene) {
    return { profile: byScene, inherited: false };
  }
  const exeCandidates = [
    basenameFromPath(hints.launchOptions?.executablePath),
    basenameFromPath(hints.sceneProfile?.gameExecutablePath),
    basenameFromPath(hints.switcherRule?.executableName),
    basenameFromPath(scene.windowMatch?.app),
  ];
  for (const candidate of exeCandidates) {
    if (!candidate) continue;
    const matched = profiles[candidate.toLowerCase()];
    if (matched) {
      return { profile: matched, inherited: matched.sceneId !== scene.id };
    }
  }
  return null;
}

export function hasConfiguredLaunch(options: GameLaunchOptions | undefined): boolean {
  if (!options) return false;
  if (!options.executablePath.trim()) return false;
  if (options.mode === "yuzu") {
    return Boolean(options.romPath.trim());
  }
  return true;
}

export function findMiningProfileForScene(
  map: GsmProfileMap | null,
  sceneName: string,
): string | null {
  if (!map) return null;
  for (const name of map.profiles) {
    if (map.profileScenes[name]?.includes(sceneName)) {
      return name;
    }
  }
  return null;
}

export function hookEngineLabelKey(engine: string): string {
  if (engine === "agent") return "launcher.scene.modeAgent";
  if (engine === "textractor") return "launcher.scene.modeTextractor";
  if (engine === "luna") return "launcher.scene.modeLuna";
  return "launcher.scene.modeNone";
}
