import { useEffect, useRef, useState } from "react";
import type { TabId } from "../../../shared/desktopTabs";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import type { ReaderRequest } from "../lib/readerLibrary";
import type { DesktopPage, SettingsViewRequest } from "../types/settings";
import { performSettingsCatalogAction } from "./tabs/settingsCatalog";
import { useSettingsDirectory, type DirectoryEntry } from "./tabs/settingsDirectory";
import { useModalDialog } from "./useModalDialog";
import { WorkspaceIcon } from "./Workspace";
import "./DesktopFind.css";

type Props = {
  initialQuery?: string;
  onClose: () => void;
  onReader: (request: ReaderRequest) => void;
  onNavigateTab: (tab: TabId, page?: DesktopPage) => void;
  onSettings: (request: SettingsViewRequest) => void;
  onOpenSetup: () => void;
};

const LOCAL_SETTINGS_TARGETS: Record<string, SettingsViewRequest> = {
  "gsm-external-sources": { view: "external-sources" },
  "desktop-dictionary": { view: "dictionary", focusId: "settings-view-dictionary" },
  "desktop-notifications": { view: "notifications", focusId: "settings-view-notifications" },
  "desktop-appearance-startup": { view: "general", focusId: "icon-style" },
  "desktop-updates": { view: "updates", focusId: "auto-update-gsm" },
  "desktop-gpu": { view: "gpu", focusId: "settings-view-gpu" },
  "desktop-python": { view: "python", focusId: "settings-view-python" },
  "desktop-backups": { view: "backups", focusId: "settings-view-backups" },
  "desktop-data-folder": { view: "storage", focusId: "settings-view-storage" },
};

export function DesktopFind({ initialQuery = "", onClose, onReader, onNavigateTab, onSettings, onOpenSetup }: Props) {
  const t = useTranslation();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const dialog = useModalDialog(search);
  const [query, setQuery] = useState(initialQuery);
  const [selection, setSelection] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const platform = window.gsmEnv?.platform ?? "win32";
  const nativeEditor = window.gsmEnv?.shell === "tauri";
  const { results, quickLinks } = useSettingsDirectory({
    query, platform, nativeEditor, pythonBackend: window.gsmEnv?.pythonBackend !== false,
    hasResourceUsage: platform === "win32" && nativeEditor && Boolean(window.__GSM_INVOKE__),
  });
  const searching = Boolean(query.trim());
  const entries = searching ? results : quickLinks;
  const index = Math.max(0, entries.findIndex(entry => entry.id === selection));
  const selected = entries[index];

  useEffect(() => {
    document.getElementById("settings-result-" + index)?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  const open = async (entry: DirectoryEntry) => {
    if (opening) return;
    const { shortcut: target, openAction } = entry;
    const local = LOCAL_SETTINGS_TARGETS[entry.id];
    if (target?.type === "reader") onReader(target.request);
    else if (target?.type === "tab") {
      if (target.page) onNavigateTab(target.tab, target.page);
      else onNavigateTab(target.tab);
    }
    else if (target?.type === "setup") onOpenSetup();
    else if (target?.type === "fields") {
      onSettings({ view: "mining", destination: { root: "key_settings", subtab: "", query: target.query } });
    } else if (target?.type === "control") {
      onSettings({ view: target.view, focusId: target.focusId });
    } else if (nativeEditor && entry.id === "gsm-obs") {
      onSettings({ view: "obs", focusId: "settings-view-obs" });
    } else if (nativeEditor && openAction.type === "open-gsm-settings") {
      onSettings({ view: "mining", destination: { root: openAction.rootTabKey ?? "", subtab: openAction.subtabKey ?? "" } });
    } else if (openAction.type === "current-tab" && local) {
      onSettings({ ...local });
    } else {
      // A separate settings window can close without making changes. Keep the query for another choice.
      setError(null);
      setOpening(true);
      try {
        if (target?.type === "anki-setup") {
          if (target.preset) await invokeIpc("settings.mining.recommendedAnki", { preset: target.preset });
          else await invokeIpc("settings.mining.recommendedAnki");
        } else {
          const result = await performSettingsCatalogAction(openAction);
          if (result && typeof result === "object" && "success" in result && result.success === false) {
            throw new Error("Settings destination unavailable");
          }
        }
      } catch {
        setError(t(openAction.type === "open-overlay-settings" ? "settings.hub.overlayNotAvailable" : "settings.hub.openFailed"));
      } finally {
        setOpening(false);
        search.current?.focus();
      }
      return;
    }
    onClose();
  };

  return (
    <dialog className="desktop-find-dialog" ref={dialog} aria-label={t("settings.hub.searchLabel")}
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.defaultPrevented) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if ((event.ctrlKey || event.metaKey) && ["k", "f"].includes(event.key.toLowerCase())) {
          event.preventDefault();
          search.current?.select();
        }
      }}>
      <div className="desktop-find-body">
        <div className="desktop-find-input">
          <WorkspaceIcon name="search" />
          <input ref={search} id="settings-hub-search" type="search" role="combobox" autoComplete="off" spellCheck={false}
            aria-label={t("settings.hub.searchLabel")} placeholder={t("settings.workspace.searchPlaceholder")}
            aria-autocomplete="list" aria-expanded="true" aria-controls="settings-directory-results"
            aria-activedescendant={selected ? "settings-result-" + index : undefined} value={query}
            onChange={event => {
              setQuery(event.target.value);
              setError(null);
              setSelection(null);
              if (list.current) list.current.scrollTop = 0;
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.defaultPrevented || !selected) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void open(selected);
              } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const next = (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
                setSelection(entries[next].id);
              }
            }}
          />
          <button type="button" aria-label={t("app.titlebar.close")} onClick={onClose}><WorkspaceIcon name="close" /></button>
        </div>
        {error && <p className="ws-notice" role="alert">{error}</p>}
        <div className="settings-hub-results-header" role="status">
          {!searching ? t("settings.hub.suggested") : !entries.length ? t("settings.hub.noResults")
            : t(entries.length === 1 ? "settings.hub.resultCount" : "settings.hub.resultCountPlural", { count: entries.length })}
        </div>
        <div ref={list} id="settings-directory-results" role="listbox" aria-busy={opening}
          aria-label={t("settings.workspace.searchResults")}>
          {entries.map((entry, i) => {
            const target = entry.shortcut?.type;
            const game = entry.shortcut?.type === "reader" && entry.shortcut.request.kind === "game";
            const location = game ? "home.workspace.savedGames" : target === "reader" || target === "setup" ? "app.tabs.home"
              : entry.id === "desktop-dictionary" ? "app.sidebar.study"
              : nativeEditor && entry.id === "gsm-external-sources" ? "app.sidebar.capture"
              : entry.shortcut?.type === "tab" && entry.shortcut.tab === "stats" && entry.shortcut.page ? "app.tabs.stats"
              : target === "tab" ? "app.tools.navigation"
              : entry.owner === "overlay" ? "settings.catalog.locationOverlay"
              : target === "fields" || target === "anki-setup" || (nativeEditor && entry.openAction.type === "open-gsm-settings")
                ? "app.sidebar.mining" : entry.owner === "python" ? "settings.catalog.locationPython" : "app.tabs.settings";
            return (
              <div key={entry.id} role="presentation" className="settings-directory-item">
                <button type="button" role="option" tabIndex={-1} id={"settings-result-" + i}
                  aria-selected={index === i} aria-disabled={opening}
                  onMouseDown={event => event.preventDefault()} onClick={() => void open(entry)}>
                  <span className="settings-directory-copy">
                    <strong>{entry.label}</strong>
                    {searching && entry.shortDescription && <span>{entry.shortDescription}</span>}
                    {searching && entry.notes && <span>{entry.notes}</span>}
                  </span>
                  <span className={`settings-owner-pill settings-owner-pill--${entry.owner}`}>{t(location)}</span>
                  <WorkspaceIcon name={target === "anki-setup" || entry.owner === "overlay" ? "external" : "arrow"} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </dialog>
  );
}
