import { OverlayStartupOptions, useOverlayStartupOptions } from "./OverlayStartupOptions";
import { loadCaptureTargets } from '../../lib/captureTargets';
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { NATIVE_VISIBILITY_EVENT, retainEqual, startVisiblePolling } from '../../lib/visiblePolling';
import { useTranslation } from "../../i18n";
import type { SetupGameState } from "../SetupWizard";
import { ReaderCapturePanel } from "../ReaderCapturePanel";
import { GameBackgroundSettings } from "../GameBackgroundSettings";
import { GameLaunchControls } from "../GameLaunchControls";
import { WorkspaceIcon } from "../Workspace";
import { HomeGameMenu } from "./HomeGameMenu";
import { ActivityHistoryDialog, HomeActivityCard, resolveActivityText, useHomeActivity } from "./HomeActivity";
import { NativeReplayStatus } from "./NativeReplay";
import { CaptureTargetPicker } from "./CaptureTargetPicker";
import { ReadingPane } from "../reader/ReadingPane";
import type { GsmStatus, ObsCaptureMode, ObsScene, ObsWindow } from "../../types/models";
import "./HomeTab.css";

/* ------------------------------------------------------------------ */
/*  Props                                                              */
/* ------------------------------------------------------------------ */

interface HomeTabProps {
  chooseGameRequest?: number;
  active: boolean;
  guideStep?: "game" | "capture" | null;
  onGuideGameChange?: (state: SetupGameState) => void;
  onOpenSetup?: () => void;
  onNavigateTab?: (tab: "ocr" | "texthook" | "launcher" | "settings" | "textprocessing") => void;
}

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const HELPER_SCENE_NAMES = new Set([
  "GSM HELPER",
  "GSM HELPER - DONT TOUCH",
  "GSM Helper",
  "GSM Helper - DONT TOUCH",
]);

const STATUS_POLL_MS = 1000;
const SCENE_POLL_MS = 3000;

const OVERLAY_DOCS_URL =
  "https://docs.gamesentenceminer.com/docs/features/overlay";
const ANKI_BEACON_ANKIWEB_CODE = "1577021707";
const ANKI_BEACON_ANKIWEB_URL = `https://ankiweb.net/shared/info/${ANKI_BEACON_ANKIWEB_CODE}`;
const ANKI_BEACON_GITHUB_URL = "https://github.com/bpwhelan/AnkiBeacon";

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function getDefaultCaptureMode(windowOption: ObsWindow | undefined | null): ObsCaptureMode {
  if (windowOption?.captureValues?.window_capture) return "window_capture";
  return "game_capture";
}

function isCaptureModeAvailable(
  windowOption: ObsWindow | undefined | null,
  mode: ObsCaptureMode,
): boolean {
  if (!windowOption || (windowOption.targetKind && windowOption.targetKind !== "window")) return false;
  return typeof windowOption.captureValues?.[mode] === "string";
}

function relativeTime(
  isoString: string | undefined | null,
  t: ReturnType<typeof useTranslation>,
): string {
  if (!isoString) return t("home.status.lastLineNotReceived");
  const diff = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
  if (Number.isNaN(diff)) return t("home.status.lastLineNotReceived");
  if (diff < 60) return t("home.status.timeSeconds", { n: diff });
  if (diff < 3600) return t("home.status.timeMinutes", { n: Math.floor(diff / 60) });
  if (diff < 86400) return t("home.status.timeHours", { n: Math.floor(diff / 3600) });
  return t("home.status.timeDays", { n: Math.floor(diff / 86400) });
}

function AddGameDialog({ children, busy, returnFocus, onClose }: {
  children: ReactNode;
  busy: boolean;
  returnFocus: HTMLElement | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current!;
    const previousFocus = returnFocus ?? document.activeElement;
    const focusStart = () => {
      const control = dialog.querySelector<HTMLElement>("#home-window-search:not(:disabled)") ?? dialog.querySelector<HTMLElement>("button:not(:disabled)");
      (control ?? dialog).focus();
    };
    const containFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.contains(event.target)) focusStart();
    };
    focusStart();
    document.addEventListener("focusin", containFocus);
    return () => {
      document.removeEventListener("focusin", containFocus);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected &&
          (document.activeElement === document.body || dialog.contains(document.activeElement))) previousFocus.focus();
    };
  }, [returnFocus]);

  return (
    <div
      ref={dialogRef}
      id="home-new-capture"
      className="capture-wizard-overlay home-add-game-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="home-new-game-heading"
      aria-describedby="home-new-game-hint"
      tabIndex={-1}
      onPointerDownCapture={(event) => {
        backdropPressRef.current = event.button === 0 && event.target === event.currentTarget;
      }}
      onPointerUpCapture={(event) => {
        if (event.target !== event.currentTarget) backdropPressRef.current = false;
      }}
      onPointerCancelCapture={() => { backdropPressRef.current = false; }}
      onClick={(event) => {
        // A drag across the dialog edge can dispatch a click on the backdrop.
        const pressedBackdrop = backdropPressRef.current;
        backdropPressRef.current = false;
        if (!busy && pressedBackdrop && event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (!busy) onClose();
        } else if (event.key === "Tab") {
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), select:not(:disabled), input:not(:disabled), a[href], [tabindex="0"]',
          ));
          const lastControl = controls[controls.length - 1];
          const destination = event.shiftKey && document.activeElement === controls[0] ? lastControl
            : !event.shiftKey && document.activeElement === lastControl ? controls[0] : null;
          if (destination) { event.preventDefault(); destination.focus(); }
        }
      }}
    >
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Status Bar                                                         */
/* ------------------------------------------------------------------ */

interface StatusPillProps {
  icon: string;
  label: string;
  text: string;
  variant: "ok" | "bad" | "neutral" | "warning";
  tooltip?: string;
  onClick?: () => void;
  clickable?: boolean;
}

function StatusPill({ icon, label, text, variant, tooltip, onClick, clickable }: StatusPillProps) {
  const content = (
    <>
      <span className="home-status-pill__dot" aria-hidden="true" />
      <span className="home-status-pill__icon"><WorkspaceIcon name={icon} /></span>
      <span className="home-status-pill__copy">
        <span className="home-status-pill__label">{label}</span>
        <span className="home-status-pill__text">{text}</span>
      </span>
      {clickable && <span className="home-status-pill__action" aria-hidden="true">›</span>}
    </>
  );
  const className = `home-status-pill home-status-pill--${variant}${clickable ? " home-status-pill--clickable" : ""}`;
  if (!clickable) {
    return <div className={className} data-tip={tooltip}>{content}</div>;
  }
  return (
    <button
      className={className}
      data-tip={tooltip}
      onClick={onClick}
      type="button"
    >
      {content}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/*  AnkiBeacon Modal                                                   */
/* ------------------------------------------------------------------ */

interface AnkiBeaconInstallResult {
  success: boolean;
  filePath?: string;
  error?: string;
}

interface AnkiBeaconModalProps {
  onClose: () => void;
  beaconConnected: boolean;
}

function AnkiBeaconModal({ onClose, beaconConnected }: AnkiBeaconModalProps) {
  const t = useTranslation();
  const [installState, setInstallState] = useState<"idle" | "installing" | "success" | "detected" | "error">("idle");
  const [copied, setCopied] = useState(false);
  const installHasStarted = installState !== "idle";
  const showInstallButton = installState !== "success" && installState !== "detected";

  useEffect(() => {
    if (!beaconConnected) return undefined;
    setInstallState("detected");
    const id = window.setTimeout(onClose, 900);
    return () => window.clearTimeout(id);
  }, [beaconConnected, onClose]);

  const installNow = async () => {
    setInstallState("installing");
    setCopied(false);
    try {
      const result = await invokeIpc<AnkiBeaconInstallResult>("ankiBeacon.install");
      setInstallState(result?.success ? "success" : "error");
    } catch {
      setInstallState("error");
    }
  };

  const copyAnkiWebCode = () => {
    window.clipboard.writeText(ANKI_BEACON_ANKIWEB_CODE);
    setCopied(true);
  };

  const openExternalLink = (url: string) => {
    void invokeIpc("open-external-link", url);
  };

  return (
    <div
      className="home-modal-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}
    >
      <div className="home-modal home-anki-beacon-modal" role="dialog" aria-modal="true" aria-labelledby="home-anki-beacon-title">
        <h3 id="home-anki-beacon-title">{t("home.ankiBeacon.title")}</h3>
        <p className="home-modal__desc">{t("home.ankiBeacon.description")}</p>
        <p className="home-modal__desc">{t("home.ankiBeacon.benefit")}</p>
        <div className="home-anki-beacon-links">
          <a
            href={ANKI_BEACON_ANKIWEB_URL}
            onClick={(e) => {
              e.preventDefault();
              openExternalLink(ANKI_BEACON_ANKIWEB_URL);
            }}
          >
            {t("home.ankiBeacon.ankiWebPage")}
          </a>
          <a
            href={ANKI_BEACON_GITHUB_URL}
            onClick={(e) => {
              e.preventDefault();
              openExternalLink(ANKI_BEACON_GITHUB_URL);
            }}
          >
            {t("home.ankiBeacon.githubPage")}
          </a>
        </div>

        {installState === "success" && (
          <div className="home-modal__notice home-modal__notice--success">
            <p>{t("home.ankiBeacon.installStarted")}</p>
            <div className="home-anki-beacon-waiting">
              <span className="home-anki-beacon-waiting__dot" aria-hidden="true" />
              <span>{t("home.ankiBeacon.waitingSignal")}</span>
            </div>
          </div>
        )}

        {installState === "detected" && (
          <div className="home-modal__notice home-modal__notice--success">
            {t("home.ankiBeacon.signalDetected")}
          </div>
        )}

        {installState === "error" && (
          <div className="home-modal__notice home-modal__notice--warning">
            <p>{t("home.ankiBeacon.installFailed")}</p>
            <p>{t("home.ankiBeacon.manualInstall")}</p>
            <button type="button" className="home-copy-code-btn" onClick={copyAnkiWebCode}>
              {copied
                ? t("home.ankiBeacon.codeCopied", { code: ANKI_BEACON_ANKIWEB_CODE })
                : t("home.ankiBeacon.copyCode", { code: ANKI_BEACON_ANKIWEB_CODE })}
            </button>
          </div>
        )}

        <div className="home-modal__actions">
          <button type="button" className="secondary" onClick={onClose} autoFocus>
            {t(installHasStarted ? "home.ankiBeacon.close" : "home.ankiBeacon.later")}
          </button>
          {showInstallButton && (
            <button
              type="button"
              onClick={() => void installNow()}
              disabled={installState === "installing"}
            >
              {installState === "installing"
                ? t("home.ankiBeacon.installing")
                : t("home.ankiBeacon.installNow")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Rename Modal                                                       */
/* ------------------------------------------------------------------ */

interface RenameModalProps {
  scene: ObsScene | null;
  onClose: () => void;
  onConfirm: (newName: string) => void;
}

function RenameModal({ scene, onClose, onConfirm }: RenameModalProps) {
  const t = useTranslation();
  const [name, setName] = useState(scene?.name ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setName(scene?.name ?? "");
    setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
  }, [scene]);

  if (!scene) return null;

  const submit = () => {
    const trimmed = name.trim();
    if (trimmed && trimmed !== scene.name) {
      onConfirm(trimmed);
    } else {
      onClose();
    }
  };

  return (
    <div
      className="home-modal-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="home-modal" role="dialog" aria-modal="true" aria-labelledby="home-rename-title">
        <h3 id="home-rename-title">{t("home.rename.title")}</h3>
        <p className="home-modal__desc">{t("home.rename.description")}</p>
        <input
          ref={inputRef}
          className="home-input"
          type="text"
          aria-label={t("home.rename.title")}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); submit(); }
            if (e.key === "Escape") { e.preventDefault(); onClose(); }
          }}
          autoComplete="off"
        />
        <div className="home-modal__actions">
          <button type="button" className="secondary" onClick={onClose}>
            {t("home.rename.cancel")}
          </button>
          <button type="button" onClick={submit}>
            {t("home.rename.confirm")}
          </button>
        </div>
      </div>
      </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Main HomeTab                                                       */
/* ------------------------------------------------------------------ */

function HomeProfileSelector({ active, scene }: { active: boolean; scene: string }) {
  const t = useTranslation();
  const [profiles, setProfiles] = useState<{
    profiles: string[]; currentProfile: string; profileScenes: Record<string, string[]>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    try {
      const result = await invokeIpc<typeof profiles>("settings.listGSMProfiles");
      if (request === revision.current) setProfiles(result);
    } catch (e) {
      if (request === revision.current) setError(String(e));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const unsubscribe = onIpc("settings.mining.changed", refresh);
    return () => { ++revision.current; unsubscribe(); };
  }, [active, scene, refresh]);

  const select = async (name: string) => {
    setBusy(true);
    setError("");
    try {
      await invokeIpc("settings.relateSceneToProfile", { sceneName: scene, profileName: name, createNew: false });
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const assigned = profiles?.profiles.find(name => profiles.profileScenes[name]?.includes(scene));
  const profileLabel = t("home.obs.profileLabel");
  return (
    <div className="home-profile-picker">
      <div className="home-profile-picker__header">
        <label id="home-profile-heading" htmlFor="home-scene-profile-select">{profileLabel}</label>
        <button
          type="button"
          className="home-profile-help-btn"
          aria-label={t("home.workspace.profileHelp")}
          data-tip={t("home.obs.profileTooltip")}
        >
          ?
        </button>
      </div>
      <select id="home-scene-profile-select" className="home-select"
        value={assigned ?? profiles?.currentProfile ?? ""} disabled={busy || !profiles?.profiles.length}
        onChange={event => void select(event.target.value)}>
        {profiles?.profiles.map(name => <option key={name}>{name}</option>)}
      </select>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

export function HomeTab({ active, chooseGameRequest = 0, onNavigateTab, guideStep, onGuideGameChange, onOpenSetup }: HomeTabProps) {
  const guideAddGame = guideStep === "game";
  const platform = (window.gsmEnv?.platform ?? "win32") as string;
  const isWindows = platform === "win32";
  const isLinux = platform === "linux";
  const isTauri = window.gsmEnv?.shell === "tauri";
  const [readingFocus, setReadingFocus] = useState(false);
  const [gameOptionsOpen, setGameOptionsOpen] = useState(false);
  const gameOptionsRef = useRef<HTMLButtonElement>(null);
  const [overlayOptionsOpen, setOverlayOptionsOpen] = useState(false);
  const overlayOptionsRef = useRef<HTMLDivElement>(null);
  const [firstGamePreviews, setFirstGamePreviews] = useState(false);
  const [pickerError, setPickerError] = useState(false);
  const toggleReadingFocus = useCallback(() => setReadingFocus(value => !value), []);
  const t = useTranslation();

  /* ---- Status ---------------------------------------------------- */
  const [status, setStatus] = useState<GsmStatus | null>(null);
  const [nativePreference, setNativePreference] = useState<boolean | null>(null);
  const nativeCapture = nativePreference === true;
  const canEnumerateWindows = isWindows || isLinux || platform === "darwin" || nativeCapture;
  useEffect(() => {
    if (!active) return;
    let current = true;
    void invokeIpc<{active: boolean}>("obs.native.preference")
      .then(value => { if (current) setNativePreference(value?.active === true); })
      .catch(() => { if (current) setNativePreference(false); });
    const unsubscribe = onIpc("obs.native.changed", (_, value) => {
      current = false;
      setNativePreference((value as { active: boolean }).active);
    });
    return () => { current = false; unsubscribe(); };
  }, [active]);
  const [statusError, setStatusError] = useState(false);
  const overlayStartup = useOverlayStartupOptions(active);
  const [overlayRunning, setOverlayRunning] = useState(false);
  const [overlayChanging, setOverlayChanging] = useState(false);
  const [overlayToggleError, setOverlayToggleError] = useState(false);
  const [overlayCalibrationError, setOverlayCalibrationError] = useState(false);
  const overlayChange = useRef({ pending: false, revision: 0 });
  const [ankiBeaconModalOpen, setAnkiBeaconModalOpen] = useState(false);
  const [activityHistoryOpen, setActivityHistoryOpen] = useState(false);
  const activityTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openActivityHistory = useCallback((trigger: HTMLButtonElement) => {
    activityTriggerRef.current = trigger;
    setActivityHistoryOpen(true);
  }, []);
  const closeActivityHistory = useCallback(() => setActivityHistoryOpen(false), []);
  const activity = useHomeActivity(active, status);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const s = await invokeIpc<GsmStatus | null>("get_gsm_status");
        if (!cancelled) { setStatus(before => retainEqual(before, s)); setStatusError(false); }
      } catch {
        if (!cancelled) { setStatus(null); setStatusError(true); }
      }
      if (cancelled) return;
      try {
        const revision = overlayChange.current.revision;
        const o = await invokeIpc<{ isRunning: boolean }>("getOverlayStatus");
        if (!cancelled && !overlayChange.current.pending && revision === overlayChange.current.revision) {
          setOverlayRunning(Boolean(o?.isRunning));
        }
      } catch { /* swallow */ }
    };

    const stop = startVisiblePolling(poll, STATUS_POLL_MS);
    return () => { cancelled = true; stop(); };
  }, [active]);

  /* ---- Scenes ---------------------------------------------------- */
  const [scenes, setScenes] = useState<ObsScene[]>([]);
  const [selectedSceneId, setSelectedSceneId] = useState<string>("");
  const [renameTarget, setRenameTarget] = useState<ObsScene | null>(null);
  const [selectedSceneCaptureMode, setSelectedSceneCaptureMode] = useState<ObsCaptureMode | null>(null);
  const [newCaptureOpen, setNewCaptureOpen] = useState(false);
  const [windowEdit, setWindowEdit] = useState<{ scene: ObsScene; kind: string } | null>(null);
  const [replacementValue, setReplacementValue] = useState("");
  const [windowEditError, setWindowEditError] = useState("");
  const [windowRevision, setWindowRevision] = useState(0);
  const [sceneCreating, setSceneCreating] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [gameMetadataLinked, setGameMetadataLinked] = useState(false);
  const linkedScenesRef = useRef<Map<string, boolean>>(new Map());
  const [sceneCreateError, setSceneCreateError] = useState(false);
  const addGameTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openNewCapture = useCallback((trigger: HTMLButtonElement) => {
    addGameTriggerRef.current = trigger;
    setWindowEdit(null);
    if (isLinux && nativeCapture) {
      setSelectedWindowValue("");
      setOverrideSceneName("");
    }
    setPickerWindowsReady(false);
    setNewCaptureOpen(true);
  }, [isLinux, nativeCapture]);
  const openWindowEdit = useCallback((scene: ObsScene, trigger: HTMLButtonElement, kind: string) => {
    addGameTriggerRef.current = trigger;
    setWindowEdit({ scene, kind });
    setReplacementValue("");
    setWindowEditError("");
    setPickerWindowsReady(false);
    setNewCaptureOpen(true);
  }, []);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryRef = useRef<HTMLElement>(null);
  const libraryToggleRef = useRef<HTMLButtonElement>(null);
  const emptyAddGameRef = useRef<HTMLButtonElement>(null);
  const handledGameRequest = useRef(0);
  const [gameSearch, setGameSearch] = useState("");
  const selectedGameRef = useRef<HTMLButtonElement>(null);
  const [gameMenu, setGameMenu] = useState<{ scene: ObsScene; anchor: HTMLButtonElement } | null>(null);
  const closeGameMenu = useCallback(() => setGameMenu(null), []);

  useEffect(() => {
    if (!active || (gameMenu && !scenes.some(scene => scene.id === gameMenu.scene.id))) setGameMenu(null);
  }, [active, scenes, gameMenu]);

  useEffect(() => {
    if (!libraryOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        libraryRef.current?.contains(target) ||
        target.closest("#home-game-menu") ||
        target.closest(".home-modal-backdrop") ||
        target.closest(".capture-wizard-overlay")
      ) {
        return;
      }
      setLibraryOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !gameMenu && !newCaptureOpen && !renameTarget && !activityHistoryOpen) {
        event.preventDefault();
        setLibraryOpen(false);
        libraryToggleRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [libraryOpen, gameMenu, newCaptureOpen, renameTarget, activityHistoryOpen]);

  /* ---- Windows --------------------------------------------------- */
  const [windows, setWindows] = useState<ObsWindow[]>([]);
  const [selectedWindowValue, setSelectedWindowValue] = useState<string>("");
  const [selectedCaptureMode, setSelectedCaptureMode] = useState<ObsCaptureMode>("window_capture");
  const [overrideSceneName, setOverrideSceneName] = useState("");
  const [captureCardEnabled, setCaptureCardEnabled] = useState(false);
  const [captureWizardOpen, setCaptureWizardOpen] = useState(false);
  const [automaticCaptureSetup, setAutomaticCaptureSetup] = useState(false);
  const captureTriggerRef = useRef<HTMLButtonElement>(null);
  const [captureWizardScene, setCaptureWizardScene] = useState<ObsScene | null>(null);

  /* ---- Game executable (Linux Wine/Proton target, per-scene) ----- */
  const [gameExePath, setGameExePath] = useState("");
  const gameExeEdited = useRef(false);
  const [windowsDetectedExe, setWindowsDetectedExe] = useState("");
  const [gameExeDetecting, setGameExeDetecting] = useState(false);

  /* ---- Loaders --------------------------------------------------- */
  const [scenesLoading, setScenesLoading] = useState(true);
  const [libraryError, setLibraryError] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const sceneRevision = useRef(0);
  const switching = useRef(false);
  const [windowsLoading, setWindowsLoading] = useState(true);
  const [pickerWindowsReady, setPickerWindowsReady] = useState(false);
  const [systemPicker, setSystemPicker] = useState(false);
  const [pickerBusy, setPickerBusy] = useState(false);
  const windowRequestRef = useRef(0);
  const windowRequestPending = useRef(false);

  const loadScenes = useCallback(async () => {
    if (switching.current) return;
    const revision = ++sceneRevision.current;
    try {
      const [obsScenes, activeScene] = await Promise.all([
        invokeIpc<ObsScene[]>("obs.getScenes"),
        invokeIpc<ObsScene | null>("obs.getActiveScene").catch(() => undefined),
      ]);
      if (sceneRevision.current !== revision) return;
      setScenes(before => retainEqual(before, obsScenes ?? []));
      if (activeScene !== undefined) setSelectedSceneId(activeScene?.id ?? "");
      setLibraryError(false);
    } catch {
      // Keep the last good list during a temporary capture-service outage.
      if (sceneRevision.current === revision) setLibraryError(true);
    } finally {
      if (sceneRevision.current === revision) setScenesLoading(false);
    }
  }, []);

  const selectedScene = scenes.find((s) => s.id === selectedSceneId) ?? null;
  const isHelperScene = selectedScene ? HELPER_SCENE_NAMES.has(selectedScene.name) : true;
  const userScenes = scenes.filter((s) => !HELPER_SCENE_NAMES.has(s.name));
  const hasUserScenes = userScenes.length > 0;
  // Only enumerate here when no system picker or permission prompt is involved.
  const inlinePicker = isWindows && !scenesLoading && !libraryError && !hasUserScenes && !newCaptureOpen;
  const pickerOpen = newCaptureOpen || inlinePicker;

  const loadWindows = useCallback(async (quick = false, refresh = false, picker?: "open" | "replace") => {
    if (!canEnumerateWindows) return;
    if (quick && !refresh && windowRequestPending.current) return;
    const request = ++windowRequestRef.current;
    windowRequestPending.current = true;
    if (!quick || refresh) setWindowsLoading(true);
    try {
      if (picker && isLinux && nativeCapture) {
        setPickerBusy(true);
        const result = await invokeIpc<{ systemPickerRequired: boolean }>(
          "obs.native.permission", { replace: picker === "replace" },
        );
        if (request !== windowRequestRef.current) return;
        setSystemPicker(result?.systemPickerRequired === true);
      }
      const res = await loadCaptureTargets({ quick, refresh });
      if (request !== windowRequestRef.current) return;
      setPickerError(false);
      const nextWindows = res ?? [];
      setWindows(before => retainEqual(before, nextWindows));
      setReplacementValue(prev => nextWindows.some(w => w.value === prev) ? prev : "");
      setSelectedWindowValue((prev) => {
        const currentWindow = nextWindows.find((w) => w.value === prev);
        if (currentWindow) {
          setSelectedCaptureMode((prevMode) =>
            isCaptureModeAvailable(currentWindow, prevMode)
              ? prevMode
              : getDefaultCaptureMode(currentWindow),
          );
          return prev;
        }
        setSelectedCaptureMode("window_capture");
        return "";
      });
    } catch {
      if (request === windowRequestRef.current) setPickerError(true);
      if (picker && isLinux && nativeCapture && request === windowRequestRef.current) {
        setSystemPicker(true);
      }
    } finally {
      if (request === windowRequestRef.current) {
        windowRequestPending.current = false;
        setWindowsLoading(false);
        setPickerBusy(false);
      }
    }
  }, [canEnumerateWindows, isLinux, nativeCapture]);

  useEffect(() => {
    setPickerWindowsReady(false);
    if (!active || !pickerOpen) return;
    if (isLinux && nativeCapture) setWindows([]);
    let cancelled = false;
    let first = true;
    const stop = startVisiblePolling(async () => {
      const refresh = first;
      first = false;
      await loadWindows(true, refresh, refresh ? "open" : undefined);
      if (!cancelled) setPickerWindowsReady(true);
    }, SCENE_POLL_MS);
    return () => {
      cancelled = true;
      stop();
      ++windowRequestRef.current;
      windowRequestPending.current = false;
      if (isLinux && nativeCapture) {
        setPickerBusy(false);
        setSystemPicker(false);
        void invokeIpc("obs.native.closePicker").catch(() => {});
      }
    };
  }, [active, pickerOpen, loadWindows, isLinux, nativeCapture]);

  const refreshAll = useCallback(
    async (quick = false) => {
      await loadScenes();
      if (newCaptureOpen) await loadWindows(quick);
    },
    [loadScenes, loadWindows, newCaptureOpen],
  );

  const handleWindowSelectionChange = useCallback((value: string) => {
    setSelectedWindowValue(value);
    const win = windows.find((candidate) => candidate.value === value);
    setSelectedCaptureMode(getDefaultCaptureMode(win));
    setOverrideSceneName(win?.suggestedSceneName || win?.title || "");
  }, [windows]);

  // Initial fetch + polling
  useEffect(() => {
    if (!active) return;
    return startVisiblePolling(loadScenes, SCENE_POLL_MS);
  }, [active, loadScenes, nativeCapture]);

  // Capture cards are configured by OBS on Windows.
  useEffect(() => {
    if (!active || !isWindows || nativePreference !== false) return;
    invokeIpc<boolean>("obs.getCaptureCardProbeEnabled")
      .then((v) => setCaptureCardEnabled(Boolean(v)))
      .catch(() => setCaptureCardEnabled(false));
  }, [active, isWindows, nativePreference]);

  // Clear stale override state if the selection disappears during a refresh.
  useEffect(() => {
    if (!selectedWindowValue) {
      setOverrideSceneName("");
    }
  }, [selectedWindowValue]);

  const guideSelectGame = Boolean(guideStep && hasUserScenes && isHelperScene);
  const guideCapture = guideStep === "capture" && !isHelperScene;
  useEffect(() => {
    if (!scenesLoading) onGuideGameChange?.(!hasUserScenes ? "empty" : isHelperScene ? "available" : "selected");
  }, [onGuideGameChange, hasUserScenes, isHelperScene, scenesLoading]);
  useEffect(() => {
    if (!hasUserScenes) {
      setReadingFocus(false);
      setGameOptionsOpen(false);
      setLibraryOpen(false);
    }
  }, [hasUserScenes]);
  // A request from another tool should open the picker once, even if the
  // library is still loading. A failed load must not look like a new library.
  useEffect(() => {
    if (!active || scenesLoading || chooseGameRequest === handledGameRequest.current) return;
    handledGameRequest.current = chooseGameRequest;
    setReadingFocus(false);
    if (hasUserScenes) {
      setGameSearch("");
      setSwitchError(null);
      setLibraryOpen(true);
    } else if (inlinePicker) {
      document.getElementById("home-window-search")?.focus();
    } else if (!libraryError && emptyAddGameRef.current) {
      openNewCapture(emptyAddGameRef.current);
    }
  }, [active, chooseGameRequest, scenesLoading, hasUserScenes, libraryError, inlinePicker, openNewCapture]);

  useEffect(() => {
    if (!libraryOpen) return;
    const list = libraryRef.current?.querySelector("#home-saved-games");
    const target = list?.querySelector<HTMLInputElement>("input[type=search]") ?? selectedGameRef.current
      ?? list?.querySelector<HTMLButtonElement>(".home-game-entry button");
    target?.focus({ preventScroll: true });
  }, [libraryOpen]);

  useEffect(() => {
    if (!active || readingFocus) {
      setLibraryOpen(false);
      setGameOptionsOpen(false);
      setOverlayOptionsOpen(false);
    }
    if (!active) setFirstGamePreviews(false);
    if (!newCaptureOpen) setWindowEdit(null);
  }, [active, readingFocus, newCaptureOpen]);
  useEffect(() => {
    if (!gameOptionsOpen && !overlayOptionsOpen) return;
    function dismiss(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== "Escape" || gameMenu || libraryOpen ||
          newCaptureOpen || activityHistoryOpen || renameTarget || ankiBeaconModalOpen) return;
      if (overlayOptionsOpen) {
        setOverlayOptionsOpen(false);
        overlayOptionsRef.current?.querySelector("button")?.focus();
      } else {
        setGameOptionsOpen(false);
        gameOptionsRef.current?.focus();
      }
    }
    function outside(event: Event) {
      if (!overlayOptionsRef.current?.contains(event.target as Node)) setOverlayOptionsOpen(false);
    }
    document.addEventListener("keydown", dismiss);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("keydown", dismiss);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [gameOptionsOpen, overlayOptionsOpen, gameMenu, libraryOpen, newCaptureOpen, activityHistoryOpen, renameTarget, ankiBeaconModalOpen]);

  useEffect(() => {
    if (!active || !readingFocus) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
      setReadingFocus(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [active, readingFocus]);

  const showGameSearch = userScenes.length > 5;
  const filteredScenes = userScenes.filter((scene) =>
    !showGameSearch || scene.name.toLocaleLowerCase().includes(gameSearch.trim().toLocaleLowerCase()),
  );

  useEffect(() => {
    if (active && libraryOpen && !newCaptureOpen) selectedGameRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [active, selectedSceneId, newCaptureOpen, gameSearch, libraryOpen]);

  const pickerWindows = windowEdit ? windows.filter(w => windowEdit.kind.startsWith("pipewire-")
    ? w.targetKind === "wayland_pipewire" : (w.targetKind ?? "window") === "window") : windows;
  const pickerValue = windowEdit ? replacementValue : selectedWindowValue;
  const selectedWindow = pickerWindows.find((w) => w.value === pickerValue) ?? null;
  useEffect(() => {
    if (!newCaptureOpen || !pickerWindowsReady || !nativeCapture || !isLinux || pickerValue) return;
    if (pickerWindows.length !== 1 || !pickerWindows[0].value.startsWith("portal:window:")) return;
    const value = pickerWindows[0].value;
    if (windowEdit) setReplacementValue(value);
    else handleWindowSelectionChange(value);
  }, [newCaptureOpen, pickerWindowsReady, nativeCapture, isLinux, pickerWindows, pickerValue, windowEdit, handleWindowSelectionChange]);

  const isCaptureCardSelection = selectedWindow?.targetKind === "capture_card";
  const isMonitorSelection = selectedWindow?.targetKind === "monitor";
  const isWaylandPipewireSelection = selectedWindow?.targetKind === "wayland_pipewire";
  const canUseWindowCapture = isCaptureModeAvailable(selectedWindow, "window_capture");
  const canUseGameCapture = isCaptureModeAvailable(selectedWindow, "game_capture");
  const canSelectCaptureMode = Boolean(
    selectedWindow && isWindows && (selectedWindow.targetKind ?? "window") === "window",
  );
  const canCreateScene = Boolean(
    canEnumerateWindows &&
      selectedWindow &&
      (isCaptureCardSelection || isMonitorSelection || !isWindows ||
        isCaptureModeAvailable(selectedWindow, selectedCaptureMode)),
  );

  useEffect(() => {
    if (!active || !selectedSceneId) {
      setSelectedSceneCaptureMode(null);
      return;
    }

    let cancelled = false;
    invokeIpc<ObsCaptureMode | null>("obs.getSceneCaptureMode", selectedSceneId)
      .then((mode) => {
        if (!cancelled) {
          setSelectedSceneCaptureMode(mode === "window_capture" || mode === "game_capture" ? mode : null);
        }
      })
      .catch(() => {
        if (!cancelled) setSelectedSceneCaptureMode(null);
      });

    return () => { cancelled = true; };
  }, [active, selectedSceneId, nativeCapture]);

  useEffect(() => {
    const sceneName = selectedScene?.name;
    if (!active || !sceneName || isHelperScene) {
      setGameMetadataLinked(false);
      return;
    }
    setGameMetadataLinked(linkedScenesRef.current.get(sceneName) === true);
    let cancelled = false;
    let requestId = 0;
    const checkLinked = async () => {
      const current = ++requestId;
      try {
        const result = await invokeIpc<{ linked?: boolean } | null>("dictionary.gameLinkStatus", sceneName);
        if (cancelled || current !== requestId) return;
        const linked = result?.linked === true;
        linkedScenesRef.current.set(sceneName, linked);
        setGameMetadataLinked(linked);
      } catch {
        if (!cancelled && current === requestId) setGameMetadataLinked(false);
      }
    };
    void checkLinked();
    const onFocus = () => void checkLinked();
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") void checkLinked();
    };
    const offMetadata = onIpc("game-metadata-changed", () => void checkLinked());
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(NATIVE_VISIBILITY_EVENT, onVisibility);
    return () => {
      cancelled = true;
      offMetadata();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(NATIVE_VISIBILITY_EVENT, onVisibility);
    };
  }, [active, selectedScene?.name, isHelperScene]);

  // Load the per-scene game executable path (Linux) when the selected scene changes.
  useEffect(() => {
    const name = selectedScene?.name;
    if (!active || !isLinux || !name || isHelperScene) {
      setGameExePath("");
      return;
    }
    let cancelled = false;
    gameExeEdited.current = false;
    setGameExePath("");
    const stop = startVisiblePolling(async () => {
      if (gameExeEdited.current) return;
      const path = await invokeIpc<string>("texthook.getGameExePath", name);
      if (!cancelled && !gameExeEdited.current) setGameExePath(path || "");
    }, SCENE_POLL_MS);
    return () => { cancelled = true; stop(); };
  }, [active, isLinux, selectedSceneId, isHelperScene, selectedScene?.name, windowRevision]);

  // On Windows the executable is informational only — read it from the OBS capture.
  useEffect(() => {
    if (!active || !isWindows) {
      setWindowsDetectedExe("");
      return;
    }
    let cancelled = false;
    invokeIpc<{ exeName?: string | null }>("texthook.getActiveCapture")
      .then((c) => { if (!cancelled) setWindowsDetectedExe(c?.exeName ?? ""); })
      .catch(() => { if (!cancelled) setWindowsDetectedExe(""); });
    return () => { cancelled = true; };
  }, [active, isWindows, selectedSceneId, windowRevision]);

  const persistGameExePath = useCallback(async (value: string) => {
    const name = selectedScene?.name;
    if (!name) return;
    try {
      await invokeIpc("texthook.setGameExePath", { sceneName: name, path: value });
    } catch { /* swallow */ }
  }, [selectedScene?.name]);

  const handleBrowseGameExe = useCallback(async () => {
    try {
      const res = await invokeIpc<{ canceled: boolean; path: string }>("texthook.browseGameExe");
      if (res && !res.canceled && res.path) {
        setGameExePath(res.path);
        await persistGameExePath(res.path);
      }
    } catch { /* swallow */ }
  }, [persistGameExePath]);

  const handleAutoDetectGameExe = useCallback(async () => {
    setGameExeDetecting(true);
    try {
      const res = await invokeIpc<{ path: string; error?: string }>("texthook.autoDetectGameExe");
      if (res?.path) {
        setGameExePath(res.path);
        await persistGameExePath(res.path);
      }
    } catch { /* swallow */ } finally {
      setGameExeDetecting(false);
    }
  }, [persistGameExePath]);

  const handleSceneChange = useCallback(async (scene: ObsScene) => {
    if (switching.current) return;
    switching.current = true;
    ++sceneRevision.current;
    setSwitchError(null);
    try {
      await invokeIpc("obs.switchScene.id", scene.id);
      setSelectedSceneId(scene.id);
      setGameOptionsOpen(false);
      setLibraryOpen(false);
      setGameSearch("");
      libraryToggleRef.current?.focus();
      setNewCaptureOpen(false);
    } catch {
      setSwitchError(scene.name);
    } finally {
      switching.current = false;
    }
  }, []);

  const handleRemoveScene = useCallback(async (scene: ObsScene) => {
    await invokeIpc("obs.removeScene", scene.id);
    await refreshAll();
  }, [refreshAll]);

  const handleRenameConfirm = useCallback(
    async (newName: string) => {
      if (!renameTarget) return;
      await invokeIpc("obs.renameScene", {
        sceneUuid: renameTarget.id,
        newSceneName: newName,
      });
      setRenameTarget(null);
      await refreshAll();
    },
    [renameTarget, refreshAll],
  );

  const handleSwitchCaptureMode = useCallback(async (scene: ObsScene, mode: ObsCaptureMode) => {
    const targetMode: ObsCaptureMode =
      mode === "window_capture" ? "game_capture" : "window_capture";
    const result = await invokeIpc<ObsCaptureMode | null>("obs.switchSceneCaptureMode", {
      sceneUuid: scene.id,
      targetMode,
    });
    if (scene.id === selectedSceneId) setSelectedSceneCaptureMode(result === "window_capture" || result === "game_capture" ? result : null);
    await refreshAll();
  }, [selectedSceneId, refreshAll]);

  useEffect(() => {
    if (readingFocus || (captureWizardScene && captureWizardScene.id !== selectedSceneId)) {
      setCaptureWizardOpen(false);
      setCaptureWizardScene(null);
    }
  }, [captureWizardScene, readingFocus, selectedSceneId]);

  const handleOpenCaptureWizard = useCallback(() => {
    if (!selectedScene || isHelperScene) return;
    setGameOptionsOpen(false);
    setLibraryOpen(false);
    setAutomaticCaptureSetup(false);
    setCaptureWizardScene(selectedScene);
    setCaptureWizardOpen(true);
  }, [isHelperScene, selectedScene]);

  const handleSaveCapture = useCallback(async () => {
    const win = selectedWindow;
    if (!win || sceneCreating || pickerBusy || pickerError) return;
    setSceneCreating(true);
    setSceneCreateError(false);
    setWindowEditError("");
    try {
      const payload = {
        title: win.title,
        value: win.value,
        targetKind: win.targetKind ?? "window",
        captureMode: canSelectCaptureMode ? selectedCaptureMode : undefined,
        captureValues: win.captureValues ?? {},
        videoDeviceId: win.videoDeviceId,
        audioDeviceId: win.audioDeviceId,
        wasapiInputDeviceId: win.wasapiInputDeviceId,
        monitorId: win.monitorId,
        pipewireInputKind: win.pipewireInputKind,
      };
      if (windowEdit) {
        await invokeIpc("obs.changeSceneWindow", { ...payload, sceneUuid: windowEdit.scene.id });
        setWindowRevision(revision => revision + 1);
        setNewCaptureOpen(false);
        return;
      }
      await invokeIpc("obs.createScene", { ...payload, sceneName: overrideSceneName.trim() || win.title });
      await loadScenes();
      setLibraryOpen(false);
      setGameOptionsOpen(false);
      setFirstGamePreviews(false);
      setSelectedWindowValue("");
      setOverrideSceneName("");
      setNewCaptureOpen(false);
      setGameSearch("");
      if (guideAddGame) return;
      setAutomaticCaptureSetup(true);

      try {
        const [settings, activeScene] = await Promise.all([
          invokeIpc<{ textCaptureWizardEnabled?: boolean }>("settings.getSettings"),
          invokeIpc<ObsScene | null>("obs.getActiveScene")
        ]);
        if (settings?.textCaptureWizardEnabled === false) return;
        setCaptureWizardScene(activeScene ?? null);
        setCaptureWizardOpen(true);
      } catch {
        setCaptureWizardScene(null);
        setCaptureWizardOpen(true);
      }
    } catch (error) {
      if (windowEdit) setWindowEditError(String(error).includes("shared_capture_input")
        ? "home.workspace.sharedWindowError" : "home.workspace.changeWindowError");
      else setSceneCreateError(true);
    } finally {
      setSceneCreating(false);
    }
  }, [selectedWindow, overrideSceneName, selectedCaptureMode, canSelectCaptureMode, loadScenes, sceneCreating, pickerBusy, pickerError, guideAddGame, windowEdit]);

  const handleCaptureCardToggle = useCallback(async (enabled: boolean) => {
    try {
      const result = await invokeIpc<boolean>("obs.setCaptureCardProbeEnabled", enabled);
      setCaptureCardEnabled(Boolean(result));
      await loadWindows();
    } catch {
      setCaptureCardEnabled(!enabled);
    }
  }, [loadWindows]);

  const handleCaptureWizardClose = useCallback(() => {
    setCaptureWizardOpen(false);
    setCaptureWizardScene(null);
    captureTriggerRef.current?.focus();
    void refreshAll();
  }, [refreshAll]);

  /* ---- Actions --------------------------------------------------- */
  const openGSMSettings = useCallback(() => void invokeIpc("settings.openGSMSettings"), []);
  const openTexthooker = useCallback(() => void invokeIpc("openTexthooker"), []);
  const handleOverlayToggle = useCallback(async (enabled: boolean) => {
    if (overlayChange.current.pending) return;
    overlayChange.current = { pending: true, revision: overlayChange.current.revision + 1 };
    setOverlayChanging(true);
    setOverlayToggleError(false);
    try {
      const result = await invokeIpc<{ success: boolean; isRunning: boolean }>("setOverlayEnabled", enabled);
      if (typeof result?.isRunning === "boolean") setOverlayRunning(result.isRunning);
      if (!result?.success) throw new Error("Overlay could not be changed");
    } catch {
      setOverlayToggleError(true);
    } finally {
      overlayChange.current = { pending: false, revision: overlayChange.current.revision + 1 };
      setOverlayChanging(false);
    }
  }, []);
  const [overlaySettingsError, setOverlaySettingsError] = useState(false);
  const openOverlaySettings = useCallback(async () => {
    setOverlaySettingsError(false);
    try {
      const response = await invokeIpc<{ success?: boolean }>("settings.openOverlaySettings");
      if (response?.success === false) setOverlaySettingsError(true);
    } catch {
      setOverlaySettingsError(true);
    }
  }, []);
  const openOverlayCalibration = useCallback(async () => {
    setOverlayCalibrationError(false);
    try {
      await invokeIpc("settings.openOverlayCalibration");
    } catch {
      setOverlayCalibrationError(true);
    }
  }, []);
  const openOBS = useCallback(() => void invokeIpc("openOBS"), []);
  const openAnkiBeaconModal = useCallback(() => setAnkiBeaconModalOpen(true), []);
  const closeAnkiBeaconModal = useCallback(() => setAnkiBeaconModalOpen(false), []);
  const openExternal = useCallback((url: string) => void invokeIpc("open-external-link", url), []);

  /* ---- Derived status values ------------------------------------- */
  const gsmReady = status?.ready ?? false;
  const obsOk = status?.obs_connected ?? false;
  const ankiApiOk = status?.anki_connected === true;
  const ankiBeaconOk = status?.anki_beacon_connected ?? false;
  const ankiOk = ankiApiOk || ankiBeaconOk;
  const clipEnabled = status?.clipboard_enabled ?? false;
  const clipState = status?.clipboard_state;
  const showClipboardStatus = clipState ? clipState !== "disabled" : clipEnabled;
  const wsConnected = status?.websockets_connected ?? {};
  const wsEntries = Object.entries(wsConnected);
  const anyWs = wsEntries.length > 0;

  const wordsProcessing = Array.isArray(status?.words_being_processed)
    ? status.words_being_processed
    : status?.words_being_processed
      ? [status.words_being_processed]
      : [];

  let gsmText: string;
  if (statusError || status === null) {
    gsmText = status === null && !statusError
      ? t("home.status.installing")
      : t("home.status.error");
  } else if (wordsProcessing.length > 0) {
    gsmText = t("home.status.processing", { words: wordsProcessing.join(", ") });
  } else {
    gsmText = gsmReady ? (status.status || t("home.status.running")) : t("home.status.notRunning");
  }

  // AnkiBeacon is an optional optimization. A working AnkiConnect session
  // should never look broken just because the add-on isn't installed.
  const offerBeacon = ankiApiOk && !ankiBeaconOk;
  const ankiText = t(ankiOk ? "home.status.connected" : "home.status.disconnected");
  const ankiTooltip = t(ankiBeaconOk ? "home.ankiBeacon.tooltipConnected"
    : offerBeacon ? "home.ankiBeacon.tooltipMissing" : "home.status.tooltipAnkiDisconnected");
  const openAnkiSettings = () => void invokeIpc("settings.openGSMSettings", {
    rootTabKey: "anki", subtabKey: "general",
  });

  const gsmVariant: StatusPillProps["variant"] =
    statusError ? "bad" : gsmReady ? "ok" : "neutral";

  const lastLineStr = relativeTime(status?.last_line_received, t);

  const gsmTooltip = gsmReady
    ? t("home.status.tooltipGsm", {
        status: status?.status ?? "",
        websockets: wsEntries.length ? wsEntries.map(([, n]) => n).join(", ") : "None",
        obs: obsOk ? t("home.status.connected") : t("home.status.disconnected"),
        anki: ankiOk ? t("home.status.connected") : t("home.status.disconnected"),
        lastLine: lastLineStr,
      })
    : t("home.status.tooltipGsmStopped");

  let clipText: string;
  let clipTooltip: string;
  if (clipEnabled) {
    clipText = t("home.status.enabled");
    clipTooltip = t("home.status.tooltipClipboardEnabled");
  } else if (anyWs) {
    clipText = t("home.status.disabledWebSocket");
    clipTooltip = t("home.status.tooltipClipboardDisabledWs");
  } else {
    clipText = t("home.status.disabled");
    clipTooltip = t("home.status.tooltipClipboardDisabled");
  }

  const overlaySection = (
    <div className="reader-overlay" ref={overlayOptionsRef} aria-busy={overlayChanging}>
      <label className="home-toggle" htmlFor="home-overlay-toggle">
        <span>{t(overlayChanging ? "home.overlay.changing" : "home.overlay.title")}</span>
        <input id="home-overlay-toggle" type="checkbox" role="switch" aria-label={t("home.overlay.enabled")}
          checked={overlayRunning} disabled={overlayChanging}
          onChange={event => void handleOverlayToggle(event.target.checked)} />
      </label>
      <button type="button" className="home-icon-btn" aria-label={t("home.workspace.overlayOptions")}
        aria-expanded={overlayOptionsOpen} aria-controls={overlayOptionsOpen ? "reader-overlay-options" : undefined}
        onClick={() => setOverlayOptionsOpen(value => !value)}>
        <WorkspaceIcon name="chevron" />
      </button>
      {overlayToggleError && <p role="alert">{t("home.overlay.toggleError")}</p>}
      {overlayOptionsOpen && (
        <section id="reader-overlay-options" className="reader-overlay-options" aria-label={t("home.workspace.overlayOptions")}>
          <OverlayStartupOptions state={overlayStartup} prefix="home" />
          <button type="button" className="home-overlay-primary-btn" onClick={openOverlaySettings}
            disabled={overlayChanging || (!isTauri && !overlayRunning)}>
            <WorkspaceIcon name="settings" />{t("home.actions.overlaySettings")}
          </button>
          {isTauri && !isWindows && <button type="button" onClick={() => void openOverlayCalibration()}>
            {t("home.actions.overlayCalibration")}
          </button>}
          <button type="button" className="home-quick-btn home-overlay-guide-btn"
            onClick={() => openExternal(OVERLAY_DOCS_URL)}>{t("home.overlay.guide")}</button>
          {!isWindows && <span>{t("home.actions.overlayPlatformWarning")}</span>}
          {overlayCalibrationError && <p role="alert">{t("home.actions.overlayCalibrationError")}</p>}
          {overlaySettingsError && <p role="alert">{t("home.overlay.openSettingsError")}</p>}
        </section>
      )}
    </div>
  );

  const gameNameField = !windowEdit && selectedWindowValue ? (
    <label className="reader-game-name" htmlFor="home-scene-name-override">
      {t("home.obs.overrideSceneName")}
      <input id="home-scene-name-override" className="home-input" type="text"
        disabled={!canEnumerateWindows || sceneCreating}
        value={overrideSceneName} onChange={event => setOverrideSceneName(event.target.value)} autoComplete="off" />
    </label>
  ) : null;

  const setupSection = (
    <form className={inlinePicker ? "reader-first-game home-add-game-card" : "capture-wizard-card home-add-game-card"}
      aria-labelledby="home-new-game-heading" aria-busy={sceneCreating}
      onSubmit={(event) => { event.preventDefault(); if (windowEdit ? selectedWindow : canCreateScene) void handleSaveCapture(); }}>
      <div className="capture-wizard-header">
        <div>
          <h2 id="home-new-game-heading">{t(inlinePicker ? "home.workspace.chooseGame"
            : windowEdit ? "home.workspace.changeWindow" : "home.workspace.addGame")}</h2>
          <p id="home-new-game-hint">{windowEdit ? t("home.workspace.changeWindowHint", { name: windowEdit.scene.name })
            : t(hasUserScenes ? "home.workspace.addGameHint" : "home.workspace.firstGameHint")}</p>
        </div>
        {inlinePicker ? (
          <label className="reader-preview-switch">
            <input type="checkbox" checked={firstGamePreviews} onChange={event => setFirstGamePreviews(event.target.checked)} />
            {t("home.capturePicker.showPreviews")}
          </label>
        ) : (
          <button type="button" className="secondary home-add-game-close" disabled={sceneCreating}
            aria-label={t("home.rename.cancel")} onClick={() => setNewCaptureOpen(false)}>
            <span aria-hidden="true">×</span>
          </button>
        )}
      </div>
      <div className="capture-wizard-body home-section-body">
        {/* Capture target selector */}
        <CaptureTargetPicker windows={pickerWindows} selectedValue={pickerValue}
          disabled={sceneCreating || pickerBusy} loading={windowsLoading} supported={canEnumerateWindows}
          previewsEnabled={(!inlinePicker || firstGamePreviews) && (isWindows || systemPicker) && pickerWindowsReady}
          failed={pickerError} compact={inlinePicker && !firstGamePreviews} onSelect={windowEdit ? setReplacementValue : handleWindowSelectionChange}
          onRefresh={() => loadWindows(false, true, systemPicker && !windows.length ? "replace" : undefined)} />

        {systemPicker && (
          <button type="button" className="secondary" disabled={sceneCreating || windowsLoading}
            onClick={() => void loadWindows(false, true, "replace")}>
            {t("nativeReplay.changeSharedWindows")}
          </button>
        )}
        {nativeCapture && !isWindows && !isLinux && (
          <button type="button" className="secondary" onClick={async () => {
            try { await invokeIpc("obs.native.permission"); await loadWindows(false, true); }
            catch { if (windowEdit) setWindowEditError("home.workspace.changeWindowError"); else setSceneCreateError(true); }
          }}>{t("nativeReplay.permission")}</button>
        )}

        {/* Capture mode selector */}
        {!windowEdit && canSelectCaptureMode && canUseWindowCapture && canUseGameCapture && (
          <details className="reader-capture-method">
            <summary>{t(selectedCaptureMode === "window_capture" ? "home.obs.captureModeWindow" : "home.obs.captureModeGame")}</summary>
            <div className="home-row home-row--capture-mode">
              <label className="home-row__label" htmlFor="home-capture-mode-window"
                data-tip={!nativeCapture ? t("home.obs.setupCaptureTooltip") : undefined}>
                {t("home.obs.captureModeLabel")}
              </label>
              <div className="home-row__controls home-capture-mode">
                <label className="home-capture-mode__option">
                  <input
                    id="home-capture-mode-window"
                    type="radio"
                    name="home-capture-mode"
                    value="window_capture"
                    checked={selectedCaptureMode === "window_capture"}
                    disabled={!canUseWindowCapture || sceneCreating}
                    onChange={() => setSelectedCaptureMode("window_capture")}
                  />
                  <span>{t("home.obs.captureModeWindow")}</span>
                </label>
                <label className="home-capture-mode__option">
                  <input
                    type="radio"
                    name="home-capture-mode"
                    value="game_capture"
                    checked={selectedCaptureMode === "game_capture"}
                    disabled={!canUseGameCapture || sceneCreating}
                    onChange={() => setSelectedCaptureMode("game_capture")}
                  />
                  <span>{t("home.obs.captureModeGame")}</span>
                </label>
              </div>
            </div>
          </details>
        )}

        {!inlinePicker && gameNameField}

        {/* Capture card toggle */}
        {!windowEdit && isWindows && nativePreference === false && <div className="home-row home-row--toggle">
          <span className="home-row__label" aria-hidden="true" />
          <div className="home-row__controls">
            <label
              className="home-toggle"
              htmlFor="home-capture-card-toggle"
              data-tip={t("home.obs.captureCardTooltip")}
            >
              <input
                id="home-capture-card-toggle"
                type="checkbox"
                disabled={sceneCreating}
                checked={captureCardEnabled}
                onChange={(e) => void handleCaptureCardToggle(e.target.checked)}
              />
              <span>{t("home.obs.captureCardToggle")}</span>
            </label>
          </div>
        </div>}

      </div>
      {windowEdit ? windowEditError && <p role="alert">{t(windowEditError)}</p>
        : sceneCreateError && <p role="alert">{t(nativeCapture ? "home.workspace.nativeGameError" : "home.workspace.addGameError")}</p>}
      <div className="capture-wizard-footer">
        <div className="capture-wizard-footer-actions">
          {inlinePicker ? gameNameField ?? (
            <div className="reader-first-links">
              {onOpenSetup && <button type="button" onClick={onOpenSetup}>{t("onboarding.openSetup")}</button>}
              <button type="button" onClick={openTexthooker}>{t("reader.browser")}</button>
              <button type="button" onClick={() => void refreshAll()} aria-label={t("home.obs.refreshScenes")}>
                <WorkspaceIcon name="updates" />
              </button>
            </div>
          ) : (
            <button type="button" className="secondary" disabled={sceneCreating} onClick={() => setNewCaptureOpen(false)}>
              {t("home.rename.cancel")}
            </button>
          )}
          <button
            type="submit"
            className={inlinePicker ? "ws-primary home-add-game" : "ws-primary"}
            data-setup-target={inlinePicker && guideAddGame || undefined}
            aria-describedby={inlinePicker && guideAddGame ? "setup-guide-hint" : undefined}
            disabled={(windowEdit ? !selectedWindow : !canCreateScene) || sceneCreating || pickerBusy || pickerError}
            data-tip={windowEdit || nativeCapture ? undefined : isWaylandPipewireSelection
              ? t("home.obs.waylandPipewireTooltip")
              : isMonitorSelection ? t("home.obs.monitorCaptureTooltip") : undefined}
          >
            {t(windowEdit ? "home.workspace.changeWindow" : sceneCreating ? "home.workspace.addingGame" : "home.obs.setupCapture")}
          </button>
        </div>
      </div>
    </form>
  );

  /* ---- Render ---------------------------------------------------- */
  return (
    <div className={`tab-panel home-panel ${active ? "active" : ""}`}>
      <div className="gsm-workspace home-desk home-reading-desk" data-reading-focus={readingFocus}>
        <div className="home-session" inert={newCaptureOpen}>
          {hasUserScenes && (
            <header className="home-topbar">
              <section ref={libraryRef} className="home-library" id="home-game-library"
                aria-label={t("home.workspace.library")}>
                <h1 id="home-current-game-heading">
                  <button type="button" className="home-library-toggle" ref={libraryToggleRef}
                    aria-expanded={libraryOpen} aria-controls="home-saved-games"
                    data-setup-target={guideSelectGame || undefined}
                    aria-describedby={guideSelectGame ? "setup-guide-hint" : undefined}
                    onClick={() => { setGameSearch(""); setSwitchError(null); setLibraryOpen(open => !open); }}>
                    <WorkspaceIcon name="general" />
                    <span>{isHelperScene ? t("home.workspace.chooseGame") : selectedScene?.name}</span>
                    <WorkspaceIcon name="chevron" />
                  </button>
                </h1>
                <div id="home-saved-games" className="home-library-popover" hidden={!libraryOpen}>
                  {libraryOpen && <>
                    <div className="home-library-heading">
                      <strong>{t("home.workspace.library")}</strong>
                      <span className="home-library-count">{userScenes.length}</span>
                      <button type="button" className="home-icon-btn" onClick={() => void refreshAll()}
                        aria-label={t("home.obs.refreshScenes")}><WorkspaceIcon name="updates" /></button>
                    </div>
                    {showGameSearch && (
                      <div className="home-library-search">
                        <WorkspaceIcon name="search" />
                        <input
                          type="search"
                          onKeyDown={event => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Enter" && filteredScenes.length === 1) {
                              event.preventDefault();
                              void handleSceneChange(filteredScenes[0]);
                            } else if (event.key === "ArrowDown" || event.key === "Enter") {
                              event.preventDefault();
                              libraryRef.current?.querySelector<HTMLButtonElement>("[data-scene-id]")?.focus();
                            }
                          }}
                          value={gameSearch}
                          placeholder={t("home.workspace.searchGames")}
                          aria-label={t("home.workspace.searchGames")}
                          onChange={(event) => setGameSearch(event.target.value)}
                        />
                      </div>
                    )}
                    {switchError && <p role="alert">{t("home.workspace.switchError", { name: switchError })}</p>}
                    <ul className="home-game-list" onKeyDown={event => {
                      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-scene-id]"));
                      const index = items.indexOf(event.target as HTMLButtonElement);
                      if (index === -1) return;
                      event.preventDefault();
                      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
                        : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
                      items[next].focus();
                    }}>
                      {filteredScenes.map((scene) => (
                        <li key={scene.id} className="home-game-entry">
                          <button
                            type="button"
                            className="home-game-button"
                            data-tip={scene.name}
                            data-tip-if-truncated="span"
                            ref={selectedSceneId === scene.id ? selectedGameRef : null}
                            data-scene-id={scene.id}
                            aria-current={selectedSceneId === scene.id ? "true" : undefined}
                            onClick={() => void handleSceneChange(scene)}
                          >
                            <WorkspaceIcon name="general" />
                            <span>{scene.name}</span>
                          </button>
                          <button type="button" className="home-game-menu-trigger" data-game-menu-id={scene.id}
                            aria-label={t("home.workspace.gameActions", { name: scene.name })}
                            aria-haspopup="menu" aria-expanded={gameMenu?.scene.id === scene.id}
                            aria-controls={gameMenu?.scene.id === scene.id ? "home-game-menu" : undefined}
                            onClick={(event) => setGameMenu(gameMenu?.scene.id === scene.id ? null : { scene, anchor: event.currentTarget })}>
                            <span aria-hidden="true">⋯</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    {filteredScenes.length === 0 && (
                      <p className="home-library-empty" role="status">{t("home.workspace.noMatchingGames")}</p>
                    )}
                  </>}
                </div>
              </section>
              <div className="reader-game-actions">
                {selectedScene && !isHelperScene && (
                  <button
                    type="button"
                    className="home-icon-btn home-active-game-menu-btn"
                    data-active-game-menu
                    aria-label={t("home.workspace.gameActions", { name: selectedScene.name })}
                    aria-haspopup="menu"
                    aria-expanded={gameMenu?.scene.id === selectedScene.id && !libraryOpen}
                    aria-controls={gameMenu?.scene.id === selectedScene.id ? "home-game-menu" : undefined}
                    onClick={(event) => setGameMenu(gameMenu?.scene.id === selectedScene.id ? null : { scene: selectedScene, anchor: event.currentTarget })}
                  >
                    <span aria-hidden="true">⋯</span>
                  </button>
                )}
                <button type="button" className="home-icon-btn home-add-game"
                  aria-label={t("home.workspace.addGame")} aria-haspopup="dialog" aria-controls="home-new-capture"
                  onClick={event => openNewCapture(event.currentTarget)}>
                  <WorkspaceIcon name="add" /><span>{t("home.workspace.addGame")}</span>
                </button>
              </div>
              {selectedScene && !isHelperScene && (
                <>
                  {isWindows && <GameLaunchControls key={selectedScene.id} sceneId={selectedScene.id} active={active} />}
                  <button type="button" className="reader-options-button" ref={gameOptionsRef}
                    aria-expanded={gameOptionsOpen} aria-controls={gameOptionsOpen ? "reader-game-options" : undefined}
                    aria-label={t("reader.gameOptions")}
                    onClick={() => { setCaptureWizardOpen(false); setGameOptionsOpen(open => !open); }}>
                    <WorkspaceIcon name="advanced" /><span>{t("reader.gameOptions")}</span>
                  </button>
                  <button type="button" className="home-session-action-btn" ref={captureTriggerRef}
                    aria-controls={captureWizardOpen ? "reader-capture" : undefined}
                    data-setup-target={guideCapture || undefined}
                    aria-describedby={guideCapture ? "setup-guide-hint" : undefined}
                    aria-expanded={captureWizardOpen}
                    onClick={captureWizardOpen ? handleCaptureWizardClose : handleOpenCaptureWizard}>
                    <span className={`home-activity-dot home-activity-dot--${activity.snapshot.tracks.intake.tone}`} aria-hidden="true" />
                    <span>{t(activity.snapshot.tracks.intake.tone === "neutral" && !captureWizardOpen
                      ? "home.obs.runCaptureWizard" : "home.workspace.capture")}</span>
                  </button>
                </>
              )}
            </header>
          )}
          {gameOptionsOpen && selectedScene && !isHelperScene && (
            <aside className="reader-side-panel reader-game-options" id="reader-game-options" aria-labelledby="reader-options-heading">
              <header className="reader-companion-header">
                <h2 id="reader-options-heading">{t("reader.gameOptions")}</h2>
                <button type="button" className="home-icon-btn" aria-label={t("reader.close")}
                  onClick={() => { setGameOptionsOpen(false); gameOptionsRef.current?.focus(); }}>
                  <WorkspaceIcon name="close" />
                </button>
              </header>
              <div className="reader-options-body">
                <HomeProfileSelector active={active} scene={selectedScene.name} />
                {!gameMetadataLinked && (
                  <button type="button" className="home-text-btn home-link-meta-btn" onClick={async () => {
                    setLinkError(null);
                    try { await invokeIpc("dictionary.linkGame", selectedScene.name); }
                    catch { setLinkError(selectedScene.id); }
                  }}>{t("home.workspace.linkGame")}</button>
                )}
                {linkError === selectedScene.id && <p role="alert">{t("home.workspace.linkGameError")}</p>}
                {/* Windows resolves the executable from the captured game automatically. */}
                {!isWindows && (
                  <div className="home-row">
                    <label className="home-row__label" htmlFor="home-game-exe">
                      {t("home.obs.gameExeLabel")}
                    </label>
                    <div className="home-row__controls">
                      <input
                        id="home-game-exe"
                        className="home-input"
                        type="text"
                        value={gameExePath}
                        placeholder={t("home.obs.gameExePlaceholder")}
                        autoComplete="off"
                        onChange={(e) => { gameExeEdited.current = true; setGameExePath(e.target.value); }}
                        onBlur={(e) => {
                          if (gameExeEdited.current) {
                            void persistGameExePath(e.target.value.trim()).finally(() => { gameExeEdited.current = false; });
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="home-text-btn"
                        onClick={() => void handleBrowseGameExe()}
                      >
                        {t("home.obs.gameExeBrowse")}
                      </button>
                      <button
                        type="button"
                        className="home-text-btn"
                        disabled={gameExeDetecting}
                        onClick={() => void handleAutoDetectGameExe()}
                      >
                        {gameExeDetecting
                          ? t("home.obs.gameExeDetecting")
                          : t("home.obs.gameExeAutoDetect")}
                      </button>
                    </div>
                  </div>
                )}

                {isWindows && (selectedSceneCaptureMode || windowsDetectedExe) && (
                  <div className="home-game-details__meta">
                    {selectedSceneCaptureMode && (
                      <span className="home-meta-chip">
                        {t(selectedSceneCaptureMode === "window_capture" ? "home.obs.captureModeWindow" : "home.obs.captureModeGame")}
                      </span>
                    )}
                    {windowsDetectedExe && (
                      <span
                        className="home-meta-chip home-game-executable"
                        data-tip={!nativeCapture ? t("home.obs.gameExeWindowsTooltip") : undefined}
                      >
                        {windowsDetectedExe}
                      </span>
                    )}
                  </div>
                )}

                {isWindows && selectedScene && !isHelperScene && (
                  <GameBackgroundSettings sceneId={selectedScene.id} active={active && gameOptionsOpen} />
                )}
                <HomeActivityCard snapshot={activity.snapshot} historyOpen={activityHistoryOpen} onOpenHistory={openActivityHistory} />
              </div>
            </aside>
          )}
          <div className="home-bottom-bar" inert={newCaptureOpen}>
            <section className="home-status-card" aria-label={t("home.workspace.connections")}>
              {nativeCapture && <NativeReplayStatus key={selectedScene?.id} active={active}
                game={isHelperScene ? null : selectedScene} />}
              <div className="home-status-grid">
                {(!gsmReady || statusError || wordsProcessing.length > 0) && <StatusPill
                  icon="capture"
                  label={t("home.status.gsm")}
                  text={gsmText}
                  variant={gsmVariant}
                  tooltip={gsmTooltip}
                />}
                {!nativeCapture && <StatusPill
                  icon="general"
                  label={t("home.status.obs")}
                  text={obsOk ? t("home.status.connected") : t("home.status.disconnected")}
                  variant={obsOk ? "ok" : "bad"}
                  tooltip={obsOk ? t("home.status.tooltipObsConnected") : t("home.status.tooltipObsDisconnected")}
                  onClick={openOBS}
                  clickable
                />}
                <StatusPill
                  icon="backups"
                  label={t("home.status.anki")}
                  text={ankiText}
                  variant={ankiOk ? "ok" : "neutral"}
                  tooltip={ankiTooltip}
                  onClick={offerBeacon ? openAnkiBeaconModal : openAnkiSettings}
                  clickable
                />
                {showClipboardStatus && (
                  <StatusPill
                    icon="layout"
                    label={t("home.status.clipboard")}
                    text={clipText}
                    variant={clipEnabled ? "ok" : "neutral"}
                    tooltip={clipTooltip}
                  />
                )}
              </div>
            </section>
            <div className="reader-utilities">
              {!isTauri && <button type="button" className="home-text-btn home-settings-link" onClick={openGSMSettings}>{t("home.actions.gsmSettings")}</button>}
              <button type="button" className="reader-history-button" aria-haspopup="dialog"
                aria-expanded={activityHistoryOpen} onClick={event => openActivityHistory(event.currentTarget)}>
                <WorkspaceIcon name="activity" />
                {t("home.activity.title")}
              </button>
              {overlaySection}
            </div>
          </div>
        </div>
        <div className="home-reading-surface" inert={newCaptureOpen}>
          {inlinePicker ? setupSection : !hasUserScenes ? (
            <section className="home-empty-game" id="home-game-library" aria-labelledby="home-empty-game-heading">
              <div className="home-start">
                <span className="home-start-icon"><WorkspaceIcon name="general" /></span>
                <h1 id="home-empty-game-heading" className="home-library-empty">
                  {t(scenesLoading ? "home.obs.loading" : libraryError ? "home.workspace.libraryError" : "home.workspace.noGames")}
                </h1>
                {!scenesLoading && <>
                  <p className="home-empty-game__hint">
                    {t(libraryError ? "home.workspace.libraryRetry" : "home.workspace.emptyGameHint")}
                  </p>
                  <div className="home-start-actions">
                    <button type="button" ref={emptyAddGameRef} className="ws-primary home-add-game"
                      data-setup-target={guideAddGame || undefined}
                      aria-describedby={guideAddGame ? "setup-guide-hint" : undefined}
                      aria-haspopup="dialog" aria-controls="home-new-capture"
                      onClick={event => openNewCapture(event.currentTarget)}>
                      {t("home.workspace.addGame")}
                    </button>
                    {onOpenSetup && <button type="button" onClick={onOpenSetup}>
                      {t("onboarding.openSetup")}
                    </button>}
                  </div>
                  <div className="home-start-links">
                    <button type="button" onClick={openTexthooker}>{t("reader.browser")}</button>
                    <button type="button" onClick={() => void refreshAll()}>
                      <WorkspaceIcon name="updates" />{t("home.obs.refreshScenes")}
                    </button>
                  </div>
                </>}
              </div>
            </section>
          ) : (
            <ReadingPane
              active={active}
              focus={readingFocus}
              gameName={!isHelperScene && selectedScene ? selectedScene.name : ""}
              onToggleFocus={toggleReadingFocus}
              onOpenBrowser={openTexthooker}
            />
          )}
        </div>
        {active && captureWizardOpen && !readingFocus && !isHelperScene && selectedScene &&
          (!captureWizardScene || selectedScene.id === captureWizardScene.id) && (
          <ReaderCapturePanel key={`${selectedScene.id}:${windowRevision}`} initialScene={captureWizardScene ?? selectedScene}
            automatic={automaticCaptureSetup} nativeCapture={nativePreference} onChangeWindow={openWindowEdit}
            status={resolveActivityText(activity.snapshot.tracks.intake.status, t)}
            warning={["warning", "error"].includes(activity.snapshot.tracks.intake.tone)}
            onNavigateTab={onNavigateTab} onClose={handleCaptureWizardClose} />
        )}
        {active && newCaptureOpen && <AddGameDialog busy={sceneCreating} returnFocus={addGameTriggerRef.current} onClose={() => setNewCaptureOpen(false)}>{setupSection}</AddGameDialog>}
      </div>

      {gameMenu && <HomeGameMenu key={gameMenu.scene.id} scene={gameMenu.scene} anchor={gameMenu.anchor} current={gameMenu.scene.id === selectedSceneId}
        onClose={closeGameMenu} onRename={setRenameTarget} onChangeWindow={openWindowEdit} onRemove={handleRemoveScene}
        onSwitchCaptureMode={nativePreference === false ? handleSwitchCaptureMode : undefined} onCaptureWizard={handleOpenCaptureWizard} />}

      {/* Rename modal */}
      {renameTarget && (
        <RenameModal
          scene={renameTarget}
          onClose={() => setRenameTarget(null)}
          onConfirm={(name) => void handleRenameConfirm(name)}
        />
      )}
      {ankiBeaconModalOpen && (
        <AnkiBeaconModal
          beaconConnected={ankiBeaconOk}
          onClose={closeAnkiBeaconModal}
        />
      )}
      {activityHistoryOpen && (
        <ActivityHistoryDialog
          snapshot={activity.snapshot}
          returnFocus={activityTriggerRef.current}
          onClose={closeActivityHistory}
          onClear={() => void activity.clearHistory()}
          onNavigateTab={onNavigateTab}
        />
      )}
    </div>
  );
}
