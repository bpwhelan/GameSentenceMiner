import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DESKTOP_TABS, isAvailableTab, isControlledTab, type ControlledTab, type TabId,
} from "../../../shared/desktopTabs";
import { useTranslation } from "../i18n";
import { SeasonalTabBarDecorations } from "./SeasonalDecorations";
import { WorkspaceIcon } from "./Workspace";
import "./DesktopNavigation.css";

type Props = {
  active: TabId;
  pinned: ControlledTab[];
  platform: string;
  guideTarget: "obs" | "capture" | null;
  onSelect: (tab: TabId) => void;
  onCustomize: () => void;
  onFind: () => void;
  onPrefetchStats: () => void;
};

const toolIcons: Record<ControlledTab, string> = {
  textprocessing: "advanced", speech: "speech", launcher: "play", stats: "capture", console: "activity",
};

export function DesktopNavigation({ active, pinned, platform, guideTarget, onSelect, onCustomize, onFind, onPrefetchStats }: Props) {
  const t = useTranslation();
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const mac = platform === "darwin";
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.shiftKey || event.altKey ||
          !(mac ? event.metaKey : event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      const editing = event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('textarea, select, input:not([type="search"]), [role="textbox"]'));
      if (editing || document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])')) return;
      event.preventDefault();
      setOpen(false);
      onFind();
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, [mac, onFind]);

  const supported = DESKTOP_TABS.filter(tab => isAvailableTab(tab.id, platform));
  const primary = supported.filter(({ id }) => !isControlledTab(id) || pinned.includes(id));
  const tools = supported.flatMap(({ id, labelKey }) =>
    isControlledTab(id) && !pinned.includes(id) ? [{ id, labelKey }] : [],
  );
  const currentTool = tools.find(({ id }) => id === active);
  const statsWarmup = { onPointerEnter: onPrefetchStats, onPointerDown: onPrefetchStats, onFocus: onPrefetchStats };

  useEffect(() => { setOpen(false); }, [active]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);
  useLayoutEffect(() => {
    const panel = menu.current;
    if (!open || !panel) return;
    const align = () => {
      panel.style.right = "0";
      const left = panel.getBoundingClientRect().left;
      if (left < 8) panel.style.right = `${left - 8}px`;
    };
    align();
    (panel.querySelector<HTMLButtonElement>('[aria-current="page"]') ?? panel.querySelector("button"))?.focus();
    window.addEventListener("resize", align);
    return () => window.removeEventListener("resize", align);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <header className="tab-bar">
      <nav className="tab-buttons" aria-label={t("app.tools.navigation")}>
        {primary.map(({ id, labelKey }) => {
          const highlighted = guideTarget === "capture" ? id === "texthook" || id === "ocr"
            : guideTarget === "obs" && active !== "obs" && id === "obs";
          return (
            <button type="button" key={id}
              className={`tab-button ${active === id ? "active" : ""}`}
              aria-current={active === id ? "page" : undefined}
              data-setup-target={highlighted || undefined}
              aria-describedby={highlighted ? "setup-guide-hint" : undefined}
              onClick={() => onSelect(id)} {...(id === "stats" && statsWarmup)}>
              {t(labelKey)}
            </button>
          );
        })}
        {tools.length > 0 && (
          <div className="desktop-tools" ref={wrapper} onKeyDown={event => {
            if (event.key === "Escape" && open) {
              event.preventDefault();
              event.stopPropagation();
              close();
              return;
            }
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            if (!open) { setOpen(true); return; }
            const items = Array.from(menu.current!.querySelectorAll("button"));
            const index = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
            items[next].focus();
          }}>
            <button type="button" ref={trigger} className={`tab-button desktop-tools-toggle${currentTool ? " active" : ""}`}
              aria-expanded={open} aria-controls={open ? "desktop-tools-menu" : undefined}
              aria-current={currentTool ? "page" : undefined}
              onClick={() => setOpen(value => !value)}>
              {t("app.tools.title")}
              {currentTool && <span>{t(currentTool.labelKey)}</span>}
              <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="m2 4 4 4 4-4" /></svg>
            </button>
            {open && (
              <div ref={menu} id="desktop-tools-menu" className="desktop-tools-menu">
                {tools.map(({ id, labelKey }) => (
                  <button key={id} type="button" data-tool={id}
                    aria-current={id === active ? "page" : undefined}
                    onClick={() => { close(); onSelect(id); }} {...(id === "stats" && statsWarmup)}>
                    <WorkspaceIcon name={toolIcons[id]} />
                    <span>{t(labelKey)}<small>{t(`app.tools.${id}`)}</small></span>
                  </button>
                ))}
                <button type="button" className="desktop-tools-customize" onClick={() => { close(); onCustomize(); }}>
                  <WorkspaceIcon name="layout" />{t("app.tools.customize")}
                </button>
              </div>
            )}
          </div>
        )}
      </nav>
      <button type="button" className="desktop-find" aria-label={t("settings.hub.searchLabel")}
        aria-keyshortcuts={mac ? "Meta+k" : "Control+k"} onClick={onFind}>
        <WorkspaceIcon name="search" />
        <span>{t("app.tools.find")}</span>
        <kbd>{t(mac ? "app.tools.findShortcutMac" : "app.tools.findShortcut")}</kbd>
      </button>
      <SeasonalTabBarDecorations />
    </header>
  );
}
