import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import {invokeIpc, onIpc} from './lib/ipc';
import { ConsolePanel } from "./components/ConsolePanel";
import type { MiningDestination } from "./types/settings";
import type { ObsScene } from "./types/models";
import { QuickSetup } from "./components/QuickSetup";
import type { OnboardingSnapshot } from '../../shared/onboarding';
import { InstallSessionModal, StartupDownloads } from "./components/InstallSessionModal";
import { WhatsChangedDialog } from "./components/WhatsChangedDialog";
import { CloseBehaviorDialog, type ClosePromptChoice } from "./components/CloseBehaviorDialog";
import { TitleBar } from "./components/TitleBar";
import { DictionaryTransferNotice } from "./components/DictionaryTransferNotice";
import { GamePrivilegeNotice } from "./components/GamePrivilegeNotice";
import { LunaAlreadyAttachedNotice } from "./components/LunaAlreadyAttachedNotice";
import { CropBannerLocationContext, DesktopCropBanner, type CropBannerLocation } from "./components/CaptureCropBanner";
import { SeasonalDecorations } from "./components/SeasonalDecorations";
import { DesktopNavigation } from "./components/DesktopNavigation";
import { DesktopContextMenu } from "./components/DesktopContextMenu";
import type { DesktopPage, SettingsSection, SettingsViewRequest, StatsPreference } from "./types/settings";
import { isAvailableTab, type TabId } from "../../shared/desktopTabs";
import { getDevPreviewTab } from "./lib/devPreview";
import { HomeTab } from "./components/tabs/HomeTab";
import type { ReaderRequest } from "./lib/readerLibrary";
import { getInitialDesktopSettings } from "./lib/initialSettings";
import { DeferredPanel } from './components/DeferredPanel';
import { StatsTab } from "./components/stats/StatsTab";
import { useTranslation } from "./i18n";

const OCRTab = lazy(() =>
  import("./components/tabs/OCRTab").then((m) => ({ default: m.OCRTab }))
);
const TextHookTab = lazy(() =>
  import("./components/tabs/TextHookTab").then((m) => ({ default: m.TextHookTab }))
);
const TextProcessingTab = lazy(() =>
  import("./components/tabs/TextProcessingTab").then((m) => ({ default: m.TextProcessingTab }))
);
const SpeechRecognitionTab = lazy(() =>
  import("./components/tabs/SpeechRecognitionTab").then((m) => ({ default: m.SpeechRecognitionTab }))
);
const GameAutomationTab = lazy(() =>
  import("./components/tabs/GameAutomationTab").then((m) => ({ default: m.GameAutomationTab }))
);
const DesktopFind = lazy(() =>
  import("./components/DesktopFind").then((m) => ({ default: m.DesktopFind }))
);
const SettingsTab = lazy(() =>
  import("./components/tabs/SettingsTab").then((m) => ({ default: m.SettingsTab }))
);
import type { DesktopUpdateChangelogSnapshot } from "../../shared/changelog";
import type { InstallSessionSnapshot } from "../../shared/install_session";

type ChangelogDisplayMode = "update" | "manual";

export default function App() {
  const [cropBannerLocation, setCropBannerLocation] = useState<CropBannerLocation | null>(null);
  const t = useTranslation();
  const platform = window.gsmEnv?.platform ?? "win32";
  const isWindows = platform === "win32";
  const isLinux = platform === "linux";
  const canTextHook = isWindows || isLinux;
  const requestedPreviewTab = getDevPreviewTab();
  const initialTab = isAvailableTab(requestedPreviewTab, platform) ? requestedPreviewTab : "obs";
  const [activeTab, setActiveTab] = useState<TabId>(initialTab);
  const [findQuery, setFindQuery] = useState<string | null>(null);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("settings");
  const [requestedSettingsView, setRequestedSettingsView] = useState<SettingsViewRequest | null>(null);
  const openSettings = useCallback((request: SettingsViewRequest) => {
    setFindQuery(null);
    setRequestedSettingsView(request);
    setActiveTab("settings");
  }, []);
  useEffect(() => {
    const openObs = () => openSettings({ view: "obs" });
    const openPython = () => openSettings({ view: "python" });
    window.addEventListener("gsm-open-obs-settings", openObs);
    window.addEventListener("gsm-open-python-settings", openPython);
    return () => {
      window.removeEventListener("gsm-open-obs-settings", openObs);
      window.removeEventListener("gsm-open-python-settings", openPython);
    };
  }, [openSettings]);
  useEffect(() => {
    if (window.gsmEnv?.shell !== "tauri") return;
    const navigate = async () => {
      const next = await window.ipcRenderer.invoke<MiningDestination | null>("settings.mining.navigation");
      if (next && typeof next.root === "string") {
        openSettings({ view: next.root === "obs" ? "obs" : "mining", destination: next });
      }
    };
    const drain = () => { void navigate().catch(console.error); };
    const off = window.ipcRenderer.on("settings.mining.navigate", drain);
    drain();
    return off;
  }, [openSettings]);
  const [setup, setSetup] = useState<{ initial?: OnboardingSnapshot } | null>(null);
  const [installSession, setInstallSession] = useState<InstallSessionSnapshot | null>(null);
  const [desktopChangelog, setDesktopChangelog] =
    useState<DesktopUpdateChangelogSnapshot | null>(null);
  const [desktopChangelogMode, setDesktopChangelogMode] =
    useState<ChangelogDisplayMode>("update");
  const [desktopUpdateBackendStatus, setDesktopUpdateBackendStatus] = useState<
    "pending" | "running" | "completed" | "failed"
  >("pending");
  const initialSettings = getInitialDesktopSettings();
  const [hasCompletedSetup, setHasCompletedSetup] = useState<boolean | null>(() =>
    initialSettings ? initialSettings.hasCompletedSetup === true : null
  );
  const [closePromptOpen, setClosePromptOpen] = useState(false);

  const statsPrefetchRef = useRef<(() => void) | null>(null);
  const desktopChangelogRef = useRef<DesktopUpdateChangelogSnapshot | null>(null);
  const desktopChangelogModeRef = useRef<ChangelogDisplayMode>("update");
  const lastBackendUpdateStatusRef = useRef<
    "pending" | "running" | "completed" | "failed" | null
  >(null);

  useEffect(() => {
    desktopChangelogRef.current = desktopChangelog;
    desktopChangelogModeRef.current = desktopChangelogMode;
    if (desktopChangelog && desktopChangelogMode === "update") {
      if (lastBackendUpdateStatusRef.current) {
        setDesktopUpdateBackendStatus(lastBackendUpdateStatusRef.current);
        return;
      }
      setDesktopUpdateBackendStatus((current) =>
        current === "completed" || current === "failed" ? current : "pending"
      );
    } else if (!desktopChangelog) {
      setDesktopUpdateBackendStatus("pending");
    }
  }, [desktopChangelog, desktopChangelogMode]);

  const [statsRequest, setStatsRequest] = useState<{ field: StatsPreference }>();
  const [filterRequest, setFilterRequest] = useState<{ page: "rules" | "excluded"; sample?: string }>();
  const selectTab = useCallback(
    (tab: TabId, page?: DesktopPage, sample?: string) => {
      if (!isAvailableTab(tab, platform)) {
        return;
      }
      if (tab === "textprocessing") setFilterRequest({ page: page === "excluded" ? "excluded" : "rules", sample });
      if (tab === "stats" && page && page !== "excluded") setStatsRequest({ field: page });
      setActiveTab(tab);
      window.ipcRenderer.send("tab-changed", tab);
    },
    [platform]
  );

  const [readerRequest, setReaderRequest] = useState<ReaderRequest>();
  const previewFilters = useCallback((sample: string) => {
    selectTab("textprocessing", undefined, sample);
  }, [selectTab]);
  const requestReader = useCallback((request: ReaderRequest) => {
    setReaderRequest(request);
    selectTab("obs");
  }, [selectTab]);
  const chooseGame = useCallback(() => requestReader({ kind: "choose" }), [requestReader]);
  const addGame = useCallback(() => requestReader({ kind: "add" }), [requestReader]);
  const openGameInReader = useCallback((scene: ObsScene) => requestReader({ kind: "game", scene }), [requestReader]);

  const switchToConsole = useCallback(() => {
    setActiveTab("console");
  }, []);

  useEffect(() => {
    let disposed = false;
    if (!getInitialDesktopSettings()) {
      void window.ipcRenderer
        .invoke<{ hasCompletedSetup?: boolean }>("settings.getSettings")
        .then(settings => {
          if (!disposed) setHasCompletedSetup(settings?.hasCompletedSetup === true);
        })
        .catch(error => console.error('Failed to load initial desktop settings:', error));
    }
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    const offInstalling = window.ipcRenderer.on("installing", () => {
      setActiveTab("console");
    });
    return () => offInstalling();
  }, []);

  useEffect(() => {
    const offNavigateToTab = window.ipcRenderer.on(
      "app.navigateToTab",
      (_event, requestedTab) => {
        if (requestedTab === "settings" || requestedTab === "python" || requestedTab === "obs-settings") {
          openSettings({ view: requestedTab === "obs-settings" ? "obs" : requestedTab });
          return;
        }
        if (isAvailableTab(requestedTab, platform)) setActiveTab(requestedTab);
      }
    );

    return () => offNavigateToTab();
  }, [openSettings, platform]);

  useEffect(() => {
    let disposed = false;

    void window.ipcRenderer
      .invoke<DesktopUpdateChangelogSnapshot | null>(
        "changelog.getPendingDesktopUpdate"
      )
      .then((snapshot) => {
        if (!disposed) {
          setDesktopChangelogMode("update");
          setDesktopChangelog(snapshot);
        }
      });

    const offSnapshot = window.ipcRenderer.on(
      "changelog.snapshot",
      (_event, payload) => {
        if (payload && typeof payload === "object") {
          setDesktopChangelogMode("update");
          setDesktopChangelog(payload as DesktopUpdateChangelogSnapshot);
        } else {
          setDesktopChangelog(null);
        }
      }
    );

    const offManualSnapshot = window.ipcRenderer.on(
      "changelog.manualSnapshot",
      (_event, payload) => {
        if (payload && typeof payload === "object") {
          setDesktopChangelogMode("manual");
          setDesktopChangelog(payload as DesktopUpdateChangelogSnapshot);
        } else {
          setDesktopChangelog(null);
        }
      }
    );

    return () => {
      disposed = true;
      offSnapshot();
      offManualSnapshot();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedLiveSnapshot = false;
    let revision = 0;

    const applySnapshot = (snapshot: InstallSessionSnapshot | null) => {
      if (snapshot?.revision != null && snapshot.revision < revision) return;
      revision = snapshot?.revision ?? revision;
      if (snapshot?.origin === "backend_update") {
        // Remember terminal results even if the changelog has not loaded yet.
        lastBackendUpdateStatusRef.current = snapshot.status;
        if (desktopChangelogRef.current && desktopChangelogModeRef.current === "update") {
          setDesktopUpdateBackendStatus(snapshot.status);
        }
      }
      setInstallSession(snapshot?.status === "completed" ? null : snapshot);
    };
    const onSnapshot = (_event: unknown, payload: unknown) => {
      receivedLiveSnapshot = true;
      applySnapshot(payload as InstallSessionSnapshot);
    };
    const offSnapshot = onIpc(
      "install-session.snapshot",
      onSnapshot
    );
    const offFinished = onIpc(
      "install-session.finished",
      onSnapshot
    );

    void invokeIpc<InstallSessionSnapshot | null>("install-session.getActive")
      .then((snapshot) => {
        // A response captured before a finish/retry must not overwrite that event.
        if (!disposed && !receivedLiveSnapshot) applySnapshot(snapshot);
      });

    return () => {
      disposed = true;
      offSnapshot();
      offFinished();
    };
  }, []);

  const retryInstallSession = useCallback(async () => {
    if (installSession) await invokeIpc("install-session.retry", {sessionId:installSession.id, attempt:installSession.attempt ?? 1});
  }, [installSession]);

  const openInstallLogs = useCallback(async () => {
    await window.ipcRenderer.invoke("logs.openFolder");
  }, []);

  useEffect(() => {
    const offClosePrompt = window.ipcRenderer.on(
      "window.closePromptRequested",
      () => {
        setClosePromptOpen(true);
      }
    );
    return () => offClosePrompt();
  }, []);

  const resolveClosePrompt = useCallback(
    async (action: ClosePromptChoice, remember: boolean) => {
      const result = await window.ipcRenderer.invoke<{ success?: boolean }>(
        "window.resolveClosePrompt",
        { action, remember }
      );
      if (result?.success !== false) {
        setClosePromptOpen(false);
      }
    },
    []
  );

  const quitInstallFlow = useCallback(() => {
    window.ipcRenderer.send("app-close");
  }, []);

  const closeDesktopChangelog = useCallback(async () => {
    if (desktopChangelogModeRef.current === "manual") {
      await window.ipcRenderer.invoke("changelog.clearManualDisplay");
      setDesktopChangelog(null);
      return;
    }

    const toVersion = desktopChangelogRef.current?.toVersion;
    const result = await window.ipcRenderer.invoke<{ success?: boolean }>(
      "changelog.markDesktopUpdateSeen",
      toVersion
    );
    if (result?.success !== false) {
      setDesktopChangelog(null);
    }
  }, []);

  const shouldShowInstallSessionModal = installSession?.origin === "repair" || installSession?.origin === "reset_dependencies";
  const startupDownloads = installSession?.origin === "startup" && hasCompletedSetup === false
    ? <StartupDownloads snapshot={installSession} onRetry={() => void retryInstallSession()} onOpenLogs={() => void openInstallLogs()} />
    : null;
  const openSetup = useCallback(() => {
    setSetup({});
    selectTab("obs");
  }, [selectTab]);

  useEffect(() => {
    const info = {
      platform,
      isWindows: platform === "win32",
      isMac: platform === "darwin",
      isLinux: platform === "linux",
      detectedAt: Date.now()
    };
    void window.ipcRenderer.invoke("state.set", "systemInfo", info);
  }, [platform]);

  useEffect(() => {
    let disposed = false;
    void window.ipcRenderer.invoke<OnboardingSnapshot>('settings.onboarding.get')
      .then(snapshot => { if (!disposed && snapshot.progress.status === 'active') setSetup(current => current ?? { initial: snapshot }); })
      .catch(() => { /* Setup remains available from Settings if startup is interrupted. */ });
    return () => { disposed = true; };
  }, []);

  return (
    <CropBannerLocationContext.Provider value={setCropBannerLocation}>
    <div className="app-root">
      <DesktopContextMenu key={activeTab} actions={{
        find: (query = "") => setFindQuery(query), chooseGame, addGame,
        logs: () => selectTab("console"), settings: () => openSettings({ view: "settings" }),
      }} />
      <TitleBar />
      <div className="desktop-shell">
      <DesktopNavigation
        active={activeTab} section={settingsSection} platform={platform}
        onSelect={selectTab}
        onSettings={openSettings}
        onReader={requestReader}
        onFind={() => setFindQuery("")}
        onPrefetchStats={() => statsPrefetchRef.current?.()}
      />

      <div className="desktop-workspace">
      <div className="app-banners">
        <DictionaryTransferNotice />
        <GamePrivilegeNotice />
        <LunaAlreadyAttachedNotice
          showOpenTextHook={canTextHook && activeTab !== "texthook"}
          onOpenTextHook={() => selectTab("texthook")}
        />
        <DesktopCropBanner location={cropBannerLocation} />
        {startupDownloads}
        {setup && <QuickSetup key={setup.initial ? "new" : "manual"} initial={setup.initial}
          active={activeTab === "obs" && !shouldShowInstallSessionModal && !desktopChangelog}
          onClose={() => setSetup(null)} onDictionary={() => openSettings({ view: "dictionary" })} />}
      </div>
      <main className="tab-content-area">
        <HomeTab active={activeTab === "obs"} readerRequest={readerRequest} onNavigateTab={selectTab}
          onOpenCaptureSettings={window.gsmEnv?.shell === "tauri" ? () => openSettings({ view: "obs" }) : undefined}
          onOpenSetup={setup ? undefined : openSetup} />
        <DeferredPanel active={activeTab === 'ocr'}>
          <Suspense fallback={null}><OCRTab active={activeTab === "ocr"} onChooseGame={chooseGame} onPreviewText={previewFilters} /></Suspense>
        </DeferredPanel>
        {canTextHook ? (
          <DeferredPanel active={activeTab === 'texthook'}>
            <Suspense fallback={null}>
              <TextHookTab
                onChooseGame={chooseGame}
                onPreviewText={previewFilters}
                active={activeTab === "texthook"}
                onNavigateTab={selectTab}
              />
            </Suspense>
          </DeferredPanel>
        ) : null}
        <DeferredPanel active={activeTab === 'textprocessing'}>
          <Suspense fallback={null}>
            <TextProcessingTab active={activeTab === "textprocessing"} requestedPage={filterRequest} onChooseGame={chooseGame} />
          </Suspense>
        </DeferredPanel>
        {isWindows ? (
          <DeferredPanel active={activeTab === 'speech'}>
            <Suspense fallback={null}><SpeechRecognitionTab active={activeTab === "speech"} onChooseGame={chooseGame} onPreviewText={previewFilters} /></Suspense>
          </DeferredPanel>
        ) : null}
        <StatsTab active={activeTab === "stats"} prefetchRef={statsPrefetchRef}
          requestedPreference={statsRequest} onOpenLogs={switchToConsole} onOpenReader={() => selectTab("obs")} />
        <DeferredPanel active={activeTab === 'launcher'}>
          <Suspense fallback={null}>
            <GameAutomationTab
              active={activeTab === "launcher"}
              onChooseGame={chooseGame}
              onAddGame={addGame}
              onOpenGameInReader={openGameInReader}
              onOpenOcr={() => selectTab("ocr")}
              onOpenTextHook={isAvailableTab("texthook", platform) ? () => selectTab("texthook") : undefined}
            />
          </Suspense>
        </DeferredPanel>
        <DeferredPanel active={activeTab === 'settings'}>
          <Suspense fallback={null}>
            <SettingsTab
              active={activeTab === "settings"}
              requestedView={requestedSettingsView}
              onSectionChange={setSettingsSection}
              onRequestConsole={switchToConsole}
              onOpenSetup={openSetup}
            />
          </Suspense>
        </DeferredPanel>
        <ConsolePanel
          active={activeTab === "console"}
          onRequestConsole={switchToConsole}
        />
        <SeasonalDecorations />
      </main>
      </div>
      </div>
      {findQuery !== null && (
        <Suspense fallback={null}>
          <DesktopFind initialQuery={findQuery} onClose={() => setFindQuery(null)} onReader={requestReader} onNavigateTab={selectTab}
            onSettings={openSettings} onOpenSetup={openSetup} />
        </Suspense>
      )}
      {shouldShowInstallSessionModal && installSession ? (
        <InstallSessionModal
          snapshot={installSession}
          onRetry={() => void retryInstallSession()}
          onOpenLogs={() => void openInstallLogs()}
          onQuit={quitInstallFlow}
        />
      ) : null}
      {desktopChangelog ? (
        <WhatsChangedDialog
          changelog={desktopChangelog}
          installSession={installSession}
          backendStatus={desktopUpdateBackendStatus}
          requiresBackendSync={desktopChangelogMode === "update" && window.gsmEnv?.pythonBackend !== false}
          onContinue={() => void closeDesktopChangelog()}
          onRetry={() => void retryInstallSession()}
          onOpenLogs={() => void openInstallLogs()}
          onQuit={quitInstallFlow}
        />
      ) : null}
      {closePromptOpen ? (
        <CloseBehaviorDialog
          onSelect={resolveClosePrompt}
          onCancel={() => setClosePromptOpen(false)}
        />
      ) : null}
    </div>
    </CropBannerLocationContext.Provider>
  );
}
