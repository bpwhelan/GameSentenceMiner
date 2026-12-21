import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invokeIpc, onIpc, sendIpc } from "../../lib/ipc";
import { DEFAULT_VISIBLE_TABS, isControlledTab, type ControlledTab } from "../../../../shared/desktopTabs";
import type {
  AppSettings,
  UpdateStatusSnapshot,
  UpdateTargetStatus,
  WindowCloseAction,
} from "../../types/models";
import type { MiningDestination, SettingsCatalogAction } from "../../types/settings";
import {
  filterSettingsCatalogEntries,
  performSettingsCatalogAction,
  SETTINGS_CATALOG,
  SETTINGS_CATALOG_I18N_KEYS,
} from "./settingsCatalog";
import { intlLocale, SUPPORTED_LOCALES, useLocale, useTranslation } from "../../i18n";
import { WorkspaceIcon, WorkspaceNavigation } from "../Workspace";
import "./SettingsTab.css";
import type { SettingsCatalogEntry, SettingsCatalogOwner } from "../../types/settings";
import {
  applyTheme,
  DEFAULT_THEME,
  normalizeTheme,
  setShowTitlebarThemeButton,
  THEME_CHANGED_EVENT,
  THEME_GROUPS,
} from "../../lib/theme";
import { setSeasonalEffectsDisabled } from "../../lib/seasonal";
import { GpuSettings } from "./GpuSettings";
import { NotificationSettings } from "./NotificationSettings";
import { PythonSettings } from "./PythonSettings";
import { ResourceUsage } from "./ResourceUsage";
import { MiningSettings } from "./MiningSettings";
import { NativeReplaySetting } from "./NativeReplay";
import { RemoteCaptureSetting } from "./RemoteCaptureSetting";
import { ObsUpdates } from "./ObsUpdates";
import { DictionarySettings } from "./DictionarySettings";
import {
  APP_UPDATE_STATUS_CHANNEL,
  formatUpdateBytes,
  type AppUpdateStatus,
} from "../../../../shared/app_update";
import {
  SETTINGS_BACKUP_CATEGORY_IDS,
  type SettingsBackupCategoryId,
} from "../../../../shared/settings_backup";

const ACTION_I18N_KEYS: Record<string, string> = {
  "current-tab": "settings.catalog.alreadyOnScreen",
  "open-gsm-settings": "settings.catalog.openGSMSettings",
  "open-text-processing": "settings.catalog.openTextProcessing",
  "open-overlay-settings": "settings.catalog.openOverlaySettings",
};

const LOCATION_I18N_KEYS: Record<SettingsCatalogOwner, string> = {
  electron: "settings.catalog.locationElectron",
  python: "settings.catalog.locationPython",
  overlay: "settings.catalog.locationOverlay",
};

const DEFAULT_SETTINGS: AppSettings = {
  autoUpdateGSMApp: false,
  pullPreReleases: false,
  iconStyle: "gsm",
  startConsoleMinimized: false,
  customPythonPackage: "GameSentenceMiner",
  runOverlayOnStartup: false,
  runOverlayWithActiveGame: false,
  windowCloseAction: "ask",
  quitOnWindowClose: false,
  textCaptureWizardEnabled: true,
  visibleTabs: DEFAULT_VISIBLE_TABS,
  statsEndpoint: "overview",
  statsView: "native",
  databaseBackupEnabled: false,
  databaseBackupDirectory: "",
  databaseBackupRetentionCount: 2,
  singlePort: 7275,
  locale: "en",
  theme: DEFAULT_THEME,
  showTitlebarThemeButton: true,
  seasonalEffectsDisabled: false,
};

const DEFAULT_UPDATE_STATUS: UpdateStatusSnapshot = {
  backend: {
    currentVersion: null,
    latestVersion: null,
    updateAvailable: false,
    checkedAt: null,
    error: null,
    checking: false,
  },
  app: {
    currentVersion: "",
    latestVersion: null,
    updateAvailable: false,
    checkedAt: null,
    error: null,
    checking: false,
    channel: "latest",
  },
  anyUpdateInProgress: false,
};

const VISIBLE_TAB_OPTIONS: Array<{ id: ControlledTab; labelKey: string }> = [
  { id: "speech", labelKey: "speechRecognition.title" },
  { id: "launcher", labelKey: "settings.visibility.tabGameSettings" },
  { id: "stats", labelKey: "settings.visibility.tabStats" },
  { id: "console", labelKey: "settings.visibility.tabConsole" },
];

const STATS_ENDPOINT_OPTIONS = [
  { value: "overview", labelKey: "settings.workspace.statsOverview" },
  { value: "stats", labelKey: "settings.workspace.statsReading" },
  { value: "goals", labelKey: "settings.workspace.statsGoals" },
  { value: "anki_stats", labelKey: "settings.workspace.statsAnki" },
  { value: "search", labelKey: "settings.workspace.statsSearch" },
];

type SettingsView = "dictionary" | "obs" | "general" | "notifications" | "gpu" | "python" | "layout" | "updates" | "backups" | "storage" | "resources";
const SETTINGS_VIEWS = [
  {
    id: "general",
    labelKey: "settings.workspace.general",
  },
  { id: "dictionary", labelKey: "settings.dictionary.title" },
  { id: "layout", labelKey: "settings.workspace.layout" },
  { id: "notifications", labelKey: "settings.notifications.title" },
  { id: "gpu", labelKey: "settings.gpu.title" },
  { id: "obs", labelKey: "nativeReplay.settingsTitle" },
  { id: "updates", labelKey: "settings.updates.title" },
  { id: "backups", labelKey: "settings.backup.title" },
  { id: "python", labelKey: "settings.python.title" },
  { id: "resources", labelKey: "settings.resources.title" },
  {
    id: "storage",
    labelKey: "settings.dataFolder.title",
  },
] as const;
const GENERAL_PAGES = new Set<SettingsView>(["layout", "updates", "gpu", "python"]);

const LOCAL_SETTINGS_TARGETS: Record<string, { view: SettingsView; focusId: string }> = {
  "desktop-dictionary": { view: "dictionary", focusId: "settings-view-dictionary" },
  "desktop-notifications": { view: "notifications", focusId: "settings-view-notifications" },
  "desktop-appearance-startup": { view: "general", focusId: "icon-style" },
  "desktop-tabs-and-stats": { view: "layout", focusId: "settings-view-layout" },
  "desktop-updates": { view: "updates", focusId: "auto-update-gsm" },
  "desktop-gpu": { view: "gpu", focusId: "settings-view-gpu" },
  "desktop-python": { view: "python", focusId: "settings-view-python" },
  "desktop-backups": { view: "backups", focusId: "settings-view-backups" },
  "desktop-data-folder": { view: "storage", focusId: "settings-view-storage" },
};

const SETTINGS_QUICK_LINK_IDS = [
  "gsm-key-settings",
  "gsm-anki",
  "gsm-audio",
  "gsm-screenshot",
  "overlay-display-hotkeys",
  "overlay-gamepad",
];

const SETTINGS_BACKUP_PROGRESS_CHANNEL = "settings-backup-progress";
const DATA_RELOCATE_PROGRESS_CHANNEL = "data.relocate.progress";

interface SettingsTabProps {
  destination?: MiningDestination;
  requestedView?: { view: "obs" | "python"; nonce: number } | null;
  active: boolean;
  onRequestConsole?: () => void;
  onOpenSetup?: () => void;
}

interface SettingsBackupResult {
  success?: boolean;
  canceled?: boolean;
  error?: string;
  filePath?: string;
  fileCount?: number;
  restartRequired?: boolean;
}

interface DataRelocateResult {
  success?: boolean;
  canceled?: boolean;
  error?: string;
}

type DataRelocateProgressPhase = "validating" | "copying" | "finalizing" | "done";

const DATA_RELOCATE_PHASE_I18N_KEYS: Record<DataRelocateProgressPhase, string> = {
  validating: "settings.dataFolder.progress.validating",
  copying: "settings.dataFolder.progress.copying",
  finalizing: "settings.dataFolder.progress.finalizing",
  done: "settings.dataFolder.progress.done",
};

type SettingsBackupOperation = "create" | "restore";

type SettingsBackupProgressPhase =
  | "scanning"
  | "archiving"
  | "extracting"
  | "stopping-obs"
  | "stopping-python"
  | "restoring"
  | "restarting-python"
  | "done"
  | "error";

interface SettingsBackupProgressEvent {
  operation: SettingsBackupOperation;
  phase: SettingsBackupProgressPhase;
  fileName?: string;
  completed?: number;
  total?: number;
  progress?: number | null;
}

const BACKUP_PROGRESS_PHASE_I18N_KEYS: Record<SettingsBackupProgressPhase, string> = {
  scanning: "settings.backup.progress.scanning",
  archiving: "settings.backup.progress.archiving",
  extracting: "settings.backup.progress.extracting",
  "stopping-obs": "settings.backup.progress.stoppingObs",
  "stopping-python": "settings.backup.progress.stoppingPython",
  restoring: "settings.backup.progress.restoring",
  "restarting-python": "settings.backup.progress.restartingPython",
  done: "settings.backup.progress.done",
  error: "settings.backup.progress.error",
};

interface BackupSelectionNode {
  id: string;
  labelKey: string;
  category?: SettingsBackupCategoryId;
  children?: BackupSelectionNode[];
}

function getBackupSelectionTree(isWindows: boolean): BackupSelectionNode[] {
  const settingsChildren: BackupSelectionNode[] = [
    {
      id: "python-settings",
      category: "python-settings",
      labelKey: "settings.backup.categories.pythonSettings",
    },
    {
      id: "desktop-settings",
      category: "desktop-settings",
      labelKey: "settings.backup.categories.desktopSettings",
    },
    {
      id: "overlay-settings",
      category: "overlay-settings",
      labelKey: "settings.backup.categories.overlaySettings",
    },
    {
      id: "scene-config",
      category: "scene-config",
      labelKey: "settings.backup.categories.sceneConfig",
    },
    {
      id: "ocr-configs",
      category: "ocr-configs",
      labelKey: "settings.backup.categories.ocrConfigs",
    },
    ...(isWindows
      ? [
          {
            id: "obs-config",
            category: "obs-config" as const,
            labelKey: "settings.backup.categories.obsConfig",
          },
        ]
      : []),
    {
      id: "text-hook-settings",
      category: "text-hook-settings",
      labelKey: "settings.backup.categories.textHookSettings",
    },
    {
      id: "window-layouts",
      category: "window-layouts",
      labelKey: "settings.backup.categories.windowLayouts",
    },
  ];

  return [
    {
      id: "all",
      labelKey: "settings.backup.categories.all",
      children: [
        {
          id: "database",
          category: "database",
          labelKey: "settings.backup.categories.database",
        },
        {
          id: "settings",
          labelKey: "settings.backup.categories.settings",
          children: settingsChildren,
        },
        {
          id: "yomitan",
          category: "yomitan",
          labelKey: "settings.backup.categories.yomitan",
        },
        {
          id: "customizations",
          labelKey: "settings.backup.categories.customizations",
          children: [
            {
              id: "plugins",
              category: "plugins",
              labelKey: "settings.backup.categories.plugins",
            },
            {
              id: "agent-scripts",
              category: "agent-scripts",
              labelKey: "settings.backup.categories.agentScripts",
            },
            {
              id: "user-scripts",
              category: "user-scripts",
              labelKey: "settings.backup.categories.userScripts",
            },
          ],
        },
      ],
    },
  ];
}

function getBackupNodeCategories(node: BackupSelectionNode): SettingsBackupCategoryId[] {
  if (node.category) {
    return [node.category];
  }
  return (node.children ?? []).flatMap(getBackupNodeCategories);
}

interface BackupSelectionTreeNodeProps {
  node: BackupSelectionNode;
  selected: ReadonlySet<SettingsBackupCategoryId>;
  disabled: boolean;
  onToggle: (categories: SettingsBackupCategoryId[], checked: boolean) => void;
}

function BackupSelectionTreeNode({
  node,
  selected,
  disabled,
  onToggle,
}: BackupSelectionTreeNodeProps) {
  const t = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const categories = getBackupNodeCategories(node);
  const selectedCount = categories.filter((category) => selected.has(category)).length;
  const checked = categories.length > 0 && selectedCount === categories.length;
  const indeterminate = selectedCount > 0 && !checked;

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  return (
    <div
      className="settings-backup-tree-node"
      role="treeitem"
      aria-checked={indeterminate ? "mixed" : checked}
    >
      <label className="settings-backup-tree-label">
        <input
          ref={inputRef}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onToggle(categories, event.currentTarget.checked)}
        />
        <span>{t(node.labelKey)}</span>
      </label>
      {node.children?.length ? (
        <div
          className="settings-backup-tree-children"
          role="group"
        >
          {node.children.map((child) => (
            <BackupSelectionTreeNode
              key={child.id}
              node={child}
              selected={selected}
              disabled={disabled}
              onToggle={onToggle}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function normalizeSettings(value: Partial<AppSettings> | null | undefined): AppSettings {
  if (!value) {
    return { ...DEFAULT_SETTINGS };
  }

  const visibleTabs = Array.isArray(value.visibleTabs)
    ? value.visibleTabs.filter(isControlledTab)
    : DEFAULT_SETTINGS.visibleTabs;
  const windowCloseAction: WindowCloseAction =
    value.windowCloseAction === "ask" ||
    value.windowCloseAction === "tray" ||
    value.windowCloseAction === "quit"
      ? value.windowCloseAction
      : value.quitOnWindowClose
        ? "quit"
        : "ask";

  return {
    ...DEFAULT_SETTINGS,
    ...value,
    visibleTabs,
    windowCloseAction,
    quitOnWindowClose: windowCloseAction === "quit",
    customPythonPackage: value.customPythonPackage || DEFAULT_SETTINGS.customPythonPackage,
    statsEndpoint: value.statsEndpoint || DEFAULT_SETTINGS.statsEndpoint,
    statsView: value.statsView === "webapp" ? "webapp" : "native",
    databaseBackupDirectory:
      typeof value.databaseBackupDirectory === "string"
        ? value.databaseBackupDirectory
        : DEFAULT_SETTINGS.databaseBackupDirectory,
    databaseBackupRetentionCount:
      typeof value.databaseBackupRetentionCount === "number" &&
      Number.isFinite(value.databaseBackupRetentionCount)
        ? Math.max(1, Math.min(1000, Math.trunc(value.databaseBackupRetentionCount)))
        : DEFAULT_SETTINGS.databaseBackupRetentionCount,
    locale: value.locale || DEFAULT_SETTINGS.locale,
    theme: value.theme || DEFAULT_SETTINGS.theme,
    showTitlebarThemeButton: value.showTitlebarThemeButton !== false,
    seasonalEffectsDisabled: value.seasonalEffectsDisabled === true,
  };
}

function toggleValue(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value];
}

function formatCheckedAt(value: string | null, localeTag: string): string | null {
  if (!value) {
    return null;
  }

  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) {
    return null;
  }

  return timestamp.toLocaleString(localeTag);
}

function getDisplayCurrentVersion(status: UpdateTargetStatus, unknownLabel: string): string {
  return status.currentVersion && status.currentVersion.trim().length > 0
    ? status.currentVersion
    : unknownLabel;
}

function getDisplayLatestVersion(_label: "backend" | "app", status: UpdateTargetStatus): string {
  if (status.latestVersion && status.latestVersion.trim().length > 0) {
    return status.latestVersion;
  }

  return "Unknown";
}

function isSettingsBackupOperation(value: unknown): value is SettingsBackupOperation {
  return value === "create" || value === "restore";
}

function isSettingsBackupProgressPhase(value: unknown): value is SettingsBackupProgressPhase {
  return (
    value === "scanning" ||
    value === "archiving" ||
    value === "extracting" ||
    value === "stopping-obs" ||
    value === "stopping-python" ||
    value === "restoring" ||
    value === "restarting-python" ||
    value === "done" ||
    value === "error"
  );
}

function normalizeProgressNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(1, value));
}

function normalizeDataRelocatePhase(value: unknown): DataRelocateProgressPhase | null {
  if (!value || typeof value !== "object" || !("phase" in value)) {
    return null;
  }
  const phase = (value as { phase?: unknown }).phase;
  return phase === "validating" || phase === "copying" || phase === "finalizing" || phase === "done"
    ? phase
    : null;
}

function normalizeOptionalCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function normalizeSettingsBackupProgress(value: unknown): SettingsBackupProgressEvent | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const payload = value as Partial<SettingsBackupProgressEvent>;
  if (
    !isSettingsBackupOperation(payload.operation) ||
    !isSettingsBackupProgressPhase(payload.phase)
  ) {
    return null;
  }

  return {
    operation: payload.operation,
    phase: payload.phase,
    fileName: typeof payload.fileName === "string" ? payload.fileName : undefined,
    completed: normalizeOptionalCount(payload.completed),
    total: normalizeOptionalCount(payload.total),
    progress: normalizeProgressNumber(payload.progress),
  };
}

export function SettingsTab({ active: tabActive, destination, requestedView, onRequestConsole, onOpenSetup }: SettingsTabProps) {
  const t = useTranslation();
  const platform = window.gsmEnv?.platform ?? "win32";
  const isWindows = platform === "win32";
  const pythonBackend = window.gsmEnv?.pythonBackend !== false;
  const hasResourceUsage = isWindows && window.gsmEnv?.shell === "tauri" && Boolean(window.__GSM_INVOKE__);
  const backupSelectionTree = useMemo(() => getBackupSelectionTree(isWindows), [isWindows]);
  const [currentLocale, setCurrentLocale] = useLocale();

  const [workspaceView, setWorkspaceView] = useState<SettingsView>("general");
  const nativeEditor = window.gsmEnv?.shell === "tauri";
  const [isDevBuild, setIsDevBuild] = useState(false);
  const [settingsSearchQuery, setSettingsSearchQuery] = useState("");
  const [category, setCategory] = useState<"desktop" | "mining">("desktop");
  const [miningVisited, setMiningVisited] = useState(false);
  const [miningDestination, setMiningDestination] = useState<MiningDestination>();
  const [obsDestination, setObsDestination] = useState<MiningDestination>();
  const active = tabActive && category === "desktop";
  const capturePageActive = active && !settingsSearchQuery.trim() && workspaceView === "obs";
  const openMining = useCallback((next?: MiningDestination) => {
    setMiningVisited(true);
    setCategory("mining");
    setSettingsSearchQuery("");
    if (next && (next.root || next.subtab)) setMiningDestination(next);
  }, []);
  useEffect(() => {
    if (!destination) return;
    if (destination.root === "obs") {
      setCategory("desktop");
      setWorkspaceView("obs");
      setObsDestination(destination);
      setSettingsSearchQuery("");
    } else {
      openMining(destination);
    }
  }, [destination, openMining]);
  const [obsVisited, setObsVisited] = useState(false);
  useEffect(() => {
    if (!requestedView) return;
    if (requestedView.view === "obs") {
      setCategory("desktop");
      setWorkspaceView("obs");
      setSettingsSearchQuery("");
    } else if (requestedView.view === "python" && pythonBackend) {
      setCategory("desktop");
      setWorkspaceView("python");
      setSettingsSearchQuery("");
    }
  }, [requestedView, pythonBackend]);
  useEffect(() => {
    const open = () => {
      setCategory("desktop");
      setWorkspaceView("obs");
      setSettingsSearchQuery("");
    };
    window.addEventListener("gsm-open-obs-settings", open);
    return () => window.removeEventListener("gsm-open-obs-settings", open);
  }, []);
  useEffect(() => {
    if (workspaceView === "obs") setObsVisited(true);
  }, [workspaceView]);
  useEffect(() => {
    if (!pythonBackend) return;
    const openPython = () => {
      setCategory("desktop");
      setWorkspaceView("python");
      setSettingsSearchQuery("");
    };
    window.addEventListener("gsm-open-python-settings", openPython);
    return () => window.removeEventListener("gsm-open-python-settings", openPython);
  }, [pythonBackend]);
  const pendingFocusRef = useRef<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [customPackageDraft, setCustomPackageDraft] = useState(
    DEFAULT_SETTINGS.customPythonPackage,
  );
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusSnapshot>(DEFAULT_UPDATE_STATUS);
  const [updateMessage, setUpdateMessage] = useState<string | null>(null);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [isStartingDownload, setIsStartingDownload] = useState(false);
  const [isApplyingUpdates, setIsApplyingUpdates] = useState(false);
  const [isLoadingReleaseNotes, setIsLoadingReleaseNotes] = useState(false);
  const [hubMessage, setHubMessage] = useState<string | null>(null);
  const [backupMessage, setBackupMessage] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState<"create" | "restore" | null>(null);
  const [backupProgress, setBackupProgress] = useState<SettingsBackupProgressEvent | null>(null);
  const [selectedBackupCategories, setSelectedBackupCategories] = useState<
    Set<SettingsBackupCategoryId>
  >(() => new Set(getBackupNodeCategories(getBackupSelectionTree(isWindows)[0])));
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [defaultDataDir, setDefaultDataDir] = useState<string | null>(null);
  const [dataPointerPath, setDataPointerPath] = useState<string | null>(null);
  const [dataRelocationBusy, setDataRelocationBusy] = useState<"change" | "restore" | null>(null);
  const [dataRelocationMessage, setDataRelocationMessage] = useState<string | null>(null);
  const [dataRelocationPhase, setDataRelocationPhase] = useState<DataRelocateProgressPhase | null>(
    null,
  );

  const isInitializedRef = useRef(false);

  const toggleBackupCategories = useCallback(
    (categories: SettingsBackupCategoryId[], checked: boolean) => {
      setSelectedBackupCategories((current) => {
        const next = new Set(current);
        for (const category of categories) {
          if (checked) {
            next.add(category);
          } else {
            next.delete(category);
          }
        }
        return next;
      });
    },
    [],
  );

  const persistSettings = useCallback(
    async (nextSettings: AppSettings, iconStyleChanged = false) => {
      if (iconStyleChanged) {
        sendIpc("settings.iconStyleChanged", nextSettings.iconStyle);
      }
      const result = await invokeIpc<{
        success?: boolean;
        settings?: Partial<AppSettings> & { isDev?: boolean };
      }>("settings.saveSettings", nextSettings);

      if (result?.settings) {
        if (typeof result.settings.isDev === "boolean") {
          setIsDevBuild(result.settings.isDev);
        }
        const normalized = normalizeSettings(result.settings);
        setSettings(normalized);
        setCustomPackageDraft(normalized.customPythonPackage);
      }
    },
    [],
  );

  const patchSettings = useCallback(
    (
      patch: Partial<AppSettings> | ((current: AppSettings) => Partial<AppSettings>),
      options?: { iconStyleChanged?: boolean },
    ) => {
      setSettings((current) => {
        const resolvedPatch = typeof patch === "function" ? patch(current) : patch;
        const next = { ...current, ...resolvedPatch };

        if (isInitializedRef.current) {
          void persistSettings(next, options?.iconStyleChanged);
        }

        return next;
      });
    },
    [persistSettings],
  );

  useEffect(() => {
    if (!active) {
      return;
    }

    const load = async () => {
      try {
        const fetchedSettings = await invokeIpc<Partial<AppSettings> & { isDev?: boolean }>(
          "settings.getSettings",
        );
        setIsDevBuild(Boolean(fetchedSettings?.isDev));
        const normalized = normalizeSettings(fetchedSettings);
        setSettings(normalized);
        setCustomPackageDraft(normalized.customPythonPackage);
        setCurrentLocale(normalized.locale);
      } catch (error) {
        console.error("Failed to load settings:", error);
      } finally {
        isInitializedRef.current = true;
      }
    };

    void load();
  }, [active]);

  useEffect(() => {
    const offCloseAction = onIpc("settings.windowCloseActionChanged", (_event, nextAction) => {
      if (nextAction === "ask" || nextAction === "tray" || nextAction === "quit") {
        setSettings((current) =>
          current.windowCloseAction === nextAction
            ? current
            : {
                ...current,
                windowCloseAction: nextAction,
                quitOnWindowClose: nextAction === "quit",
              },
        );
      }
    });
    const syncTheme = (nextTheme: string) => {
      const normalized = normalizeTheme(nextTheme);
      setSettings((current) =>
        current.theme === normalized ? current : { ...current, theme: normalized },
      );
    };
    const onThemeEvent = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail === "string") syncTheme(detail);
    };
    window.addEventListener(THEME_CHANGED_EVENT, onThemeEvent);
    const offTheme = onIpc("settings.themeChanged", (_event, nextTheme) => {
      if (typeof nextTheme === "string") syncTheme(nextTheme);
    });
    const offThemeButton = onIpc("settings.showTitlebarThemeButtonChanged", (_event, visible) => {
      if (typeof visible === "boolean") {
        setSettings((current) =>
          current.showTitlebarThemeButton === visible
            ? current
            : { ...current, showTitlebarThemeButton: visible },
        );
      }
    });
    return () => {
      offCloseAction();
      window.removeEventListener(THEME_CHANGED_EVENT, onThemeEvent);
      offTheme();
      offThemeButton();
    };
  }, []);

  useEffect(() => {
    if (!active) {
      return;
    }

    void Promise.all([
      invokeIpc<string>("data.getCurrentDir"),
      invokeIpc<string>("data.getDefaultDir"),
      invokeIpc<string>("data.getPointerPath"),
    ])
      .then(([currentDir, originalDir, pointerPath]) => {
        if (typeof currentDir === "string") {
          setDataDir(currentDir);
        }
        if (typeof originalDir === "string") {
          setDefaultDataDir(originalDir);
        }
        if (typeof pointerPath === "string") {
          setDataPointerPath(pointerPath);
        }
      })
      .catch((error) => {
        console.error("Failed to load GSM data folder:", error);
        setDataRelocationMessage(
          t("settings.dataFolder.loadFailed", {
            error: error instanceof Error ? error.message : t("settings.dataFolder.unknownError"),
          }),
        );
      });
  }, [active]);

  const loadUpdateStatus = useCallback(async (refresh = false) => {
    const channel = refresh ? "settings.checkForUpdates" : "settings.getUpdateStatus";

    try {
      const nextStatus = await invokeIpc<UpdateStatusSnapshot | null>(channel);
      if (nextStatus) {
        setUpdateStatus(nextStatus);
        setUpdateMessage(null);
      }
    } catch (error) {
      console.error("Failed to load update status:", error);
      setUpdateMessage(error instanceof Error ? error.message : t("settings.updates.loadFailed"));
    }
  }, [t]);

  useEffect(() => {
    if (!active) {
      return;
    }

    void loadUpdateStatus(false);
  }, [active, loadUpdateStatus]);

  useEffect(
    () =>
      onIpc(APP_UPDATE_STATUS_CHANNEL, (_event, payload) => {
        const appStatus = payload as AppUpdateStatus | null;
        if (!appStatus || typeof appStatus !== "object") {
          return;
        }
        setUpdateStatus((previous) => ({
          ...previous,
          app: appStatus,
          anyUpdateInProgress: Boolean(
            appStatus.checking ||
              appStatus.downloading ||
              appStatus.installing ||
              previous.backend.checking,
          ),
        }));
        if (appStatus.downloading || appStatus.downloaded) {
          setUpdateMessage(null);
        }
      }),
    [],
  );

  const openGsmSettings = async () => {
    await invokeIpc("settings.openGSMSettings");
  };

  const handleCatalogAction = useCallback(async (action: SettingsCatalogAction) => {
    const result = await performSettingsCatalogAction(action);
    const maybeResult =
      result && typeof result === "object" ? (result as { success?: boolean }) : null;

    if (action.type === "open-overlay-settings" && maybeResult?.success === false) {
      setHubMessage(t("settings.hub.overlayNotAvailable"));
      return;
    }

    setHubMessage(null);
  }, []);

  const selectDatabaseBackupDirectory = useCallback(async () => {
    const result = await invokeIpc<{ canceled?: boolean; directory?: string }>(
      "settings.selectDatabaseBackupDirectory",
    );
    if (!result?.canceled && typeof result?.directory === "string") {
      patchSettings({ databaseBackupDirectory: result.directory });
    }
  }, [patchSettings]);

  const checkForUpdates = useCallback(async () => {
    setIsCheckingUpdates(true);
    setUpdateMessage(null);
    try {
      const nextStatus = await invokeIpc<UpdateStatusSnapshot | null>("settings.checkForUpdates");
      if (nextStatus) {
        setUpdateStatus(nextStatus);
      }
    } catch (error) {
      console.error("Failed to check for updates:", error);
      setUpdateMessage(error instanceof Error ? error.message : t("settings.updates.checkFailed"));
    } finally {
      setIsCheckingUpdates(false);
    }
  }, [t]);

  const downloadAppUpdate = useCallback(async () => {
    setIsStartingDownload(true);
    setUpdateMessage(null);
    try {
      const targetVersion = updateStatus.app.latestVersion?.trim();
      const nextAppStatus = targetVersion
        ? await invokeIpc<AppUpdateStatus | null>("settings.downloadAppUpdate", targetVersion)
        : await invokeIpc<AppUpdateStatus | null>("settings.downloadAppUpdate");
      if (nextAppStatus) {
        setUpdateStatus((previous) => ({
          ...previous,
          app: nextAppStatus,
          anyUpdateInProgress: Boolean(
            nextAppStatus.checking ||
              nextAppStatus.downloading ||
              nextAppStatus.installing ||
              previous.backend.checking,
          ),
        }));
      }
    } catch (error) {
      console.error("Failed to download update:", error);
      setUpdateMessage(error instanceof Error ? error.message : t("app.update.downloadFailed"));
    } finally {
      setIsStartingDownload(false);
    }
  }, [t, updateStatus.app.latestVersion]);

  const restartToUpdate = useCallback(async () => {
    setIsApplyingUpdates(true);
    setUpdateMessage(null);
    try {
      const targetVersion = (
        updateStatus.app.downloadedVersion ?? updateStatus.app.latestVersion
      )?.trim();
      const nextAppStatus = targetVersion
        ? await invokeIpc<AppUpdateStatus | null>("settings.installAppUpdate", targetVersion)
        : await invokeIpc<AppUpdateStatus | null>("settings.installAppUpdate");
      if (nextAppStatus) {
        setUpdateStatus((previous) => ({
          ...previous,
          app: nextAppStatus,
          anyUpdateInProgress: Boolean(
            nextAppStatus.checking ||
              nextAppStatus.downloading ||
              nextAppStatus.installing ||
              previous.backend.checking,
          ),
        }));
      }
    } catch (error) {
      console.error("Failed to restart and apply update:", error);
      setUpdateMessage(error instanceof Error ? error.message : t("app.update.installFailed"));
    } finally {
      setIsApplyingUpdates(false);
      void loadUpdateStatus(false);
    }
  }, [loadUpdateStatus, t, updateStatus.app.downloadedVersion, updateStatus.app.latestVersion]);

  const showUpdateChangelogPreview = useCallback(async () => {
    const fromVersion = updateStatus.app.currentVersion?.trim() ?? "";
    const toVersion = (
      updateStatus.app.downloadedVersion ?? updateStatus.app.latestVersion
    )?.trim() ?? "";
    if (!fromVersion || !toVersion) {
      setUpdateMessage(t("settings.updates.releaseNotesUnavailable"));
      return;
    }

    setIsLoadingReleaseNotes(true);
    setUpdateMessage(null);
    try {
      const snapshot = await invokeIpc<unknown>("settings.showUpdateChangelogPreview", {
        fromVersion,
        toVersion,
        includePrereleases: updateStatus.app.channel === "beta",
      });
      if (!snapshot) {
        setUpdateMessage(t("settings.updates.releaseNotesUnavailable"));
      }
    } catch (error) {
      console.error("Failed to load update release notes:", error);
      setUpdateMessage(
        error instanceof Error ? error.message : t("settings.updates.releaseNotesUnavailable"),
      );
    } finally {
      setIsLoadingReleaseNotes(false);
    }
  }, [
    t,
    updateStatus.app.channel,
    updateStatus.app.currentVersion,
    updateStatus.app.downloadedVersion,
    updateStatus.app.latestVersion,
  ]);

  useEffect(() => {
    return onIpc(SETTINGS_BACKUP_PROGRESS_CHANNEL, (_event, payload) => {
      const progress = normalizeSettingsBackupProgress(payload);
      if (progress) {
        setBackupProgress(progress);
      }
    });
  }, []);

  useEffect(() => {
    return onIpc(DATA_RELOCATE_PROGRESS_CHANNEL, (_event, payload) => {
      const phase = normalizeDataRelocatePhase(payload);
      if (phase) {
        setDataRelocationPhase(phase);
      }
    });
  }, []);

  const relocateDataFolder = useCallback(async () => {
    setDataRelocationBusy("change");
    setDataRelocationMessage(null);
    setDataRelocationPhase("validating");
    try {
      const result = await invokeIpc<DataRelocateResult>("data.relocate");
      if (result?.canceled) {
        setDataRelocationMessage(t("settings.dataFolder.cancelled"));
        setDataRelocationPhase(null);
      } else if (!result?.success) {
        setDataRelocationMessage(
          t("settings.dataFolder.failed", {
            error: result?.error ?? t("settings.dataFolder.unknownError"),
          }),
        );
        setDataRelocationPhase(null);
      }
    } catch (error) {
      setDataRelocationMessage(
        t("settings.dataFolder.failed", {
          error: error instanceof Error ? error.message : t("settings.dataFolder.unknownError"),
        }),
      );
      setDataRelocationPhase(null);
    } finally {
      setDataRelocationBusy(null);
    }
  }, [t]);

  const restoreDefaultDataFolder = useCallback(async () => {
    setDataRelocationBusy("restore");
    setDataRelocationMessage(null);
    setDataRelocationPhase("validating");
    try {
      const result = await invokeIpc<DataRelocateResult>("data.restoreDefault");
      if (result?.canceled) {
        setDataRelocationMessage(t("settings.dataFolder.restoreCancelled"));
        setDataRelocationPhase(null);
      } else if (!result?.success) {
        setDataRelocationMessage(
          t("settings.dataFolder.restoreFailed", {
            error: result?.error ?? t("settings.dataFolder.unknownError"),
          }),
        );
        setDataRelocationPhase(null);
      }
    } catch (error) {
      setDataRelocationMessage(
        t("settings.dataFolder.restoreFailed", {
          error: error instanceof Error ? error.message : t("settings.dataFolder.unknownError"),
        }),
      );
      setDataRelocationPhase(null);
    } finally {
      setDataRelocationBusy(null);
    }
  }, [t]);

  const createSettingsBackup = useCallback(async () => {
    setBackupBusy("create");
    setBackupMessage(null);
    setBackupProgress(null);
    try {
      const categories = SETTINGS_BACKUP_CATEGORY_IDS.filter((category) =>
        selectedBackupCategories.has(category),
      );
      const result = await invokeIpc<SettingsBackupResult>("settings.createBackup", {
        categories,
      });
      if (result?.canceled) {
        setBackupMessage(t("settings.backup.cancelled"));
        setBackupProgress(null);
      } else if (result?.success) {
        setBackupMessage(
          t("settings.backup.created", {
            path: result.filePath ?? "",
            count: String(result.fileCount ?? 0),
          }),
        );
      } else {
        setBackupMessage(
          t("settings.backup.failed", {
            error: result?.error ?? t("settings.backup.unknownError"),
          }),
        );
      }
    } catch (error) {
      console.error("Failed to create settings backup:", error);
      setBackupProgress({
        operation: "create",
        phase: "error",
        progress: null,
      });
      setBackupMessage(
        t("settings.backup.failed", {
          error: error instanceof Error ? error.message : t("settings.backup.unknownError"),
        }),
      );
    } finally {
      setBackupBusy(null);
    }
  }, [selectedBackupCategories, t]);

  const restoreSettingsBackup = useCallback(async () => {
    setBackupBusy("restore");
    setBackupMessage(null);
    setBackupProgress(null);
    try {
      const categories = SETTINGS_BACKUP_CATEGORY_IDS.filter((category) =>
        selectedBackupCategories.has(category),
      );
      const result = await invokeIpc<SettingsBackupResult>("settings.restoreBackup", {
        categories,
      });
      if (result?.canceled) {
        setBackupMessage(t("settings.backup.cancelled"));
        setBackupProgress(null);
      } else if (result?.success) {
        setBackupMessage(
          result.restartRequired
            ? t("settings.backup.restoredRestart")
            : t("settings.backup.restored"),
        );
      } else {
        setBackupMessage(
          t("settings.backup.failed", {
            error: result?.error ?? t("settings.backup.unknownError"),
          }),
        );
      }
    } catch (error) {
      console.error("Failed to restore settings backup:", error);
      setBackupProgress({
        operation: "restore",
        phase: "error",
        progress: null,
      });
      setBackupMessage(
        t("settings.backup.failed", {
          error: error instanceof Error ? error.message : t("settings.backup.unknownError"),
        }),
      );
    } finally {
      setBackupBusy(null);
    }
  }, [selectedBackupCategories, t]);

  const appUpdateDownloading = Boolean(isStartingDownload || updateStatus.app.downloading);
  const appUpdateDownloaded = Boolean(updateStatus.app.downloaded);
  const appUpdateInstalling = Boolean(isApplyingUpdates || updateStatus.app.installing);
  const appUpdateProgress =
    typeof updateStatus.app.downloadProgress === "number" &&
    Number.isFinite(updateStatus.app.downloadProgress)
      ? Math.max(0, Math.min(100, Math.round(updateStatus.app.downloadProgress)))
      : null;
  const appReadyVersion = updateStatus.app.downloadedVersion ?? updateStatus.app.latestVersion;
  const hasPendingUpdates =
    updateStatus.backend.updateAvailable || updateStatus.app.updateAvailable || appUpdateDownloaded;
  const canPreviewUpdateChangelog = Boolean(
    (updateStatus.app.updateAvailable || appUpdateDownloaded) &&
      updateStatus.app.currentVersion?.trim() &&
      appReadyVersion?.trim(),
  );
  const updateBusy =
    isCheckingUpdates ||
    isStartingDownload ||
    isApplyingUpdates ||
    isLoadingReleaseNotes ||
    appUpdateDownloading ||
    appUpdateInstalling ||
    updateStatus.anyUpdateInProgress;
  const checkedAt =
    updateStatus.app.checkedAt && updateStatus.backend.checkedAt
      ? new Date(updateStatus.app.checkedAt) > new Date(updateStatus.backend.checkedAt)
        ? updateStatus.app.checkedAt
        : updateStatus.backend.checkedAt
      : updateStatus.app.checkedAt || updateStatus.backend.checkedAt || null;
  const displayCheckedAt = formatCheckedAt(checkedAt, intlLocale(currentLocale));
  const unknownVersionLabel = t("settings.updates.unknown");
  const combinedUpdateError = updateMessage || updateStatus.backend.error || updateStatus.app.error;
  const localizedCatalogEntries = useMemo(
    () =>
      SETTINGS_CATALOG
        .filter(entry => pythonBackend || !["desktop-python", "desktop-gpu"].includes(entry.id))
        .filter(entry => nativeEditor || entry.id !== "desktop-dictionary")
        .map((entry) => {
        const i18nKey = SETTINGS_CATALOG_I18N_KEYS[entry.id];
        return {
          ...entry,
          ...(nativeEditor && entry.id === "gsm-obs" && {
            owner: "electron" as const,
            openAction: { type: "current-tab" as const, label: entry.label },
          }),
          label: t(nativeEditor && entry.id === "gsm-obs" ? "nativeReplay.settingsTitle" : `settings.catalog.${i18nKey}.label`),
          shortDescription: t(nativeEditor && entry.id === "gsm-obs" ? "nativeReplay.settingsDescription" : `settings.catalog.${i18nKey}.description`),
          notes: entry.notes && !(nativeEditor && entry.openAction.type === "open-gsm-settings") ? t(`settings.catalog.${i18nKey}.notes`) : undefined,
        };
      }),
    [currentLocale, t, pythonBackend, nativeEditor],
  );
  const filteredCatalogEntries = useMemo(
    () => filterSettingsCatalogEntries(localizedCatalogEntries, settingsSearchQuery),
    [localizedCatalogEntries, settingsSearchQuery],
  );
  const totalCatalogMatches = filteredCatalogEntries.length;
  const hasSearchQuery = settingsSearchQuery.trim().length > 0;
  const quickLinkEntries = useMemo(
    () =>
      SETTINGS_QUICK_LINK_IDS.map((id) =>
        localizedCatalogEntries.find((entry) => entry.id === id),
      ).filter((entry): entry is (typeof localizedCatalogEntries)[number] => entry !== undefined),
    [localizedCatalogEntries],
  );
  const backupProgressLabel = backupProgress
    ? t("settings.backup.progressSummary", {
        operation:
          backupProgress.operation === "create"
            ? t("settings.backup.operationCreate")
            : t("settings.backup.operationRestore"),
        phase: t(BACKUP_PROGRESS_PHASE_I18N_KEYS[backupProgress.phase]),
      })
    : null;
  const backupProgressPercent =
    backupProgress?.progress === null || backupProgress?.progress === undefined
      ? null
      : Math.round(backupProgress.progress * 100);
  const backupProgressCount =
    backupProgress?.total && backupProgress.total > 0
      ? t("settings.backup.progressCount", {
          completed: String(backupProgress.completed ?? 0),
          total: String(backupProgress.total),
        })
      : null;
  const dataRelocationProgressLabel = dataRelocationPhase
    ? t(DATA_RELOCATE_PHASE_I18N_KEYS[dataRelocationPhase])
    : null;
  const usingCustomDataDir =
    dataDir !== null && defaultDataDir !== null && dataDir !== defaultDataDir;
  const hasBackupSelection = selectedBackupCategories.size > 0;

  const availableViews = SETTINGS_VIEWS
    .filter((view) => pythonBackend || (view.id !== "gpu" && view.id !== "python"))
    .filter((view) => nativeEditor || (view.id !== "obs" && view.id !== "dictionary"))
    .filter((view) => view.id !== "resources" || hasResourceUsage);
  const generalPage = workspaceView === "general" || GENERAL_PAGES.has(workspaceView);
  const currentView = SETTINGS_VIEWS.find((view) => view.id === workspaceView)!;
  const navigateWorkspace = (view: SettingsView) => {
    setWorkspaceView(view);
    setSettingsSearchQuery("");
    setHubMessage(null);
  };
  const openCatalogEntry = async (entry: SettingsCatalogEntry) => {
    if (nativeEditor && entry.id === "gsm-obs") {
      navigateWorkspace("obs");
      return;
    }
    if (nativeEditor && entry.openAction.type === "open-gsm-settings") {
      openMining({ root: entry.openAction.rootTabKey ?? "", subtab: entry.openAction.subtabKey ?? "" });
      return;
    }
    const target = LOCAL_SETTINGS_TARGETS[entry.id];
    if (entry.openAction.type === "current-tab" && target) {
      pendingFocusRef.current = target.focusId;
      navigateWorkspace(target.view);
      return;
    }
    await handleCatalogAction(entry.openAction);
  };
  useEffect(() => {
    if (hasSearchQuery || !pendingFocusRef.current) return;
    document.getElementById(pendingFocusRef.current)?.focus();
    pendingFocusRef.current = null;
  }, [hasSearchQuery, workspaceView]);

  return (
    <div className={`tab-panel settings-tab ${tabActive ? "active" : ""}`}>
      {nativeEditor && (
        <div className="settings-categories" role="group" aria-label={t("app.tabs.settings")}>
          <button type="button" id="settings-category-desktop" aria-pressed={category === "desktop"}
            onClick={() => setCategory("desktop")}>{t("settings.workspace.desktopCategory")}</button>
          <button type="button" id="settings-category-mining" aria-pressed={category === "mining"}
            onClick={() => openMining()}>{t("settings.workspace.miningCategory")}</button>
        </div>
      )}
      {miningVisited && <div className="settings-category-panel" hidden={category !== "mining"}>
        <MiningSettings active={tabActive && category === "mining"} destination={miningDestination} />
      </div>}
      <div className="gsm-workspace settings-desk settings-category-panel" hidden={category !== "desktop"}>
        <aside className="ws-sidebar">
          <div className="ws-brand">
            <span className="ws-brand-mark">
              <WorkspaceIcon name="settings" />
            </span>
            <div>
              <strong>{t("app.tabs.settings")}</strong>
              <span>{t("settings.workspace.brandHint")}</span>
            </div>
          </div>
          <div className="settings-workspace-search">
            <WorkspaceIcon name="search" />
            <input
              id="settings-hub-search"
              type="search"
              aria-label={t("settings.hub.searchLabel")}
              placeholder={t("settings.workspace.searchPlaceholder")}
              value={settingsSearchQuery}
              onChange={(event) => setSettingsSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setSettingsSearchQuery("");
              }}
            />
          </div>
          <WorkspaceNavigation
            prefix="settings"
            items={availableViews.filter(view => !GENERAL_PAGES.has(view.id))
              .map((view) => ({ id: view.id, label: t(view.labelKey) }))}
            value={hasSearchQuery ? null : generalPage ? "general" : workspaceView}
            onChange={navigateWorkspace}
            label={t("settings.workspace.navigation")}
          />
          <div className="ws-sidebar-footer settings-external-links">
            {!nativeEditor && <p>{t("settings.workspace.moreSettings")}</p>}
            {!nativeEditor && <button
              type="button"
              onClick={() => void openGsmSettings()}
            >
              {t("settings.hub.openGSMSettings")}
            </button>}
            <button
              type="button"
              onClick={() =>
                void handleCatalogAction({
                  type: "open-overlay-settings",
                  label: t("settings.hub.openOverlaySettings"),
                })
              }
            >
              {t("settings.hub.openOverlaySettings")}
            </button>
            <span>{t("settings.workspace.autoSave")}</span>
          </div>
        </aside>
        <main className="ws-main">
          <header className="ws-page-header">
            <div>
              <h1>
                {t(hasSearchQuery ? "settings.workspace.searchResults" : currentView.labelKey)}
              </h1>
              {hubMessage ? (
                <div
                  className="ws-notice is-error"
                  role="alert"
                >
                  {hubMessage}
                </div>
              ) : null}
            </div>
            {hasSearchQuery ? (
              <div className="ws-header-actions">
                <button
                  type="button"
                  onClick={() => setSettingsSearchQuery("")}
                >
                  {t("settings.workspace.clearSearch")}
                </button>
              </div>
            ) : null}
          </header>
          {generalPage && !hasSearchQuery && (
            <div className="settings-general-pages" role="group" aria-label={t("settings.workspace.general")}>
              {availableViews.filter(view => view.id === "general" || GENERAL_PAGES.has(view.id)).map(view => (
                <button key={view.id} type="button" id={view.id === "general" ? undefined : "settings-nav-" + view.id}
                  aria-pressed={workspaceView === view.id} onClick={() => navigateWorkspace(view.id)}>
                  {t(view.id === "general" ? "settings.catalog.desktopAppearance.label" : view.labelKey)}
                </button>
              ))}
            </div>
          )}
          <div className="ws-pages">
            {nativeEditor && <section
              id="settings-view-dictionary"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-dictionary"
              hidden={hasSearchQuery || workspaceView !== "dictionary"}
              tabIndex={0}
            >
              <DictionarySettings active={active && !hasSearchQuery && workspaceView === "dictionary"} />
            </section>}
            <section id="settings-view-obs" className="ws-view" role="tabpanel" aria-labelledby="settings-nav-obs"
              hidden={hasSearchQuery || workspaceView !== "obs"}>
              {nativeEditor && obsVisited && <NativeReplaySetting active={capturePageActive}>
                {preference => <>
                  <MiningSettings obsOnly nativeCapture={preference.active} active={capturePageActive} destination={obsDestination} />
                  {!preference.active && <ObsUpdates active={capturePageActive} />}
                  {(isWindows || !preference.active) && <RemoteCaptureSetting active={capturePageActive} />}
                </>}
              </NativeReplaySetting>}
            </section>
            <section id="settings-view-notifications" className="ws-view" role="tabpanel" aria-labelledby="settings-nav-notifications"
              hidden={hasSearchQuery || workspaceView !== "notifications"} tabIndex={0}>
              <NotificationSettings active={active && !hasSearchQuery && workspaceView === "notifications"} />
            </section>
            {pythonBackend && <section id="settings-view-gpu" className="ws-view" role="tabpanel" aria-labelledby="settings-nav-gpu"
              hidden={hasSearchQuery || workspaceView !== "gpu"} tabIndex={0}>
              <GpuSettings active={active && !hasSearchQuery && workspaceView === "gpu"} />
            </section>}
            {pythonBackend && <section
              id="settings-view-python"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-python"
              hidden={hasSearchQuery || workspaceView !== "python"}
              tabIndex={0}
            >
              <PythonSettings
                active={active && !hasSearchQuery && workspaceView === "python"}
                onRequestConsole={onRequestConsole}
              />
            </section>}
            {hasResourceUsage && (
              <section
                id="settings-view-resources"
                className="ws-view"
                role="tabpanel"
                aria-labelledby="settings-nav-resources"
                hidden={hasSearchQuery || workspaceView !== "resources"}
                tabIndex={0}
              >
                {active && !hasSearchQuery && workspaceView === "resources" && <ResourceUsage />}
              </section>
            )}
            <section
              id="settings-view-general"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-general"
              hidden={hasSearchQuery || workspaceView !== "general"}
              tabIndex={0}
            >
              <div className="settings-form-width">
                {onOpenSetup && <section className="ws-section">
                  <h2>{t('onboarding.title')}</h2>
                  <p>{t('onboarding.settingsHint')}</p>
                  <button type="button" onClick={onOpenSetup}>{t('onboarding.openSetup')}</button>
                </section>}
                <section className="ws-section">
                  <h2>{t("settings.workspace.appearance")}</h2>
                  <div className="settings-appearance-grid">
                    <div className="input-group">
                      <label htmlFor="icon-style">{t("settings.desktop.iconStyle")}</label>
                      <select
                        id="icon-style"
                        value={settings.iconStyle}
                        onChange={(event) =>
                          patchSettings(
                            {
                              iconStyle: event.target.value,
                            },
                            { iconStyleChanged: true },
                          )
                        }
                      >
                        <option value="gsm">{t("settings.desktop.iconDefault")}</option>
                        <option value="gsm_cute">{t("settings.desktop.iconAnimeGirl")}</option>
                        <option value="gsm_jacked">{t("settings.desktop.iconJacked")}</option>
                        <option value="gsm_cursed">{t("settings.desktop.iconCursed")}</option>
                        {isDevBuild && (
                          <option value="gsm_rare_metal_slime">
                            {t("settings.desktop.iconMetalSlime")}
                          </option>
                        )}
                        <option value="gsm_cute[tray]">
                          {t("settings.desktop.iconAnimeGirlTray")}
                        </option>
                        <option value="gsm_jacked[tray]">
                          {t("settings.desktop.iconJackedTray")}
                        </option>
                        <option value="gsm_cursed[tray]">
                          {t("settings.desktop.iconCursedTray")}
                        </option>
                        {isDevBuild && (
                          <option value="gsm_rare_metal_slime[tray]">
                            {t("settings.desktop.iconMetalSlimeTray")}
                          </option>
                        )}
                        <option value="random">{t("settings.desktop.iconRandom")}</option>
                        <option value="random[tray]">{t("settings.desktop.iconRandomTray")}</option>
                      </select>
                    </div>
                    <div className="input-group">
                      <label htmlFor="locale-select">{t("settings.desktop.language")}</label>
                      <select
                        id="locale-select"
                        value={currentLocale}
                        onChange={(event) => {
                          const next = event.target.value;
                          setCurrentLocale(next);
                          patchSettings({ locale: next });
                        }}
                      >
                        {SUPPORTED_LOCALES.map((loc) => (
                          <option
                            key={loc.code}
                            value={loc.code}
                          >
                            {loc.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="input-group">
                      <label htmlFor="theme-select">{t("settings.desktop.theme")}</label>
                      <select
                        id="theme-select"
                        value={settings.theme}
                        onChange={(event) => {
                          const next = event.target.value;
                          applyTheme(next);
                          patchSettings({ theme: next });
                        }}
                      >
                        {THEME_GROUPS.map((group) => (
                          <optgroup
                            key={group.category}
                            label={t(group.labelKey)}
                          >
                            {group.themes.map((theme) => (
                              <option
                                key={theme.id}
                                value={theme.id}
                              >
                                {theme.labelKey ? t(theme.labelKey) : theme.label}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="settings-seasonal-effects">
                    <div className="input-group">
                      <label htmlFor="show-titlebar-theme-button">
                        {t("settings.desktop.showTitlebarThemeButton")}
                      </label>
                      <input
                        id="show-titlebar-theme-button"
                        type="checkbox"
                        checked={settings.showTitlebarThemeButton}
                        aria-describedby="titlebar-theme-button-help"
                        onChange={(event) => {
                          const visible = event.target.checked;
                          setShowTitlebarThemeButton(visible);
                          patchSettings({ showTitlebarThemeButton: visible });
                        }}
                      />
                    </div>
                    <p id="titlebar-theme-button-help">
                      {t("settings.desktop.showTitlebarThemeButtonHelp")}
                    </p>
                  </div>
                  <div className="settings-seasonal-effects">
                    <div className="input-group">
                      <label htmlFor="disable-seasonal-effects">
                        {t("settings.desktop.disableSeasonalEffects")}
                      </label>
                      <input
                        id="disable-seasonal-effects"
                        type="checkbox"
                        checked={settings.seasonalEffectsDisabled}
                        aria-describedby="seasonal-effects-help"
                        onChange={(event) => {
                          const disabled = event.target.checked;
                          setSeasonalEffectsDisabled(disabled);
                          patchSettings({ seasonalEffectsDisabled: disabled });
                        }}
                      />
                    </div>
                    <p id="seasonal-effects-help">{t("settings.desktop.seasonalEffectsHelp")}</p>
                  </div>
                </section>
                <section className="ws-section">
                  <h2>{t("settings.workspace.behavior")}</h2>
                  <div className="settings-toggle-list">
                    <div className="input-group">
                      <label htmlFor="start-console-minimized">
                        {t("settings.desktop.startMinimized")}
                      </label>
                      <input
                        id="start-console-minimized"
                        type="checkbox"
                        checked={settings.startConsoleMinimized}
                        onChange={(event) =>
                          patchSettings({ startConsoleMinimized: event.target.checked })
                        }
                      />
                    </div>

                    <div className="input-group">
                      <label htmlFor="run-overlay-active-game" data-tip={t("home.overlay.runWithActiveGameTooltip")}>
                        {t("settings.desktop.runOverlayWithActiveGame")}
                      </label>
                      <input
                        id="run-overlay-active-game"
                        type="checkbox"
                        checked={settings.runOverlayWithActiveGame}
                        onChange={(event) =>
                          patchSettings({
                            runOverlayWithActiveGame: event.target.checked,
                            ...(event.target.checked ? { runOverlayOnStartup: false } : {}),
                          })
                        }
                      />
                    </div>

                    <div className="input-group">
                      <label htmlFor="run-overlay-startup" data-tip={t("home.overlay.runOnStartupTooltip")}>
                        {t("settings.desktop.runOverlayOnStartup")}
                      </label>
                      <input
                        id="run-overlay-startup"
                        type="checkbox"
                        checked={settings.runOverlayOnStartup}
                        onChange={(event) =>
                          patchSettings({
                            runOverlayOnStartup: event.target.checked,
                            ...(event.target.checked ? { runOverlayWithActiveGame: false } : {}),
                          })
                        }
                      />
                    </div>

                    <div className="input-group">
                      <label htmlFor="text-capture-wizard-enabled">
                        {t("settings.desktop.textCaptureWizard")}
                      </label>
                      <input
                        id="text-capture-wizard-enabled"
                        type="checkbox"
                        checked={settings.textCaptureWizardEnabled}
                        onChange={(event) =>
                          patchSettings({ textCaptureWizardEnabled: event.target.checked })
                        }
                      />
                    </div>
                  </div>
                  <div className="input-group settings-close-action">
                    <label htmlFor="window-close-action">
                      {t("settings.desktop.windowCloseAction")}
                    </label>
                    <select
                      id="window-close-action"
                      value={settings.windowCloseAction}
                      onChange={(event) => {
                        const next = event.target.value as WindowCloseAction;
                        patchSettings({
                          windowCloseAction: next,
                          quitOnWindowClose: next === "quit",
                        });
                      }}
                    >
                      <option value="ask">
                        {t("settings.desktop.windowCloseActionAsk")}
                      </option>
                      <option value="tray">
                        {t("settings.desktop.windowCloseActionTray")}
                      </option>
                      <option value="quit">
                        {t("settings.desktop.windowCloseActionQuit")}
                      </option>
                    </select>
                  </div>
                </section>
                <section className="ws-section">
                  <h2>{t("settings.workspace.moreSettings")}</h2>
                  <div className="settings-hub-quick-links">
                    {quickLinkEntries.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        className="launcher-docs-button secondary settings-hub-quick-link"
                        onClick={() => {
                          void openCatalogEntry(entry);
                        }}
                      >
                        <span>{entry.label}</span>
                        <WorkspaceIcon name="arrow" />
                      </button>
                    ))}
                  </div>
                </section>
              </div>
            </section>
            <section
              id="settings-view-layout"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-layout"
              hidden={hasSearchQuery || workspaceView !== "layout"}
              tabIndex={0}
            >
              <div className="settings-form-width">
                <section className="ws-section settings-content-section">
                  <h2>{t("settings.visibility.title")}</h2>
                  <div className="form-group">
                    <fieldset
                      className="settings-tab-options"
                      id="visible-tabs-selector"
                    >
                      <legend>{t("settings.visibility.visibleTabs")}</legend>
                      {VISIBLE_TAB_OPTIONS.filter((tab) => tab.id !== "speech" || isWindows).map(
                        (tab) => (
                          <label
                            key={tab.id}
                            className="ws-check-row"
                          >
                            <input
                              type="checkbox"
                              checked={settings.visibleTabs.includes(tab.id)}
                              onChange={() =>
                                patchSettings((current) => ({
                                  visibleTabs: toggleValue(
                                    current.visibleTabs,
                                    tab.id,
                                  ) as ControlledTab[],
                                }))
                              }
                            />
                            <span>{t(tab.labelKey)}</span>
                          </label>
                        ),
                      )}
                    </fieldset>
                  </div>

                  <div className="form-group">
                    <div className="input-group">
                      <label htmlFor="stats-view">{t("settings.visibility.statsView")}</label>
                      <select
                        id="stats-view"
                        value={settings.statsView ?? "native"}
                        onChange={(event) =>
                          patchSettings({ statsView: event.target.value === "webapp" ? "webapp" : "native" })
                        }
                      >
                        <option value="native">{t("stats.settings.desktopOption")}</option>
                        <option value="webapp">{t("stats.settings.webOption")}</option>
                      </select>
                    </div>
                  </div>

                  <div className="form-group">
                    <div className="input-group">
                      <label htmlFor="stats-target">{t("settings.visibility.statsTarget")}</label>
                      <select
                        id="stats-target"
                        value={settings.statsEndpoint}
                        onChange={(event) => patchSettings({ statsEndpoint: event.target.value })}
                      >
                        {STATS_ENDPOINT_OPTIONS.map((endpoint) => (
                          <option
                            key={endpoint.value}
                            value={endpoint.value}
                          >
                            {t(endpoint.labelKey)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </section>
              </div>
            </section>
            <section
              id="settings-view-updates"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-updates"
              hidden={hasSearchQuery || workspaceView !== "updates"}
              tabIndex={0}
            >
              <div className="settings-form-width">
                {" "}
                <section className="ws-section settings-content-section">
                  <div className="form-group">
                    <div className="input-group">
                      <label htmlFor="auto-update-gsm">{t("settings.updates.autoUpdate")}</label>
                      <input
                        id="auto-update-gsm"
                        type="checkbox"
                        checked={settings.autoUpdateGSMApp}
                        onChange={(event) =>
                          patchSettings({ autoUpdateGSMApp: event.target.checked })
                        }
                      />
                    </div>

                    <div className="input-group">
                      <label
                        htmlFor="pull-pre-releases"
                        data-tip={t("settings.updates.betaTooltip")}
                      >
                        {t("settings.updates.betaUpdates")}
                      </label>
                      <input
                        id="pull-pre-releases"
                        type="checkbox"
                        checked={settings.pullPreReleases}
                        onChange={(event) =>
                          patchSettings({ pullPreReleases: event.target.checked })
                        }
                      />
                    </div>
                  </div>

                  <div className="settings-update-panel">
                    {pythonBackend && <p className="muted">{t("settings.updates.description")}</p>}

                    <div className="update-version-list">
                      {pythonBackend && <div className="update-version-row">
                        <div>
                          <strong>{t("settings.updates.backend")}</strong>
                          <div className="update-version-meta">
                            {t("settings.updates.current", {
                              version: getDisplayCurrentVersion(updateStatus.backend, unknownVersionLabel),
                            })}
                          </div>
                          <div className="update-version-meta">
                            {t("settings.updates.latest", {
                              version: getDisplayLatestVersion("backend", updateStatus.backend),
                            })}
                          </div>
                        </div>
                        <div className="update-version-state">
                          {updateStatus.backend.updateAvailable &&
                          updateStatus.backend.latestVersion ? (
                            <div className="update-version-delta">
                              <span className="update-version-current">
                                {getDisplayCurrentVersion(updateStatus.backend, unknownVersionLabel)}
                              </span>
                              <span className="update-version-arrow">→</span>
                              <span className="update-version-next">
                                {getDisplayLatestVersion("backend", updateStatus.backend)}
                              </span>
                            </div>
                          ) : (
                            <span className="update-version-stable">
                              {t("settings.updates.upToDate")}
                            </span>
                          )}
                        </div>
                      </div>}

                      <div className="update-version-row">
                        <div>
                          <strong>{t("settings.updates.desktopApp")}</strong>
                          <div className="update-version-meta">
                            {t("settings.updates.current", {
                              version: getDisplayCurrentVersion(updateStatus.app, unknownVersionLabel),
                            })}
                          </div>
                          <div className="update-version-meta">
                            {t("settings.updates.latest", {
                              version: getDisplayLatestVersion("app", updateStatus.app),
                            })}
                          </div>
                        </div>
                        <div className="update-version-state">
                          {appUpdateInstalling ? (
                            <span className="update-version-ready">
                              {t("app.update.restarting")}
                            </span>
                          ) : appUpdateDownloaded ? (
                            <span className="update-version-ready">
                              {t("settings.updates.readyToInstall")}
                            </span>
                          ) : appUpdateDownloading ? (
                            <span className="update-version-downloading">
                              {appUpdateProgress !== null
                                ? t("app.update.downloadingShort", {
                                    percent: String(appUpdateProgress),
                                  })
                                : t("app.update.downloading")}
                            </span>
                          ) : updateStatus.app.updateAvailable && updateStatus.app.latestVersion ? (
                            <div className="update-version-delta">
                              <span className="update-version-current">
                                {getDisplayCurrentVersion(updateStatus.app, unknownVersionLabel)}
                              </span>
                              <span className="update-version-arrow">→</span>
                              <span className="update-version-next">
                                {getDisplayLatestVersion("app", updateStatus.app)}
                              </span>
                            </div>
                          ) : (
                            <span className="update-version-stable">
                              {t("settings.updates.upToDate")}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {appUpdateDownloading ? (
                      <div className="settings-update-progress" role="status" aria-live="polite">
                        <div className="settings-update-progress-top">
                          <span>{t("app.update.downloadingTitle")}</span>
                          <span>
                            {appUpdateProgress !== null
                              ? `${appUpdateProgress}%`
                              : t("app.update.downloading")}
                            {updateStatus.app.downloadedBytes != null &&
                            updateStatus.app.totalBytes != null
                              ? ` · ${formatUpdateBytes(updateStatus.app.downloadedBytes)} / ${formatUpdateBytes(updateStatus.app.totalBytes)}`
                              : updateStatus.app.downloadedBytes != null &&
                                  updateStatus.app.downloadedBytes > 0
                                ? ` · ${formatUpdateBytes(updateStatus.app.downloadedBytes)}`
                                : ""}
                          </span>
                        </div>
                        <div className="whats-changed-progress-bar is-running">
                          <div
                            className="whats-changed-progress-fill"
                            style={{ width: `${Math.max(appUpdateProgress ?? 12, 4)}%` }}
                          />
                        </div>
                        <p className="update-version-meta">
                          {t("app.update.downloadingDescription")}
                        </p>
                      </div>
                    ) : null}

                    {appUpdateDownloaded && !appUpdateInstalling && appReadyVersion ? (
                      <div className="settings-update-ready" role="status" aria-live="polite">
                        <strong>{t("app.update.readyTitle")}</strong>
                        <p>{t("app.update.readyDescription", { version: appReadyVersion })}</p>
                      </div>
                    ) : null}

                    {displayCheckedAt ? (
                      <p className="update-version-meta">
                        {t("settings.updates.lastChecked", { time: displayCheckedAt ?? "" })}
                      </p>
                    ) : null}

                    {combinedUpdateError ? (
                      <p className="update-error-text">{combinedUpdateError}</p>
                    ) : null}

                    <div className="input-group wrap settings-update-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          void checkForUpdates();
                        }}
                        disabled={updateBusy}
                      >
                        {isCheckingUpdates
                          ? t("settings.updates.checking")
                          : t("settings.updates.checkForUpdates")}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          void showUpdateChangelogPreview();
                        }}
                        disabled={!canPreviewUpdateChangelog || isLoadingReleaseNotes || appUpdateInstalling}
                      >
                        {isLoadingReleaseNotes
                          ? t("settings.updates.loadingReleaseNotes")
                          : t("settings.updates.viewReleaseNotes")}
                      </button>
                      {appUpdateInstalling ? (
                        <button
                          type="button"
                          className="update-action-button update-action-button--ready"
                          disabled
                        >
                          {t("app.update.restarting")}
                        </button>
                      ) : appUpdateDownloaded ? (
                        <button
                          type="button"
                          className="update-action-button update-action-button--ready"
                          onClick={() => {
                            void restartToUpdate();
                          }}
                          disabled={updateBusy || updateStatus.app.preview === true}
                        >
                          {t("app.update.restartToUpdate")}
                        </button>
                      ) : appUpdateDownloading ? (
                        <button
                          type="button"
                          className="update-action-button update-action-button--available"
                          disabled
                        >
                          {appUpdateProgress !== null
                            ? t("app.update.downloadingProgress", {
                                percent: String(appUpdateProgress),
                              })
                            : t("app.update.downloading")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={
                            hasPendingUpdates && !updateStatus.app.preview
                              ? "update-action-button update-action-button--available"
                              : "update-action-button secondary"
                          }
                          onClick={() => {
                            void downloadAppUpdate();
                          }}
                          disabled={
                            !hasPendingUpdates || updateBusy || updateStatus.app.preview === true
                          }
                        >
                          {t("app.update.download")}
                        </button>
                      )}
                    </div>
                  </div>
                  {!nativeEditor && <ObsUpdates active={active && workspaceView === "updates"} />}
                </section>
              </div>
            </section>
            <section
              id="settings-view-backups"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-backups"
              hidden={hasSearchQuery || workspaceView !== "backups"}
              tabIndex={0}
            >
              <section className="ws-section settings-content-section">
                <div className="settings-update-panel settings-backup-layout">
                  <div className="settings-automatic-backup">
                    <h3>{t("settings.backup.automatic.title")}</h3>
                    <p className="muted">{t("settings.backup.automatic.description")}</p>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={settings.databaseBackupEnabled}
                        onChange={(event) =>
                          patchSettings({ databaseBackupEnabled: event.currentTarget.checked })
                        }
                      />
                      <span>{t("settings.backup.automatic.enabled")}</span>
                    </label>
                    <label
                      className="field-label"
                      htmlFor="database-backup-count"
                    >
                      {t("settings.backup.automatic.retentionCount")}
                    </label>
                    <input
                      id="database-backup-count"
                      type="number"
                      min={1}
                      max={1000}
                      value={settings.databaseBackupRetentionCount}
                      disabled={!settings.databaseBackupEnabled}
                      onChange={(event) => {
                        const value = Number(event.currentTarget.value);
                        if (Number.isFinite(value)) {
                          patchSettings({
                            databaseBackupRetentionCount: Math.max(
                              1,
                              Math.min(1000, Math.trunc(value)),
                            ),
                          });
                        }
                      }}
                    />
                    <div className="settings-backup-directory">
                      <div>
                        <span className="field-label">
                          {t("settings.backup.automatic.directory")}
                        </span>
                        <p className="update-version-meta">
                          {settings.databaseBackupDirectory ||
                            t("settings.backup.automatic.defaultDirectory")}
                        </p>
                      </div>
                      <div className="input-group wrap">
                        <button
                          type="button"
                          className="secondary"
                          disabled={!settings.databaseBackupEnabled}
                          onClick={() => void selectDatabaseBackupDirectory()}
                        >
                          {t("settings.backup.automatic.chooseDirectory")}
                        </button>
                        {settings.databaseBackupDirectory ? (
                          <button
                            type="button"
                            className="secondary"
                            disabled={!settings.databaseBackupEnabled}
                            onClick={() => patchSettings({ databaseBackupDirectory: "" })}
                          >
                            {t("settings.backup.automatic.useDefaultDirectory")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <p className="muted">{t("settings.backup.automatic.restartHint")}</p>
                  </div>
                  <div className="settings-manual-backup">
                    <h3>{t("settings.workspace.selectiveBackup")}</h3>
                    <p className="muted">{t("settings.backup.description")}</p>
                    <p className="settings-backup-selection-hint">
                      {t("settings.backup.selectionHint")}
                    </p>
                    <div
                      className="settings-backup-tree"
                      role="tree"
                    >
                      {backupSelectionTree.map((node) => (
                        <BackupSelectionTreeNode
                          key={node.id}
                          node={node}
                          selected={selectedBackupCategories}
                          disabled={backupBusy !== null}
                          onToggle={toggleBackupCategories}
                        />
                      ))}
                    </div>
                    {!hasBackupSelection ? (
                      <p
                        className="settings-backup-selection-error"
                        role="alert"
                      >
                        {t("settings.backup.selectAtLeastOne")}
                      </p>
                    ) : null}
                    <div className="input-group wrap settings-update-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          void createSettingsBackup();
                        }}
                        disabled={backupBusy !== null || !hasBackupSelection}
                      >
                        {backupBusy === "create"
                          ? t("settings.backup.creating")
                          : t("settings.backup.create")}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          void restoreSettingsBackup();
                        }}
                        disabled={backupBusy !== null || !hasBackupSelection}
                      >
                        {backupBusy === "restore"
                          ? t("settings.backup.restoring")
                          : t("settings.backup.restore")}
                      </button>
                    </div>
                    {backupProgress && backupProgressLabel ? (
                      <div className="settings-backup-progress">
                        <div className="settings-backup-progress-top">
                          <strong>{backupProgressLabel}</strong>
                          {backupProgressPercent !== null ? (
                            <span>
                              {t("settings.backup.progressPercent", {
                                percent: String(backupProgressPercent),
                              })}
                            </span>
                          ) : null}
                        </div>
                        <div
                          className={`settings-backup-progress-bar ${
                            backupProgressPercent === null ? "is-running" : ""
                          }`}
                          role="progressbar"
                          aria-label={backupProgressLabel}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={backupProgressPercent ?? undefined}
                        >
                          <div
                            className={`settings-backup-progress-fill ${
                              backupProgressPercent === null ? "is-indeterminate" : ""
                            }`}
                            style={{
                              width:
                                backupProgressPercent === null
                                  ? "36%"
                                  : `${backupProgressPercent}%`,
                            }}
                          />
                        </div>
                        {backupProgress.fileName ? (
                          <p className="settings-backup-progress-file">
                            {t("settings.backup.progressFile", {
                              file: backupProgress.fileName,
                            })}
                          </p>
                        ) : null}
                        {backupProgressCount ? (
                          <p className="settings-backup-progress-count">{backupProgressCount}</p>
                        ) : null}
                      </div>
                    ) : null}
                    {backupMessage ? <p className="update-version-meta">{backupMessage}</p> : null}
                  </div>
                </div>
              </section>
            </section>
            <section
              id="settings-view-storage"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="settings-nav-storage"
              hidden={hasSearchQuery || workspaceView !== "storage"}
              tabIndex={0}
            >
              <div className="settings-form-width">
                {" "}
                <section className="ws-section settings-content-section">
                  <div className="settings-update-panel settings-data-folder">
                    <p className="muted">{t("settings.dataFolder.intro")}</p>
                    <p className="update-version-meta">
                      {t("settings.dataFolder.current", {
                        path: dataDir ?? t("settings.dataFolder.loading"),
                      })}
                    </p>
                    <p className="update-version-meta">
                      {t("settings.dataFolder.database", {
                        path: dataDir
                          ? `${dataDir.replace(/[\\/]+$/, "")}${isWindows ? "\\" : "/"}gsm.db`
                          : t("settings.dataFolder.loading"),
                      })}
                    </p>
                    <p className="muted">{t("settings.dataFolder.description")}</p>
                    <section className="settings-data-folder-location" aria-labelledby="settings-data-folder-location-title">
                      <h2 id="settings-data-folder-location-title">{t("settings.dataFolder.locationFile")}</h2>
                      <p className="update-version-meta">
                        {dataPointerPath ?? t("settings.dataFolder.loading")}
                      </p>
                      <p className="muted">{t("settings.dataFolder.locationHint")}</p>
                    </section>
                    {usingCustomDataDir ? (
                      <>
                        <p className="update-version-meta">
                          {t("settings.dataFolder.original", {
                            path: defaultDataDir,
                          })}
                        </p>
                        <p className="muted">{t("settings.dataFolder.restoreHint")}</p>
                      </>
                    ) : null}
                    <div className="input-group wrap settings-update-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          void relocateDataFolder();
                        }}
                        disabled={dataRelocationBusy !== null}
                      >
                        {dataRelocationBusy === "change"
                          ? t("settings.dataFolder.changing")
                          : t("settings.dataFolder.change")}
                      </button>
                      {usingCustomDataDir ? (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            void restoreDefaultDataFolder();
                          }}
                          disabled={dataRelocationBusy !== null}
                        >
                          {dataRelocationBusy === "restore"
                            ? t("settings.dataFolder.restoring")
                            : t("settings.dataFolder.restore")}
                        </button>
                      ) : null}
                    </div>
                    {dataRelocationProgressLabel ? (
                      <p className="update-version-meta">{dataRelocationProgressLabel}</p>
                    ) : null}
                    {dataRelocationMessage ? (
                      <p className="update-version-meta">{dataRelocationMessage}</p>
                    ) : null}
                  </div>
                </section>
              </div>
            </section>
            <section
              className="ws-view"
              hidden={!hasSearchQuery}
              role="region"
              aria-label={t("settings.workspace.searchResults")}
            >
              <div className="settings-hub-results">
                <div className="settings-hub-results-header">
                  <strong>
                    {totalCatalogMatches === 1
                      ? t("settings.hub.resultCount", { count: String(totalCatalogMatches) })
                      : t("settings.hub.resultCountPlural", { count: String(totalCatalogMatches) })}
                  </strong>
                </div>
                {totalCatalogMatches === 0 ? (
                  <p className="muted settings-hub-empty">{t("settings.hub.noResults")}</p>
                ) : (
                  <div className="settings-directory-list settings-directory-list--compact">
                    {filteredCatalogEntries.map((entry) => (
                      <div
                        key={entry.id}
                        className="settings-directory-item"
                      >
                        <div className="settings-directory-copy">
                          <div className="settings-directory-title-row">
                            <strong>{entry.label}</strong>
                            <span
                              className={`settings-owner-pill settings-owner-pill--${entry.owner}`}
                            >
                                {t(nativeEditor && entry.openAction.type === "open-gsm-settings" ? "mining.title" : LOCATION_I18N_KEYS[entry.owner])}
                            </span>
                          </div>
                          <p className="muted settings-directory-description">
                            {entry.shortDescription}
                          </p>
                          {entry.notes ? (
                            <p className="settings-directory-note">{entry.notes}</p>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          className={entry.openAction.type === "current-tab" ? "secondary" : ""}
                          onClick={() => {
                            void openCatalogEntry(entry);
                          }}
                        >
                          {t(
                            (entry.openAction.type === "current-tab" || (nativeEditor && entry.openAction.type === "open-gsm-settings"))
                              ? "settings.workspace.openSection"
                              : ACTION_I18N_KEYS[entry.openAction.type],
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
        </main>
      </div>
    </div>
  );
}
