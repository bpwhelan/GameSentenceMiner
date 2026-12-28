import type { CaptureWindow } from '../../../shared/capture';
import type { ControlledTab } from '../../../shared/desktopTabs';

/** Which stats experience the Stats tab opens with. */
export type StatsView = "native" | "webapp";

export interface ObsScene {
  name: string;
  id: string;
  windowMatch?: {
    kind: "window";
    title?: string;
    app?: string;
    window_class?: string;
    priority: "title" | "executable" | "class";
  };
}

export type ObsCaptureMode = "window_capture" | "game_capture";
export type ObsSetupTargetKind = "window" | "capture_card" | "monitor" | "wayland_pipewire";

export interface ObsWindow {
  captureSource?: CaptureWindow;
  title: string;
  value: string;
  /** Cleaned game name parsed from the raw window title, used as the default scene name. */
  suggestedSceneName?: string;
  lastFocusedAt?: number;
  targetKind?: ObsSetupTargetKind;
  captureValues?: Partial<Record<ObsCaptureMode, string>>;
  captureMode?: ObsCaptureMode;
  videoDeviceId?: string;
  audioDeviceId?: string;
  wasapiInputDeviceId?: string;
  monitorId?: string;
  pipewireInputKind?:
    | "pipewire-desktop-capture-source"
    | "pipewire-window-capture-source"
    | "pipewire-screen-capture-source";
}

export type HookableGameType = "steam" | "yuzu" | "vn" | "none";

export interface LaunchableGame {
  name: string;
  id: string;
  type: HookableGameType;
  isHeader?: boolean;
  scene?: ObsScene;
  agentDelay?: number;
}

export interface OCRGameConfig {
  scene: ObsScene;
  configPath: string;
}

export interface FrontPageState {
  agentEnabled?: boolean;
  ocrEnabled?: boolean;
  selectedGame?: LaunchableGame;
  launchableGames?: LaunchableGame[];
}

export type SceneTextHookMode = "none" | "agent" | "textractor" | "luna";
export type SceneOcrMode = "none" | "auto" | "manual";

export interface SceneLaunchProfile {
  sceneId?: string;
  sceneName: string;
  textHookMode: SceneTextHookMode;
  ocrMode: SceneOcrMode;
  launchOverlay: boolean;
  agentScriptPath: string;
  launchDelaySeconds: number;
  gameExecutablePath?: string;
}

export interface GameSettings {
  agentPath: string;
  agentScriptsPath: string;
  textractorPath64: string;
  textractorPath32: string;
  lunaTranslatorPath: string;
  launchAgentMinimized: boolean;
  launchTextractorMinimized: boolean;
  launchLunaTranslatorMinimized: boolean;
  forceManualOcrAllProfiles: boolean;
  ignoreActiveSceneForOcr: boolean;
  sceneProfiles: SceneLaunchProfile[];
}

export type WindowCloseAction = "ask" | "tray" | "quit";

export interface AppSettings {
  autoUpdateGSMApp: boolean;
  pullPreReleases: boolean;
  iconStyle: string;
  startConsoleMinimized: boolean;
  customPythonPackage: string;
  runOverlayOnStartup: boolean;
  runOverlayWithActiveGame: boolean;
  windowCloseAction: WindowCloseAction;
  quitOnWindowClose: boolean;
  textCaptureWizardEnabled: boolean;
  visibleTabs: ControlledTab[];
  statsEndpoint: string;
  statsView?: StatsView;
  databaseBackupEnabled: boolean;
  databaseBackupDirectory: string;
  databaseBackupRetentionCount: number;
  singlePort: number;
  locale: string;
  theme: string;
  showTitlebarThemeButton: boolean;
  seasonalEffectsDisabled: boolean;
}

export interface GsmStatus {
  ready: boolean;
  status: string;
  websockets_connected: Record<string, string>;
  obs_connected: boolean;
  anki_connected: boolean;
  anki_beacon_connected?: boolean;
  last_line_received?: string;
  words_being_processed?: string | string[];
  clipboard_enabled: boolean;
  clipboard_state?: "disabled" | "listening" | "paused";
}

export interface LaunchResponse {
  status: string;
  message: string;
}

export interface UpdateTargetStatus {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  checkedAt: string | null;
  error: string | null;
  checking: boolean;
  downloading?: boolean;
  downloaded?: boolean;
  downloadedVersion?: string | null;
  downloadProgress?: number | null;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  installing?: boolean;
  channel?: "latest" | "beta";
  preview?: boolean;
}

export interface UpdateStatusSnapshot {
  backend: UpdateTargetStatus;
  app: UpdateTargetStatus;
  anyUpdateInProgress: boolean;
}
