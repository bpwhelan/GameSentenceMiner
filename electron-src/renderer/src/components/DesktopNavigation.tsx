import { useEffect, useRef, useState } from "react";
import { DESKTOP_TABS, isAvailableTab, type TabId } from "../../../shared/desktopTabs";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import type { SettingsSection } from "../types/settings";
import { SeasonalNavigationDecorations } from "./SeasonalDecorations";
import { WorkspaceIcon } from "./Workspace";
import "./DesktopNavigation.css";

type Props = {
  active: TabId;
  section: SettingsSection;
  platform: string;
  onSelect: (tab: TabId) => void;
  onSettings: (section: SettingsSection) => void;
  onFind: () => void;
  onPrefetchStats: () => void;
};

const icons: Record<TabId, string> = {
  obs: "reader", stats: "stats", launcher: "play", ocr: "ocr", texthook: "texthook",
  speech: "speech", textprocessing: "advanced", console: "activity", settings: "settings",
};

export function DesktopNavigation({ active, section, platform, onSelect, onSettings, onFind, onPrefetchStats }: Props) {
  const t = useTranslation();
  const mac = platform === "darwin";
  const nativeEditor = window.gsmEnv?.shell === "tauri";
  const [overlayError, setOverlayError] = useState(false);
  const [opening, setOpening] = useState(false);
  const nav = useRef<HTMLElement>(null);
  const current = active === "settings" ? section : active;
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
        onClick={() => isSection || id === "settings" ? onSettings(id) : onSelect(id)}>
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
    </nav>
  );
}
