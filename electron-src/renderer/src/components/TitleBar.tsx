import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../i18n";
import {
  applyTheme,
  getActiveTheme,
  getNextQuickTheme,
  getShowTitlebarThemeButton,
  getThemeLabel,
  normalizeTheme,
  setShowTitlebarThemeButton,
  THEME_BUTTON_VISIBILITY_EVENT,
  THEME_CHANGED_EVENT,
  THEME_GROUPS,
} from "../lib/theme";
import type { WindowCloseAction } from "../types/models";
import { AppUpdateNotice } from "./AppUpdateNotice";
import { menuTarget, useContextMenu } from "./ContextMenu";
import { linkActions } from "./DesktopContextMenu";
import { SeasonalTitlebarDecorations } from "./SeasonalDecorations";
import "./TitleBar.css";

interface TitlebarState {
  title?: string;
  version?: string;
  maximized?: boolean;
  isAdmin?: boolean;
  isDev?: boolean;
  customTitlebar?: boolean;
  iconUrl?: string | null;
  windowCloseAction?: WindowCloseAction;
  showTitlebarThemeButton?: boolean;
  theme?: string;
}

interface MenuItemDef {
  id: string;
  labelKey: string;
  danger?: boolean;
}

type MenuEntry = MenuItemDef | { separator: true };

interface SupportLinkDef {
  id: string;
  labelKey: string;
  url: string;
}

const GITHUB_URL = "https://github.com/bpwhelan/GameSentenceMiner";
const DISCORD_URL = "https://discord.gg/yP8Qse6bb8";
const SUPPORT_LINKS: SupportLinkDef[] = [
  {
    id: "github-sponsors",
    labelKey: "app.support.githubSponsors",
    url: "https://github.com/sponsors/bpwhelan",
  },
  {
    id: "kofi",
    labelKey: "app.support.kofi",
    url: "https://ko-fi.com/beangate",
  },
  {
    id: "github-star",
    labelKey: "app.support.githubStar",
    url: GITHUB_URL,
  },
];

const HEART_ICON_PATH =
  "M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z";

export function TitleBar({
  onMaximizedChange,
}: {
  onMaximizedChange?: (maximized: boolean) => void;
}) {
  const t = useTranslation();
  const platform = window.gsmEnv?.platform ?? "win32";
  const isMac = platform === "darwin";
  const isWindows = platform === "win32";
  const isTauri = window.gsmEnv?.shell === "tauri";

  const [state, setState] = useState<TitlebarState>({
    title: "GameSentenceMiner",
    version: "",
    maximized: false,
    isAdmin: false,
    isDev: false,
    customTitlebar: isTauri,
    iconUrl: null,
  });
  const [popup, setPopup] = useState<"app" | "support" | "theme" | null>(null);
  const { menu, showMenu } = useContextMenu();
  const [popupPosition, setPopupPosition] = useState({ right: 8, top: 34 });
  const popupRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const supportTriggerRef = useRef<HTMLButtonElement>(null);
  const themeTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = popup === "theme" ? themeTriggerRef : popup === "support" ? supportTriggerRef : menuTriggerRef;
  const [currentTheme, setCurrentTheme] = useState<string>(() => getActiveTheme());
  const [showThemeButton, setShowThemeButton] = useState<boolean>(() =>
    getShowTitlebarThemeButton()
  );
  const [themeBadge, setThemeBadge] = useState<string | null>(null);
  const themeBadgeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const onThemeEvent = (event: Event) => {
      const detail = (event as CustomEvent<string>).detail;
      if (typeof detail === "string") {
        setCurrentTheme(normalizeTheme(detail));
      }
    };
    const onButtonVisibilityEvent = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") {
        setShowThemeButton(detail);
        if (!detail) {
          setThemeBadge(null);
          setPopup((open) => open === "theme" ? null : open);
        }
      }
    };
    window.addEventListener(THEME_CHANGED_EVENT, onThemeEvent);
    window.addEventListener(THEME_BUTTON_VISIBILITY_EVENT, onButtonVisibilityEvent);
    const offTheme = window.ipcRenderer?.on("settings.themeChanged", (_event, next) => {
      if (typeof next === "string") {
        setCurrentTheme(normalizeTheme(next));
      }
    });
    const offButtonVisibility = window.ipcRenderer?.on(
      "settings.showTitlebarThemeButtonChanged",
      (_event, next) => {
        if (typeof next === "boolean") {
          setShowTitlebarThemeButton(next);
          setShowThemeButton(next);
          if (!next) setThemeBadge(null);
        }
      }
    );
    return () => {
      window.removeEventListener(THEME_CHANGED_EVENT, onThemeEvent);
      window.removeEventListener(THEME_BUTTON_VISIBILITY_EVENT, onButtonVisibilityEvent);
      offTheme?.();
      offButtonVisibility?.();
      if (themeBadgeTimerRef.current !== null) {
        window.clearTimeout(themeBadgeTimerRef.current);
        themeBadgeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    let disposed = false;
    void window.ipcRenderer
      .invoke<TitlebarState | null>("window.getTitlebarState")
      .then((snapshot) => {
        if (disposed || !snapshot || typeof snapshot !== "object") return;
        setState((prev) => ({ ...prev, ...snapshot }));
        if (typeof snapshot.showTitlebarThemeButton === "boolean") {
          setShowTitlebarThemeButton(snapshot.showTitlebarThemeButton);
          setShowThemeButton(snapshot.showTitlebarThemeButton);
        }
        if (typeof snapshot.theme === "string" && snapshot.theme.length > 0) {
          setCurrentTheme(normalizeTheme(snapshot.theme));
        }
        onMaximizedChange?.(snapshot.maximized === true);
      })
      .catch(() => {});

    const offMaximized = window.ipcRenderer.on(
      "window.maximizedChanged",
      (_event, next) => {
        const maximized = next === true;
        setState((prev) => (prev.maximized === maximized ? prev : { ...prev, maximized }));
        onMaximizedChange?.(maximized);
      }
    );
    const offIcon = window.ipcRenderer.on(
      "window.titlebarIconChanged",
      (_event, nextUrl) => {
        if (typeof nextUrl === "string") {
          setState((prev) => ({ ...prev, iconUrl: nextUrl }));
        }
      }
    );
    const offCloseAction = window.ipcRenderer.on(
      "settings.windowCloseActionChanged",
      (_event, nextAction) => {
        if (nextAction === "ask" || nextAction === "tray" || nextAction === "quit") {
          setState((prev) =>
            prev.windowCloseAction === nextAction ? prev : { ...prev, windowCloseAction: nextAction }
          );
        }
      }
    );
    return () => {
      disposed = true;
      offMaximized();
      offIcon();
      offCloseAction();
    };
  }, [isTauri, onMaximizedChange]);

  const closePopup = useCallback((restoreFocus = false) => {
    setPopup(null);
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus();
    }
  }, [triggerRef]);

  useLayoutEffect(() => {
    if (!popup || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setPopupPosition({
      right: Math.max(8, window.innerWidth - rect.right),
      top: Math.round(rect.bottom + 4),
    });
  }, [popup, triggerRef]);

  useEffect(() => {
    if (!popup) return;
    popupRef.current?.querySelector<HTMLButtonElement>(
      popup === "theme" ? '[aria-checked="true"]' : "button"
    )?.focus();
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popupRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      closePopup();
    };
    const handleBlurOrResize = () => closePopup();
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", handleBlurOrResize);
    window.addEventListener("blur", handleBlurOrResize);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", handleBlurOrResize);
      window.removeEventListener("blur", handleBlurOrResize);
    };
  }, [popup, triggerRef, closePopup]);

  const handlePopupKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopup(true);
      return;
    }
    if (!["Tab", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")
    );
    if (event.key === "Tab") {
      const boundary = event.shiftKey ? items[0] : items[items.length - 1];
      if (popup !== "support" || document.activeElement === boundary) {
        closePopup();
      }
      return;
    }
    event.preventDefault();
    if (!items.length) return;
    const index = items.findIndex((item) => item === document.activeElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  };

  const toggleMaximize = useCallback(() => {
    if (!isTauri) return;
    void window.ipcRenderer
      .invoke<{ maximized?: boolean } | null>("window.toggleMaximize")
      .then((res) => {
        if (typeof res?.maximized === "boolean") {
          setState((prev) => ({ ...prev, maximized: res.maximized }));
          onMaximizedChange?.(res.maximized);
        }
      })
      .catch(() => {});
  }, [isTauri, onMaximizedChange]);

  const handleMinimize = useCallback(() => {
    if (!isTauri) return;
    void window.ipcRenderer.invoke("window.minimize").catch(() => {});
  }, [isTauri]);

  const handleClose = useCallback(() => {
    if (!isTauri) return;
    void window.ipcRenderer.invoke("window.close").catch(() => {});
  }, [isTauri]);

  const handleDragMouseDown = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (!isTauri || event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, [role="menu"], [role="dialog"], [data-no-drag]')) {
        return;
      }
      if (event.detail === 2) {
        toggleMaximize();
        return;
      }
      void window.ipcRenderer.invoke("window.startDragging").catch(() => {});
    },
    [isTauri, toggleMaximize]
  );

  const runMenuAction = useCallback(
    (id: string) => {
      closePopup();
      void window.ipcRenderer.invoke("window.runMenuAction", id).catch(() => {});
    },
    [closePopup]
  );

  const openSupportLink = useCallback(
    (url: string) => {
      closePopup();
      void window.ipcRenderer.invoke("open-external", url).catch(() => {});
    },
    [closePopup]
  );

  const selectTheme = (next: string) => {
    closePopup(popup === "theme");
    if (next === currentTheme) return;
    setCurrentTheme(next);
    applyTheme(next);
    setThemeBadge(getThemeLabel(next, t));
    if (themeBadgeTimerRef.current !== null) {
      window.clearTimeout(themeBadgeTimerRef.current);
    }
    themeBadgeTimerRef.current = window.setTimeout(() => {
      setThemeBadge(null);
      themeBadgeTimerRef.current = null;
    }, 1600);
    void window.ipcRenderer.invoke("settings.saveSettings", { theme: next }).catch(() => {});
  };

  const menuEntries: MenuEntry[] = [
    { id: "app-menu::update-gsm", labelKey: "app.titlebar.updateGsm" },
    { id: "app-menu::open-folder", labelKey: "app.titlebar.openFolder" },
    ...(isWindows && !state.isAdmin
      ? [{ id: "app-menu::restart-as-admin", labelKey: "app.titlebar.restartAsAdmin" }]
      : []),
    { separator: true },
    { id: "app-menu::docs", labelKey: "app.titlebar.docs" },
    { id: "app-menu::whats-changed", labelKey: "app.titlebar.whatsChanged" },
    { id: "app-menu::export-debug-package", labelKey: "app.titlebar.exportDebug" },
    ...(state.isDev
      ? [
          { separator: true as const },
          { id: "app-menu::dev-reload", labelKey: "app.titlebar.devReload" },
          { id: "app-menu::devtools", labelKey: "app.titlebar.devtools" },
          { id: "app-menu::dev-preview-update", labelKey: "app.titlebar.devPreviewUpdate" },
          { id: "app-menu::dev-clear-preview", labelKey: "app.titlebar.devClearPreview" },
        ]
      : []),
    ...(!isMac
      ? [
          { separator: true as const },
          { id: "app-menu::quit", labelKey: "app.titlebar.quit", danger: true },
        ]
      : []),
  ];

  const versionLabel = state.version ? `v${state.version}` : "";
  const nextThemeLabel = getThemeLabel(getNextQuickTheme(currentTheme), t);
  const themeOpen = popup === "theme";
  const supportOpen = popup === "support";
  const menuOpen = popup === "app";
  const closeButtonLabel =
    state.windowCloseAction === "tray"
      ? t("app.titlebar.minimizeToTray")
      : state.windowCloseAction === "quit"
        ? t("app.titlebar.exitGsm")
        : t("app.titlebar.close");

  return (
    <div
      className={`app-titlebar ${isMac ? "app-titlebar--mac" : ""} ${state.maximized ? "app-titlebar--maximized" : ""}`}
      onMouseDown={handleDragMouseDown}
      onContextMenu={event => {
        if (event.defaultPrevented) return;
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) {
          event.preventDefault();
          return;
        }
        closePopup();
        const button = event.target.closest("button");
        const target = menuTarget(event, button ?? menuTriggerRef.current!);
        const url = button?.dataset.externalUrl;
        showMenu({ target, groups: url ? [linkActions(t, url)] : [
          [!!state.version && { icon: "copy", label: t("app.context.copyVersion", { version: versionLabel }),
            run: () => window.clipboard.writeText(state.version!) },
            showThemeButton && { icon: "theme", label: t("settings.desktop.theme"), run: () => setPopup("theme") }],
          [{ icon: "storage", label: t("app.titlebar.openFolder"), run: () => runMenuAction("app-menu::open-folder") },
            { icon: "activity", label: t("app.console.openLogsFolder"), run: () => window.ipcRenderer.invoke("logs.openFolder") }],
          [{ icon: "updates", label: t("app.titlebar.whatsChanged"), run: () => runMenuAction("app-menu::whats-changed") },
            { icon: "dictionary", label: t("app.titlebar.docs"), run: () => runMenuAction("app-menu::docs") }],
        ] });
      }}
    >
      {menu}
      <div className="app-titlebar__brand">
        {state.iconUrl ? (
          <img className="app-titlebar__icon" src={state.iconUrl} alt="" draggable={false} />
        ) : (
          <span className="app-titlebar__icon-fallback" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
            </svg>
          </span>
        )}
        <span className="app-titlebar__title">{state.title || "GameSentenceMiner"}</span>
        {versionLabel ? <span className="app-titlebar__version">{versionLabel}</span> : null}
      </div>

      <div className="app-titlebar__drag-spacer" aria-hidden="true">
        <SeasonalTitlebarDecorations />
      </div>

      <div className="app-titlebar__actions" data-no-drag>
        <AppUpdateNotice />
        {showThemeButton ? (
          <>
            {themeBadge ? (
              <span className="app-titlebar__theme-badge" role="status" aria-live="polite">
                {themeBadge}
              </span>
            ) : null}
            <button
              ref={themeTriggerRef}
              type="button"
              className={`app-titlebar__icon-btn app-titlebar__theme-btn ${themeOpen ? "is-open" : ""}`}
              aria-label={t("app.titlebar.cycleTheme", { theme: nextThemeLabel })}
              aria-description={t("settings.desktop.showTitlebarThemeButtonHelp")}
              aria-haspopup="menu"
              aria-expanded={themeOpen}
              aria-controls={themeOpen ? "app-titlebar-themes" : undefined}
              onClick={(event) => selectTheme(getNextQuickTheme(currentTheme, event.shiftKey ? -1 : 1))}
              onContextMenu={(event) => {
                event.preventDefault();
                setPopup("theme");
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setPopup("theme");
                }
              }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="13.5" cy="6.5" r="0.5" fill="currentColor" />
                <circle cx="17.5" cy="10.5" r="0.5" fill="currentColor" />
                <circle cx="8.5" cy="7.5" r="0.5" fill="currentColor" />
                <circle cx="6.5" cy="12.5" r="0.5" fill="currentColor" />
                <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z" />
              </svg>
            </button>
          </>
        ) : null}
        {/* Intentionally omit `data-tip` / `title` tooltips on the theme, GitHub, Discord, and Support
            titlebar icon buttons; keep `aria-label` for accessibility only. */}
        <button
          type="button"
          className="app-titlebar__icon-btn icon-link"
          aria-label={t("app.header.github")}
          data-external-url={GITHUB_URL}
          onClick={() => openSupportLink(GITHUB_URL)}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 2C6.477 2 2 6.484 2 12.021c0 4.428 2.865 8.184 6.839 9.504.5.092.682-.217.682-.483 0-.237-.009-.868-.014-1.703-2.782.605-3.369-1.342-3.369-1.342-.454-1.157-1.11-1.465-1.11-1.465-.908-.62.069-.608.069-.608 1.004.07 1.532 1.032 1.532 1.032.892 1.53 2.341 1.088 2.91.832.091-.647.35-1.088.636-1.339-2.221-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.025A9.564 9.564 0 0 1 12 6.844c.85.004 1.705.115 2.504.337 1.909-1.295 2.748-1.025 2.748-1.025.546 1.378.202 2.397.1 2.65.64.7 1.028 1.595 1.028 2.688 0 3.847-2.337 4.695-4.566 4.944.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.749 0 .268.18.579.688.481C19.138 20.2 22 16.448 22 12.021 22 6.484 17.523 2 12 2z" />
          </svg>
        </button>
        <button
          type="button"
          className="app-titlebar__icon-btn icon-link"
          aria-label={t("app.header.discord")}
          data-external-url={DISCORD_URL}
          onClick={() => openSupportLink(DISCORD_URL)}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20.317 4.369A19.791 19.791 0 0 0 16.885 3.2a.074.074 0 0 0-.079.037c-.34.607-.719 1.396-.984 2.013a18.524 18.524 0 0 0-5.614 0 12.51 12.51 0 0 0-.997-2.013.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.684 4.369a.069.069 0 0 0-.032.027C.533 9.09-.32 13.579.099 18.021a.082.082 0 0 0 .031.056c2.128 1.566 4.195 2.518 6.29 3.155a.077.077 0 0 0 .084-.027c.484-.662.917-1.362 1.291-2.104a.076.076 0 0 0-.041-.104c-.693-.263-1.353-.577-1.984-.942a.077.077 0 0 1-.008-.127c.133-.1.266-.203.392-.308a.074.074 0 0 1 .077-.01c4.172 1.905 8.683 1.905 12.813 0a.073.073 0 0 1 .078.009c.127.105.26.208.393.308a.077.077 0 0 1-.006.127 12.298 12.298 0 0 1-1.985.942.076.076 0 0 0-.04.105c.375.74.808 1.44 1.29 2.104a.076.076 0 0 0 .084.028c2.096-.637 4.163-1.589 6.291-3.155a.077.077 0 0 0 .03-.055c.5-5.177-.838-9.637-3.548-13.625a.061.061 0 0 0-.03-.028zM8.02 15.331c-1.183 0-2.156-1.085-2.156-2.419 0-1.333.955-2.418 2.156-2.418 1.21 0 2.175 1.095 2.156 2.418 0 1.334-.955 2.419-2.156 2.419zm7.974 0c-1.183 0-2.156-1.085-2.156-2.419 0-1.333.955-2.418 2.156-2.418 1.21 0 2.175 1.095 2.156 2.418 0 1.334-.946 2.419-2.156 2.419z" />
          </svg>
        </button>
        <button
          ref={supportTriggerRef}
          type="button"
          className={`app-titlebar__icon-btn icon-link app-titlebar__support-btn ${supportOpen ? "is-open" : ""}`}
          aria-label={t("app.header.support")}
          aria-haspopup="dialog"
          aria-expanded={supportOpen}
          aria-controls={supportOpen ? "app-titlebar-support" : undefined}
          onClick={() => setPopup(supportOpen ? null : "support")}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
            <path d={HEART_ICON_PATH} />
          </svg>
        </button>
        <button
          ref={menuTriggerRef}
          type="button"
          className={`app-titlebar__icon-btn app-titlebar__menu-btn ${menuOpen ? "is-open" : ""}`}
          aria-label={t("app.titlebar.menu")}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? "app-titlebar-menu" : undefined}
          onClick={() => setPopup(menuOpen ? null : "app")}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <path d="M2.5 4.25h11M2.5 8h11M2.5 11.75h11" />
          </svg>
        </button>

        {!isMac && (
          <>
            <span className="app-titlebar__divider" aria-hidden="true" />
            <div className="app-titlebar__window-controls">
              <button
                type="button"
                className="app-titlebar__win-btn"
                aria-label={t("app.titlebar.minimize")}
                onClick={handleMinimize}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1 5h8" stroke="currentColor" strokeWidth="1.1" />
                </svg>
              </button>
              <button
                type="button"
                className="app-titlebar__win-btn"
                aria-label={t(state.maximized ? "app.titlebar.restore" : "app.titlebar.maximize")}
                onClick={toggleMaximize}
              >
                {state.maximized ? (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <path d="M3 3V1.5h5.5V7H7" stroke="currentColor" strokeWidth="1.05" />
                    <rect x="1.5" y="3" width="5.5" height="5.5" stroke="currentColor" strokeWidth="1.05" />
                  </svg>
                ) : (
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1.05" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="app-titlebar__win-btn app-titlebar__win-btn--close"
                aria-label={closeButtonLabel}
                onClick={handleClose}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </>
        )}
      </div>

      {themeOpen
        ? createPortal(
            <div
              ref={popupRef}
              id="app-titlebar-themes"
              className="app-titlebar-menu app-titlebar-themes"
              role="menu"
              aria-label={t("settings.desktop.theme")}
              style={popupPosition}
              onKeyDown={handlePopupKeyDown}
            >
              {THEME_GROUPS.map((group) => (
                <div key={group.category} role="group" aria-label={t(group.labelKey)}>
                  <div className="app-titlebar-themes__heading" aria-hidden="true">
                    {t(group.labelKey)}
                  </div>
                  {group.themes.map(({ id }) => (
                    <button
                      key={id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={id === currentTheme}
                      tabIndex={-1}
                      onClick={() => selectTheme(id)}
                    >
                      <span className="app-titlebar-themes__swatch" data-theme={id} aria-hidden="true" />
                      {getThemeLabel(id, t)}
                      {id === currentTheme && (
                        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="m3 8 3.5 3.5L13 5" fill="none" stroke="currentColor" strokeWidth="2" />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>
              ))}
            </div>,
            document.body
          )
        : null}

      {supportOpen
        ? createPortal(
            <div
              ref={popupRef}
              id="app-titlebar-support"
              className="app-titlebar-menu app-titlebar-support-popover"
              role="dialog"
              aria-labelledby="app-titlebar-support-title"
              style={popupPosition}
              onKeyDown={handlePopupKeyDown}
            >
              <div id="app-titlebar-support-title" className="app-titlebar-support-popover__header">
                <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
                  <path d={HEART_ICON_PATH} />
                </svg>
                <span>{t("app.header.support")}</span>
              </div>
              <div role="separator" className="app-titlebar-menu__separator" />
              {SUPPORT_LINKS.map((link) => (
                <button
                  key={link.id}
                  type="button"
                  className="app-titlebar-support-popover__item"
                  onClick={() => openSupportLink(link.url)}
                >
                  <span>{t(link.labelKey)}</span>
                  <svg
                    className="app-titlebar-support-popover__ext"
                    width="11"
                    height="11"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M6 3.5h6.5V10M12.5 3.5L5.5 10.5" />
                  </svg>
                </button>
              ))}
            </div>,
            document.body
          )
        : null}

      {menuOpen
        ? createPortal(
            <div
              ref={popupRef}
              id="app-titlebar-menu"
              className="app-titlebar-menu"
              role="menu"
              aria-label={t("app.titlebar.menu")}
              style={popupPosition}
              onKeyDown={handlePopupKeyDown}
            >
              {menuEntries.map((entry, idx) =>
                "separator" in entry ? (
                  <div key={`sep-${idx}`} role="separator" className="app-titlebar-menu__separator" />
                ) : (
                  <button
                    key={entry.id}
                    type="button"
                    role="menuitem"
                    className={entry.danger ? "app-titlebar-menu__danger" : undefined}
                    onClick={() => runMenuAction(entry.id)}
                  >
                    {t(entry.labelKey)}
                  </button>
                )
              )}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}
