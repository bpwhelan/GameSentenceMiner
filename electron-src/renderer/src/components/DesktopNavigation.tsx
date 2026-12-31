import { useEffect, useRef, useState, type MouseEvent } from "react";
import { DESKTOP_TABS, isAvailableTab, type TabId } from "../../../shared/desktopTabs";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import type { DesktopPage, SettingsSection, SettingsViewRequest } from "../types/settings";
import type { ReaderRequest } from "../lib/readerLibrary";
import { menuTarget, useContextMenu, type MenuAction, type MenuGroup } from "./ContextMenu";
import { SeasonalNavigationDecorations } from "./SeasonalDecorations";
import { WorkspaceIcon } from "./Workspace";
import "./DesktopNavigation.css";

type Props = {
  active: TabId;
  section: SettingsSection;
  platform: string;
  onSelect: (tab: TabId, page?: DesktopPage) => void;
  onSettings: (request: SettingsViewRequest) => void;
  onReader: (request: ReaderRequest) => void;
  onFind: () => void;
  onPrefetchStats: () => void;
};

const icons: Record<TabId, string> = {
  obs: "reader", stats: "stats", launcher: "play", ocr: "ocr", texthook: "texthook",
  speech: "speech", textprocessing: "advanced", console: "activity", settings: "settings",
};

export function DesktopNavigation({ active, section, platform, onSelect, onSettings, onReader, onFind, onPrefetchStats }: Props) {
  const t = useTranslation();
  const mac = platform === "darwin";
  const nativeEditor = window.gsmEnv?.shell === "tauri";
  const [overlayError, setOverlayError] = useState(false);
  const [opening, setOpening] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const current = active === "settings" ? section : active;
  const { menu, showMenu } = useContextMenu();
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey || event.altKey ||
          !(mac ? event.metaKey : event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      const settingsFind = key === "f" && (current === "settings" || current === "dictionary" || current === "external-sources");
      if (!settingsFind && key !== "k") return;
      const editing = event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('textarea, select, input:not([type="search"]), [role="textbox"]'));
      if ((!settingsFind && editing) || document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return;
      event.preventDefault();
      onFind();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, [mac, current, onFind]);

  useEffect(() => {
    setOverlayError(false);
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  async function openOverlay() {
    setOverlayError(false);
    setOpening(true);
    try {
      const result = await invokeIpc<{ success?: boolean }>("settings.openOverlaySettings");
      setOverlayError(result?.success === false);
    } catch {
      setOverlayError(true);
    } finally {
      setOpening(false);
    }
  }

  function shortcuts(event: MouseEvent<HTMLButtonElement>, id: TabId | SettingsSection | "overlay") {
    const setting = (icon: string, label: string, view: SettingsViewRequest["view"], focusId?: string): MenuAction =>
      ({ icon, label: t(label), run: () => onSettings({ view, focusId }) });
    const mining = (icon: string, root: string, subtab = ""): MenuAction =>
      ({ icon, label: t(`mining.sections.${root}`), run: () => onSettings({ view: "mining", destination: { root, subtab } }) });
    const games: MenuGroup = [
      { icon: "reader", label: t("home.workspace.chooseGame"), run: () => onReader({ kind: "choose" }) },
      { icon: "add", label: t("home.workspace.addGame"), run: () => onReader({ kind: "add" }) },
    ];
    const capture: MenuGroup = [
      { icon: "capture", label: t("home.workspace.capture"), run: () => onReader({ kind: "capture" }) },
      nativeEditor && setting("settings", "home.workspace.captureSettings", "obs"),
    ];
    const filters: MenuGroup = [
      { icon: "advanced", label: t("textProcessing.processorListTitle"), run: () => onSelect("textprocessing") },
      { icon: "exclude", label: t("sentenceExclusions.title"), run: () => onSelect("textprocessing", "excluded") },
    ];
    let groups: MenuGroup[];
    switch (id) {
      case "obs":
        groups = [games, capture, [{ icon: "external", label: t("reader.browser"), run: () => invokeIpc("openTexthooker") }]];
        break;
      case "launcher":
        groups = [games, [setting("overlay", "home.overlay.startupSettings", "general", "settings-overlay-start-mode"),
          nativeEditor && mining("mining", "profiles")]];
        break;
      case "stats":
        groups = [[{ icon: "stats", label: t("stats.settings.defaultView"), run: () => onSelect("stats", "stats-view") },
          { icon: "layout", label: t("stats.settings.webPage"), run: () => onSelect("stats", "stats-target") }]];
        break;
      case "textprocessing":
        groups = [filters];
        break;
      case "ocr": case "texthook": case "speech": case "external-sources":
        groups = [capture, filters, [nativeEditor && mining("keyboard", "hotkeys")]];
        break;
      case "dictionary":
        groups = [[{ icon: "dictionary", label: t("app.context.dictionarySettings"), run: () => invokeIpc("dictionary.openSettings") },
          { icon: "external", label: t("settings.dictionary.openJiten"), run: () => invokeIpc("dictionary.openJitenSettings") }]];
        break;
      case "mining":
        groups = [[mining("mining", "anki", "general"), mining("camera", "screenshot"), mining("capture", "audio", "audio"),
          mining("translate", "ai", "general"), mining("keyboard", "hotkeys")],
          [mining("settings", "profiles"), { icon: "external", label: t("nativeDialogs.anki.title"),
            run: () => invokeIpc("settings.mining.recommendedAnki") }]];
        break;
      case "overlay":
        groups = [[{ icon: "overlay", label: t("home.actions.overlaySettings"), run: openOverlay },
          nativeEditor && { icon: "keyboard", label: t("mining.sections.hotkeys"),
            run: () => invokeIpc("settings.openOverlaySettings", { page: "interaction-hotkeys" }) },
          setting("settings", "home.overlay.startupSettings", "general", "settings-overlay-start-mode"),
          nativeEditor && platform !== "win32" && { icon: "ocr", label: t("home.actions.overlayCalibration"),
            run: () => invokeIpc("settings.openOverlayCalibration") }]];
        break;
      case "console":
        groups = [[{ icon: "activity", label: t("stats.logs"), run: () => onSelect("console") },
          { icon: "storage", label: t("app.console.openLogsFolder"), run: () => invokeIpc("logs.openFolder") },
          { icon: "backups", label: t("app.titlebar.exportDebug"), run: () => invokeIpc("window.runMenuAction", "app-menu::export-debug-package") }]];
        break;
      case "settings":
        groups = [[setting("theme", "settings.workspace.appearance", "general", "theme-select"),
          setting("notifications", "settings.notifications.title", "notifications"),
          nativeEditor && setting("capture", "nativeReplay.settingsTitle", "obs")],
          [setting("updates", "settings.updates.title", "updates"), setting("backups", "settings.backup.title", "backups"),
            setting("storage", "settings.workspace.storage", "storage")]];
        break;
    }
    showMenu({ target: menuTarget(event, event.currentTarget), label: t("app.tools.navigation"), groups });
  }

  function link(id: TabId | SettingsSection) {
    const isSection = id === "dictionary" || id === "mining" || id === "external-sources";
    if (isSection ? !nativeEditor : !isAvailableTab(id, platform)) return null;
    const label = id === "dictionary" ? "settings.dictionary.title" : id === "mining" ? "app.sidebar.mining"
      : id === "external-sources" ? "settings.catalog.externalSources.label"
      : id === "speech" ? "app.sidebar.speech" : DESKTOP_TABS.find(tab => tab.id === id)!.labelKey;
    const warmup = id === "stats" ? onPrefetchStats : undefined;
    return (
      <button type="button" className={`tab-button${current === id ? " active" : ""}`} data-page={id}
        aria-current={current === id ? "page" : undefined}
        onPointerEnter={warmup} onPointerDown={warmup} onFocus={warmup}
        onContextMenu={event => shortcuts(event, id)}
        onClick={() => isSection || id === "settings" ? onSettings({ view: id }) : onSelect(id)}>
        <WorkspaceIcon name={isSection ? id : icons[id]} />
        <span>{t(label)}</span>
      </button>
    );
  }

  return (
    <nav ref={nav} className="desktop-nav" aria-label={t("app.tools.navigation")} onKeyDown={event => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const buttons = Array.from(event.currentTarget.querySelectorAll("button:enabled"));
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      (buttons[next] as HTMLButtonElement).focus();
    }}>
      <button type="button" className="desktop-find" aria-haspopup="dialog" aria-label={t("settings.hub.searchLabel")}
        aria-keyshortcuts={mac ? "Meta+k" : "Control+k"} onClick={onFind}>
        <WorkspaceIcon name="search" />
        <span>{t("app.tools.find")}</span>
        <kbd>{t(mac ? "app.tools.findShortcutMac" : "app.tools.findShortcut")}</kbd>
      </button>
      <div className="desktop-nav-group">
        {link("obs")}
        {link("stats")}
        {link("launcher")}
      </div>
      <div className="desktop-nav-group">
        <h2>{t("app.sidebar.capture")}</h2>
        {link("ocr")}
        {link("texthook")}
        {link("speech")}
        {link("external-sources")}
        {link("textprocessing")}
      </div>
      <div className="desktop-nav-group">
        <h2>{t("app.sidebar.study")}</h2>
        {link("dictionary")}
        {link("mining")}
        <button type="button" className="tab-button" data-page="overlay" disabled={opening}
          onContextMenu={event => shortcuts(event, "overlay")}
          aria-label={t("home.actions.overlaySettings")} onClick={() => void openOverlay()}>
          <WorkspaceIcon name="overlay" />
          <span>{t("home.overlay.title")}</span>
          <WorkspaceIcon name="external" />
        </button>
        {overlayError && <p role="alert">{t("home.overlay.openSettingsError")}</p>}
      </div>
      <SeasonalNavigationDecorations />
      <div className="desktop-nav-group desktop-nav-bottom">
        {link("console")}
        {link("settings")}
      </div>
      {menu}
    </nav>
  );
}
