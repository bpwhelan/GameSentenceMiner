import type { IpcBridge, IpcEventLike } from "../types/global";
import { DEFAULT_VISIBLE_TABS } from '../../../shared/desktopTabs';
import { initialOnboardingProgress, ONBOARDING_STEPS, type OnboardingProgress, type OnboardingStep } from '../../../shared/onboarding';
import { normalizeGameLaunchOptions } from '../../../shared/game_launcher';
import { normalizeNotificationPreferences, NOTIFICATION_TONES, isNotificationSound, synthesizeNotificationSound } from '../../../shared/notifications';

const DEV_PREVIEW_PARAMETER = "preview";
const PREVIEW_SCENE = { id: "agent-preview", name: "Agent Preview" };
const PREVIEW_OCR_TEXT = [
  "「大丈夫。きっと、うまくいくよ。」",
  "窓の向こうで、雨が静かに降っている。\nもう少しだけ、ここで待っていよう。",
  "「明日、またここで会おう。」"
];
const PREVIEW_HOOKS = [
  {
    id: "12",
    function: "Dialogue",
    preview: "今日は一緒に帰ろう。",
    samples: ["今日は一緒に帰ろう。"],
  },
  { id: "26", function: "Character name", preview: "葵", samples: ["葵"] },
  { id: "31", function: "File access", preview: "C:\\Game\\data\\scenario.bin", samples: [] },
];

type IpcListener = (event: IpcEventLike, ...args: unknown[]) => void;

export function getDevPreviewTab(): string | null {
  if (!import.meta.env.DEV) {
    return null;
  }
  return new URLSearchParams(window.location.search).get(DEV_PREVIEW_PARAMETER);
}

function previewInvokeResult(channel: string, args: unknown[] = []): unknown {
  const params = new URLSearchParams(window.location.search);
  const homePreview = getDevPreviewTab() === "home";
  const emptyHome = homePreview && params.get("homeState") === "empty";
  const offlineHome = homePreview && params.get("homeState") === "offline";
  const libraryHome = homePreview && params.get("homeState") === "library";
  const captureHome = homePreview && params.get("homeState") === "capture";
  const homeScenes = libraryHome
    ? Array.from({ length: 50 }, (_, index) => ({
        id: `preview-game-${index}`,
        name: `Saved Game ${String(index + 1).padStart(2, "0")}${index % 6 === 0 ? " — A Longer Game Title" : ""}`,
      }))
    : [PREVIEW_SCENE];
  switch (channel) {
    case "settings.getSettings":
      return {
        locale: params.get("locale") ?? "en",
        theme: params.get("theme") ?? "gsm-dark",
        showTitlebarThemeButton: params.get("showTitlebarThemeButton") !== "false",
        visibleTabs: DEFAULT_VISIBLE_TABS,
        runOverlayWithActiveGame: homePreview,
        isDev: true,
      };
    case "obs.getScenes":
      return emptyHome ? [] : homePreview ? homeScenes : [PREVIEW_SCENE];
    case "obs.getActiveScene":
      return emptyHome ? null : libraryHome ? homeScenes[39] : PREVIEW_SCENE;
    case "obs.getWindows":
      if (captureHome) return [
        ...["Recently played game", "Another game — a longer window title", "ゲームのウィンドウ", "Browser window", "Minimized game"].map((title, index) => ({
          title, value: `capture-preview-${index}`, targetKind: "window",
          lastFocusedAt: index < 2 ? Date.now() - index * 60_000 : undefined,
          captureValues: { window_capture: `${title}:Game:game.exe`, game_capture: `${title}:Game:game.exe` },
        })),
        { title: "Display 1 · 2560 × 1440", value: "preview-monitor", targetKind: "monitor", monitorId: "display-1" },
        { title: "USB Capture Card", value: "preview-card", targetKind: "capture_card", videoDeviceId: "preview-card" },
      ];
      return homePreview
        ? [{
            title: "Game Window",
            value: "preview-game",
            targetKind: "window",
            captureValues: {
              window_capture: "Game Window:Game:game.exe",
              game_capture: "Game Window:Game:game.exe",
            },
          }]
        : [];
    case "obs.getWindowPreviews":
      // A simple image fixture exercises sizing without capturing the developer's desktop.
      return captureHome ? [0, 1, 2].map(index => ({
        value: `capture-preview-${index}`,
        imageData: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="${["#18354b", "#3c2948", "#234339"][index]}"/><path d="M0 250L140 110L280 250L400 150L640 330V360H0Z" fill="#7897a0" opacity=".45"/><circle cx="490" cy="85" r="32" fill="#f3dba1"/><rect x="36" y="275" width="568" height="60" rx="5" fill="#15202a" opacity=".8"/><text x="60" y="313" font-family="sans-serif" font-size="22" fill="#e2eaf1">Game preview ${index + 1}</text></svg>`)}`,
      })) : [];
    case "settings.listGSMProfiles":
      return homePreview
        ? { profiles: ["Default", "Japanese"], profileScenes: { Japanese: [PREVIEW_SCENE.name] } }
        : null;
    case "obs.getSceneCaptureMode":
      return homePreview && !emptyHome ? "window_capture" : null;
    case "get_gsm_status":
      return homePreview ? {
        ready: !offlineHome,
        status: offlineHome ? "Not running" : "Running",
        obs_connected: !offlineHome,
        anki_connected: !offlineHome,
        anki_beacon_connected: !offlineHome && params.get("homeState") !== "beacon",
        clipboard_enabled: false,
        clipboard_state: "disabled",
        websockets_connected: offlineHome ? {} : { "ws://127.0.0.1:6677": "GSM OCR" },
        last_line_received: offlineHome ? undefined : new Date(Date.now() - 12000).toISOString(),
      } : null;
    case "settings.getGameSettings":
      return {};
    case "settings.saveGameSettings":
    case "settings.saveSceneLaunchProfile":
    case "scene-switcher.saveRule":
    case "scene-switcher.removeRule":
      return { success: true };
    case "scene-switcher.getState":
      return { migrationReady: true, rule: null };
    case "scene-switcher.getAllRules":
      return { supported: true, collectionName: "Default", migrationReady: true, rules: [] };
    case "ocr.getActiveOCRConfig":
      return {
        scene: PREVIEW_SCENE.id,
        coordinate_system: "percentage",
        window_geometry: { width: 1920, height: 1080 },
        rectangles: [
          { coordinates: [0.08, 0.7, 0.84, 0.24], is_excluded: false },
          { coordinates: [0.68, 0.15, 0.24, 0.4], is_excluded: false, is_secondary: true },
        ],
      };
    case "ocr.getActiveSceneSettings":
      return {};
    case "ocr.get-running-state":
      return { isRunning: false, mode: null, source: "preview" };
    case "ocr.get-ocr-config":
      return {
        advancedMode: false,
        gamepadHotkeysEnabled: false,
        language: "ja",
        manualOcrHotkey: "Ctrl+Shift+M",
        menuOcrHotkey: "Ctrl+Shift+G",
        areaSelectOcrHotkey: "Ctrl+Shift+A",
        wholeWindowOcrHotkey: "Ctrl+Shift+W",
        globalPauseHotkey: "Shift+A",
        manualOcrDelayMs: 200,
        scanRate_basic: 0.5,
      };
    case "texthook.getActiveCapture":
      return {
        sceneName: PREVIEW_SCENE.name,
        sceneId: PREVIEW_SCENE.id,
        exeName: "game.exe",
        pid: 1234,
        arch: "x64",
      };
    case "texthook.getSettings":
      return { maxBufferSize: 3000, targetLanguage: "ja" };
    case "texthook.getEngineStatus":
    case "texthook.checkEngineUpdates":
      return { installed: true, version: "Preview", automatic: true, phase: "idle" };
    case "texthook.builtInHookTargets":
      return [];
    case "settings.listAgentScripts":
      return { status: "success", scripts: ["C:\\GSM\\scripts\\PC - Agent Preview.js"] };
    case "settings.resolveAgentScriptForScene":
      return { status: "success", path: "C:\\GSM\\scripts\\PC - Agent Preview.js" };
    case "reader.history":
      if (!homePreview || emptyHome || params.get("homeState") === "empty-feed") {
        return { lines: [], hasMore: false, nextCursor: null };
      }
      return {
        hasMore: false,
        nextCursor: null,
        lines: [
          {
            id: "preview-hist-1",
            sessionId: "prev-session",
            scene: libraryHome ? homeScenes[39].name : PREVIEW_SCENE.name,
            source: "ocr",
            text: "夕暮れの校舎に、チャイムの音が静かに響いていた。",
            capturedAt: new Date(Date.now() - 3_600_000).toISOString(),
            timestamp: Date.now() - 3_600_000,
            rowid: 1,
          },
          {
            id: "preview-hist-2",
            sessionId: "prev-session",
            scene: libraryHome ? homeScenes[39].name : PREVIEW_SCENE.name,
            source: "ocr",
            text: "「ねえ、少しだけ遠回りして帰らない？」",
            capturedAt: new Date(Date.now() - 3_540_000).toISOString(),
            timestamp: Date.now() - 3_540_000,
            rowid: 2,
          },
          {
            id: "preview-line-1",
            sessionId: "preview-session",
            scene: libraryHome ? homeScenes[39].name : PREVIEW_SCENE.name,
            source: "ocr",
            text: "「大丈夫。きっと、うまくいくよ。」",
            translation: "It's okay. I'm sure everything will work out.",
            capturedAt: new Date(Date.now() - 180_000).toISOString(),
            timestamp: Date.now() - 180_000,
            rowid: 3,
          },
          {
            id: "preview-line-2",
            sessionId: "preview-session",
            scene: libraryHome ? homeScenes[39].name : PREVIEW_SCENE.name,
            source: "ocr",
            text: "窓の向こうで、雨が静かに降っている。\nもう少しだけ、ここで待っていよう。",
            capturedAt: new Date(Date.now() - 120_000).toISOString(),
            timestamp: Date.now() - 120_000,
            rowid: 4,
          },
          {
            id: "preview-line-3",
            sessionId: "preview-session",
            scene: libraryHome ? homeScenes[39].name : PREVIEW_SCENE.name,
            source: "ocr",
            text: "「明日、またここで会おう。」",
            capturedAt: new Date(Date.now() - 30_000).toISOString(),
            timestamp: Date.now() - 30_000,
            rowid: 5,
          },
        ],
      };
    case "reader.request":
      if (args[0] === "state") {
        const hasSession = homePreview && !emptyHome && params.get("homeState") !== "empty-feed";
        return {
          session_id: "preview-session",
          selected_ids: [],
          timed_out_ids: [],
          text_intake_paused: false,
          session_stats: hasSession
            ? {
                game_name: libraryHome ? homeScenes[39].name : PREVIEW_SCENE.name,
                session_active: true,
                session_start_time: Date.now() / 1000 - 754,
                last_line_time: Date.now() / 1000 - 30,
                values: {
                  total_characters: 1420,
                  chars_per_hour: 6780,
                  active_reading_time: 754,
                  raw_reading_time: 812,
                  cards_mined: 3,
                },
              }
            : null,
        };
      }
      return {};
    case "getOverlayStatus":
      return { isRunning: false };
    case "python.getPythonInfo":
      return {
        success: true,
        pythonVersion: "Python 3.13.7",
        pythonPath: "C:\\Users\\Preview\\AppData\\Roaming\\GameSentenceMiner\\python_venv\\Scripts\\python.exe",
        pipVersion: "pip 25.2 from C:\\Users\\Preview\\AppData\\Roaming\\GameSentenceMiner\\python_venv\\Lib\\site-packages\\pip (python 3.13)",
      };
    case "data.getCurrentDir":
    case "data.getDefaultDir":
      return "C:\\GSM\\Preview";
    case "install-session.getActive":
    case "changelog.getPendingDesktopUpdate":
      return null;
    default:
      return null;
  }
}

export function installDevPreviewBridge(): void {
  if (!getDevPreviewTab() || window.ipcRenderer) {
    return;
  }

  const previewParameters = new URLSearchParams(window.location.search);
  if (previewParameters.get("window") === "ocr-quick-capture" &&
      document.referrer && new URL(document.referrer).origin === location.origin &&
      window.opener?.ipcRenderer) {
    Object.defineProperty(window, "ipcRenderer", { configurable: true, value: window.opener.ipcRenderer });
    return;
  }
  const listeners = new Map<string, Set<IpcListener>>();
  let previewMode: "auto" | "manual" | null = null;
  let previewPaused = false;
  let ocrConfig = previewInvokeResult("ocr.get-ocr-config");
  let quickCaptureWindow: Window | null = null;
  let onboardingProgress = initialOnboardingProgress(getDevPreviewTab() !== 'setup');
  const previewStep = previewParameters.get('step') as OnboardingStep;
  if (ONBOARDING_STEPS.includes(previewStep)) onboardingProgress.step = previewStep;
  let onboardingLanguage = 'ja';
  let onboardingReader = 'yomitan';
  let onboardingInstalled = false;
  let previewCaptureIndex = 0;
  let hookRunning = false;
  let overlayEnabled = false;
  let notificationPreferences = normalizeNotificationPreferences(null);
  let notificationAudioContext: AudioContext | null = null;
  let hookEngine = "luna";
  let previewSelectedHook: string | null = null;
  let hookProfile: unknown = null;
  let speechRunning = false;
  let gameLaunchOptions = normalizeGameLaunchOptions({ executablePath: 'C:\\Games\\Agent Preview\\game.exe' });
  let speechPreviewSettings = {
    backend: "embedded",
    language: "ja",
    modelPath: "",
    runtimePath: "",
    licenseFile: "",
  };
  const emit = (channel: string, ...args: unknown[]) => {
    for (const listener of listeners.get(channel) ?? []) {
      listener({ sender: null }, ...args);
    }
  };
  const emitStatus = () =>
    emit("ocr-ipc-status", {
      manual: previewMode === "manual",
      paused: previewPaused,
      current_engine: "screenai",
      scan_rate: 0.5,
    });
  const emitOcrCapture = (source: string) => {
    emit("ocr-ipc-message", {
      event: "ocr_result",
      data: {
        text: PREVIEW_OCR_TEXT[previewCaptureIndex++ % PREVIEW_OCR_TEXT.length],
        source,
        time: new Date().toISOString()
      }
    });
  };
  const removeListener = (channel: string, listener: IpcListener) => {
    listeners.get(channel)?.delete(listener);
  };
  const addListener = (channel: string, listener: IpcListener) => {
    const channelListeners = listeners.get(channel) ?? new Set<IpcListener>();
    channelListeners.add(listener);
    listeners.set(channel, channelListeners);
  };

  const bridge: IpcBridge = {
    invoke: async <T>(channel: string, ...args: unknown[]) => {
      if (channel === "ocr.get-ocr-config") return ocrConfig as T;
      if (channel === "ocr.get-recent-logs") return [] as T;
      if (channel === "ocr.get-telemetry") {
        const running = previewMode !== null;
        return {
          running,
          paused: previewPaused,
          mode: previewMode ?? "auto",
          twoPass: true,
          autoActivity: running && !previewPaused ? "watching" : null,
          intervalMs: 500,
          overBudget: false,
          firstEngine: "screenai",
          secondEngine: "screenai",
          lastEngine: running ? "screenai" : null,
          lastOutcome: running ? "delivered" : null,
          lastFrameSize: running ? [1920, 1080] : null,
          lastCropSize: running ? [1240, 240] : null,
          lastScanAtMs: running ? Date.now() : null,
          sampleCount: running ? 8 : 0,
          timings: {
            lastScanMs: running ? 38.4 : null,
            avgScanMs: running ? 41.2 : null,
            lastCaptureMs: running ? 2.1 : null,
            avgCaptureMs: running ? 2.4 : null,
            lastFirstPassMs: running ? 36.3 : null,
            avgFirstPassMs: running ? 38.8 : null,
            lastSecondPassMs: null,
            avgSecondPassMs: null,
            lastOcrMs: running ? 36.3 : null,
            avgOcrMs: running ? 38.8 : null,
          },
          activity: {
            activeDutyPercent: running && !previewPaused ? 8.2 : 0,
            scansPerSec: running && !previewPaused ? 2.0 : 0,
            inferencesPerSec: running && !previewPaused ? 0.5 : 0,
            capturedFrames: running ? 48 : 0,
            unchangedFrames: running ? 36 : 0,
            unchangedSkipPercent: running ? 75.0 : null,
            inferenceCalls: running ? 12 : 0,
            deliveredResults: running ? 6 : 0,
            skippedDuplicates: 0,
            skippedBlackHole: 0,
          },
          resources: {
            cpuPercent: running && !previewPaused ? 2.1 : 0.2,
            ocrWorkerCpuPercent: running && !previewPaused ? 1.8 : 0,
            hostCpuPercent: running && !previewPaused ? 0.4 : 0.2,
            screenaiCpuPercent: running && !previewPaused ? 1.7 : null,
            hostRamBytes: 112 * 2 ** 20,
            screenaiRamBytes: running ? 136 * 2 ** 20 : null,
            totalRamBytes: (running ? 248 : 112) * 2 ** 20,
            ocrModelsRamBytes: running ? 136 * 2 ** 20 : null,
            ocrModelsFileBytes: running ? 42 * 2 ** 20 : 0,
            logicalCores: 16,
            models: running
              ? [
                  {
                    id: "screenai_worker",
                    category: "ocr",
                    name: "ScreenAI",
                    detail: "Rust · TFLite worker",
                    instances: 1,
                    fileBytes: 42 * 2 ** 20,
                    estimatedRamBytes: 136 * 2 ** 20,
                    idleSeconds: 1,
                    unloadsOnIdle: true,
                    storage: "ram",
                  },
                ]
              : [],
          },
        } as T;
      }
      if (channel === "ocr.open-quick-capture") {
        if (!quickCaptureWindow || quickCaptureWindow.closed) {
          const url = new URL(window.location.href);
          url.searchParams.set("window", "ocr-quick-capture");
          quickCaptureWindow = window.open(url, "ocr-quick-capture", "popup,width=380,height=160");
          if (!quickCaptureWindow) throw Error("Quick capture window was blocked");
        }
        quickCaptureWindow.focus();
        return null as T;
      }
      if (channel === 'getOverlayStatus') return { isRunning: overlayEnabled } as T;
      if (channel === 'setOverlayEnabled') {
        overlayEnabled = args[0] === true;
        return { success: true, isRunning: overlayEnabled } as T;
      }
      if (channel === 'settings.saveSettings') return { success: true } as T;
      if (channel === 'settings.onboarding.get') return {
        progress: onboardingProgress, targetLanguage: onboardingLanguage, locale: previewParameters.get('locale') ?? 'en',
      } as T;
      if (channel === 'settings.onboarding.save') {
        onboardingProgress = args[0] as OnboardingProgress;
        return { success: true } as T;
      }
      if (channel === 'settings.onboarding.language') {
        onboardingLanguage = String(args[0]);
        return { success: true } as T;
      }
      if (channel === 'settings.onboarding.dictionary') {
        const input = args[0] as { action: string; reader?: string };
        if (input.action === 'select') onboardingReader = input.reader ?? 'yomitan';
        if (input.action === 'install') onboardingInstalled = true;
        return { reader: onboardingReader, recommended: { name: 'Jitendex', homepage: 'https://jitendex.org' },
          installed: onboardingInstalled ? ['Jitendex'] : [], busy: false } as T;
      }
      if (channel === 'settings.notifications.get') return { preferences: notificationPreferences } as T;
      if (channel === 'settings.notifications.save') {
        notificationPreferences = normalizeNotificationPreferences(args[0]);
        return notificationPreferences as T;
      }
      if (channel === 'settings.notifications.preview') {
        const input = args[0] as { sound: unknown; volume: number };
        if (isNotificationSound(input.sound)) {
          notificationAudioContext ??= new AudioContext();
          await notificationAudioContext.resume();
          synthesizeNotificationSound(notificationAudioContext, NOTIFICATION_TONES[input.sound], input.volume);
        }
        return undefined as T;
      }
      if (channel === 'game-launcher.getAllOptions') {
        return { [PREVIEW_SCENE.id]: gameLaunchOptions } as T;
      }
      if (channel === 'game-launcher.getOptions') return gameLaunchOptions as T;
      if (channel === 'game-launcher.getStatus') return { running: previewParameters.get('gameRunning') === '1' } as T;
      if (channel === 'game-launcher.detect') return 'C:\\Games\\Agent Preview\\game.exe' as T;
      if (channel === 'game-launcher.save') {
        gameLaunchOptions = normalizeGameLaunchOptions(args[1]);
        return { success: true } as T;
      }
      if (channel === 'game-launcher.launch') return { success: true } as T;
      if (channel === 'game-launcher.browse') return null as T;
      if (channel === "speech-recognition.loadScene")
        return {
          success: true,
          exists: true,
          scene: PREVIEW_SCENE,
          settings: speechPreviewSettings,
        } as T;
      if (channel === "speech-recognition.saveScene") {
        speechPreviewSettings = (args[0] as { settings: typeof speechPreviewSettings }).settings;
        return { success: true } as T;
      }
      if (
        [
          "speech-recognition.start",
          "speech-recognition.stop",
          "speech-recognition.getStatus",
        ].includes(channel)
      ) {
        if (channel === "speech-recognition.start") speechRunning = true;
        if (channel === "speech-recognition.stop") speechRunning = false;
        emit("speech-recognition.status", {
          state: speechRunning ? "running" : "idle",
          sceneId: PREVIEW_SCENE.id,
          sceneName: PREVIEW_SCENE.name,
          backend: speechPreviewSettings.backend,
          language: speechPreviewSettings.language,
          error: "",
          reason: "",
        });
        if (channel === "speech-recognition.start") {
          emit("speech-recognition.log", {
            level: "info",
            message: "Speech preview is ready.",
            timestamp: Date.now(),
          });
          emit("speech-recognition.log", {
            level: "result",
            message: "[partial] 今日は一緒に",
            timestamp: Date.now(),
          });
          window.setTimeout(() => {
            if (speechRunning)
              emit("speech-recognition.log", {
                level: "result",
                message: "[final] 今日は一緒に帰ろう。",
                timestamp: Date.now(),
              });
          }, 300);
        }
        return { success: true } as T;
      }
      if (channel === "texthook.getStatus")
        return (
          hookRunning
            ? {
                running: true,
                engine: hookEngine,
                arch: "x64",
                pid: 1234,
                exeName: "game.exe",
                selectedHookId: previewSelectedHook,
                hookCount: PREVIEW_HOOKS.length,
                flushDelayMs: 100,
              }
            : { running: false }
        ) as T;
      if (channel === "texthook.listHooks")
        return {
          hooks: hookRunning ? PREVIEW_HOOKS : [],
          selectedHookId: previewSelectedHook,
        } as T;
      if (channel === "texthook.getProfile") return hookProfile as T;
      if (channel === "texthook.getAllProfiles") {
        return (hookProfile ? { [`scene:${PREVIEW_SCENE.id}`]: hookProfile } : {}) as T;
      }
      if (channel === "texthook.start") {
        hookRunning = true;
        hookEngine = (args[0] as { engine: string }).engine;
        emit("texthook.log", { message: "Preview capture attached to game.exe.", level: "info" });
        return { success: true, pid: 1234, exeName: "game.exe" } as T;
      }
      if (channel === "texthook.stop") {
        hookRunning = false;
        previewSelectedHook = null;
        return { success: true } as T;
      }
      if (channel === "texthook.selectHook") {
        previewSelectedHook = String(args[0]);
        const hookId = previewSelectedHook;
        // The component clears the previous hook's text when selection completes.
        window.setTimeout(
          () => {
            const output = {
              hookId,
              text: PREVIEW_HOOKS.find((hook) => hook.id === hookId)?.preview ?? "",
              originalText: PREVIEW_HOOKS.find((hook) => hook.id === hookId)?.preview ?? "",
              ts: Date.now(),
            };
            emit("texthook.text", output);
            emit("texthook.processed", output);
          },
          100,
        );
        return { success: true } as T;
      }
      if (channel === "texthook.saveProfile") {
        hookProfile = Object.assign({}, hookProfile, args[0]);
        return { success: true, profile: hookProfile } as T;
      }
      if (channel === "texthook.deleteProfile") {
        hookProfile = null;
        return { success: true } as T;
      }
      return (
        channel === "ocr.get-running-state"
          ? { isRunning: previewMode !== null, mode: previewMode, source: "preview" }
          : previewInvokeResult(channel, args)
      ) as T;
    },
    send: (channel, ...args) => {
      if (channel === "ocr.save-ocr-config") {
        ocrConfig = args[0];
        emit("ocr.quick-capture-changed");
      }
      if (channel === "ocr.start-ocr" || channel === "ocr.start-ocr-ss-only") {
        previewMode = channel === "ocr.start-ocr" ? "auto" : "manual";
        previewPaused = false;
        emit("ocr-started");
        emit("ocr.quick-capture-changed");
        emitStatus();
        if (previewMode === "auto") emitOcrCapture("ocr");
      } else if (channel === "ocr.kill-ocr") {
        previewMode = null;
        previewPaused = false;
        emit("ocr-stopped");
        emit("ocr.quick-capture-changed");
      } else if (channel === "ocr.toggle-pause" && previewMode !== null) {
        previewPaused = !previewPaused;
        emitStatus();
      } else if (channel === "ocr.get-status" && previewMode !== null) {
        emitStatus();
      } else if (
        previewMode !== null &&
        ["ocr.manual-ocr", "ocr.menu-ocr", "ocr.area-select-ocr", "ocr.whole-window-ocr"].includes(channel)
      ) {
        emitOcrCapture(
          channel === "ocr.menu-ocr" ? "secondary"
            : channel === "ocr.area-select-ocr" ? "screen_cropper" : "ocr_manual"
        );
      }
    },
    on: (channel, listener) => {
      addListener(channel, listener);
      return () => removeListener(channel, listener);
    },
    once: (channel, listener) => {
      const wrapped: IpcListener = (event, ...args) => {
        removeListener(channel, wrapped);
        listener(event, ...args);
      };
      addListener(channel, wrapped);
    },
    removeListener,
    removeAllListeners: (channel) => listeners.delete(channel),
  };

  Object.defineProperty(window, "ipcRenderer", {
    configurable: true,
    value: bridge,
  });
  Object.defineProperty(window, "clipboard", {
    configurable: true,
    value: { readText: () => "", writeText: () => undefined },
  });
  Object.defineProperty(window, "gsmEnv", {
    configurable: true,
    value: { platform: "win32" },
  });
}
