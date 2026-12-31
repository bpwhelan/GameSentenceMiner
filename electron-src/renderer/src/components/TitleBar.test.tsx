// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { applyTheme, CYCLE_THEMES, DEFAULT_THEME, setShowTitlebarThemeButton, THEMES } from "../lib/theme";
import { TitleBar } from "./TitleBar";
import { choose, openMenu } from "../../test/contextMenu";

describe("TitleBar", () => {
  let container: HTMLDivElement;
  let root: Root;
  let invokeMock: ReturnType<typeof vi.fn>;
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    listeners.clear();
    applyTheme(DEFAULT_THEME);
    setShowTitlebarThemeButton(true);
    invokeMock = vi.fn(async (channel: string) => {
      if (channel === "window.getTitlebarState") {
        return {
          title: "GameSentenceMiner",
          version: "2026.11.0",
          maximized: false,
          isAdmin: false,
          isDev: true,
          customTitlebar: true,
          iconUrl: "data:image/png;base64,abc",
          showTitlebarThemeButton: true,
          theme: DEFAULT_THEME,
        };
      }
      if (channel === "window.toggleMaximize") {
        return { maximized: true };
      }
      if (channel === "settings.getAppUpdateStatus") {
        return { updateAvailable: false, latestVersion: null };
      }
      return null;
    });

    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: vi.fn(),
        on: (channel: string, cb: (...args: unknown[]) => void) => {
          const list = listeners.get(channel) ?? [];
          list.push(cb);
          listeners.set(channel, list);
          return () => {
            listeners.set(
              channel,
              (listeners.get(channel) ?? []).filter((entry) => entry !== cb)
            );
          };
        },
        once: vi.fn(),
        removeListener: vi.fn(),
        removeAllListeners: vi.fn(),
      },
    });

    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "win32", shell: "tauri" },
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("copies the exact version from the title bar and opens the existing theme picker", async () => {
    vi.stubGlobal("clipboard", { writeText: vi.fn() });
    await act(async () => root.render(<I18nProvider><TitleBar /></I18nProvider>));
    const spacer = container.querySelector(".app-titlebar__drag-spacer")!;
    await openMenu(spacer);
    await choose("Copy version v2026.11.0");
    expect(window.clipboard.writeText).toHaveBeenCalledWith("2026.11.0");
    expect(invokeMock).not.toHaveBeenCalledWith("window.startDragging");
    await openMenu(spacer);
    await choose("Theme");
    expect(document.querySelector("#app-titlebar-themes")).not.toBeNull();
  });

  it("renders title, version, icon, drag behavior, and window controls on Windows", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <TitleBar />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector(".app-titlebar__title")?.textContent).toBe("GameSentenceMiner");
    expect(container.querySelector(".app-titlebar__version")?.textContent).toBe("v2026.11.0");
    expect(container.querySelector<HTMLImageElement>(".app-titlebar__icon")?.src).toContain(
      "data:image/png;base64,abc"
    );

    const dragSpacer = container.querySelector<HTMLElement>(".app-titlebar__drag-spacer")!;
    await act(async () => {
      dragSpacer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1 }));
    });
    expect(invokeMock).toHaveBeenCalledWith("window.startDragging");

    await act(async () => {
      dragSpacer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 2 }));
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("window.toggleMaximize");
    expect(container.querySelector('button[aria-label="Restore"]')).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Minimize"]')!.click();
      container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("window.minimize");
    expect(invokeMock).toHaveBeenCalledWith("window.close");

    // Live maximized event updates button label back to Maximize.
    await act(async () => {
      for (const cb of listeners.get("window.maximizedChanged") ?? []) cb({}, false);
    });
    expect(container.querySelector('button[aria-label="Maximize"]')).toBeInstanceOf(HTMLButtonElement);
  });

  it("opens the app menu, dispatches menu actions, and closes on Escape", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <TitleBar />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const menuTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="App menu"]')!;
    await act(async () => {
      menuTrigger.click();
    });

    const menu = document.querySelector<HTMLElement>("#app-titlebar-menu");
    expect(menu).toBeInstanceOf(HTMLElement);
    const items = Array.from(menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const labels = items.map((item) => item.textContent);
    expect(labels).toContain("Update GSM");
    expect(labels).toContain("Open GSM Folder");
    expect(labels).toContain("Restart as Admin");
    expect(labels).toContain("Open Documentation");
    expect(labels).toContain("Export Debug Package");
    expect(labels).toContain("Reload UI");
    expect(labels).toContain("Quit");

    await act(async () => {
      items.find((item) => item.textContent === "Open GSM Folder")!.click();
    });
    expect(invokeMock).toHaveBeenCalledWith("window.runMenuAction", "app-menu::open-folder");
    expect(document.querySelector("#app-titlebar-menu")).toBeNull();

    // Reopen and close with Escape -> restores focus to trigger.
    await act(async () => {
      menuTrigger.click();
    });
    await act(async () => {
      document.querySelector("#app-titlebar-menu")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(document.querySelector("#app-titlebar-menu")).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);
  });

  it("omits Windows window controls on macOS", async () => {
    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "darwin", shell: "tauri" },
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <TitleBar />
        </I18nProvider>
      );
      await Promise.resolve();
    });

    expect(container.querySelector(".app-titlebar--mac")).toBeInstanceOf(HTMLElement);
    expect(container.querySelector(".app-titlebar__window-controls")).toBeNull();
  });

  it("renders a Support GSM toolbar button next to GitHub and Discord and opens support links", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <TitleBar />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const actionButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".app-titlebar__actions > .app-titlebar__icon-btn")
    );
    expect(actionButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Switch theme to Catppuccin Mocha",
      "GitHub",
      "Discord",
      "Support GSM",
      "App menu",
    ]);

    const [themeButton, githubButton, discordButton, supportTrigger, menuTrigger] = actionButtons;
    for (const button of [themeButton, githubButton, discordButton, supportTrigger]) {
      expect(button.getAttribute("data-tip")).toBeNull();
      expect(button.getAttribute("title")).toBeNull();
    }

    await act(async () => {
      supportTrigger.click();
    });

    const popover = document.querySelector<HTMLElement>("#app-titlebar-support");
    expect(popover).toBeInstanceOf(HTMLElement);
    const links = Array.from(popover!.querySelectorAll<HTMLButtonElement>("button"));
    expect(links.map((item) => item.textContent)).toEqual([
      "GitHub Sponsors (Preferred)",
      "Ko-fi",
      "Star on GitHub (Free)",
    ]);
    expect(document.activeElement).toBe(links[0]);

    await act(async () => {
      links[0].click();
    });
    expect(invokeMock).toHaveBeenCalledWith("open-external", "https://github.com/sponsors/bpwhelan");
    expect(document.querySelector("#app-titlebar-support")).toBeNull();

    // Open again, test Ko-fi link
    await act(async () => {
      supportTrigger.click();
    });
    await act(async () => {
      document
        .querySelectorAll<HTMLButtonElement>("#app-titlebar-support button")[1]
        .click();
    });
    expect(invokeMock).toHaveBeenCalledWith("open-external", "https://ko-fi.com/beangate");

    // Open again, test Star on GitHub link
    await act(async () => {
      supportTrigger.click();
    });
    await act(async () => {
      document
        .querySelectorAll<HTMLButtonElement>("#app-titlebar-support button")[2]
        .click();
    });
    expect(invokeMock).toHaveBeenCalledWith("open-external", "https://github.com/bpwhelan/GameSentenceMiner");

    // Opening app menu closes support popover, and Escape restores focus on support popover
    await act(async () => {
      supportTrigger.click();
    });
    expect(document.querySelector("#app-titlebar-support")).toBeInstanceOf(HTMLElement);
    await act(async () => {
      menuTrigger.click();
    });
    expect(document.querySelector("#app-titlebar-support")).toBeNull();
    expect(document.querySelector("#app-titlebar-menu")).toBeInstanceOf(HTMLElement);

    await act(async () => {
      supportTrigger.click();
    });
    expect(document.querySelector("#app-titlebar-menu")).toBeNull();
    await act(async () => {
      document.querySelector("#app-titlebar-support")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      );
    });
    expect(document.querySelector("#app-titlebar-support")).toBeNull();
    expect(document.activeElement).toBe(supportTrigger);
  });

  it("updates the close button aria-label without adding a tooltip when windowCloseAction changes", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <TitleBar />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const closeButton = container.querySelector<HTMLButtonElement>(".app-titlebar__win-btn--close")!;
    expect(closeButton.getAttribute("aria-label")).toBe("Close");
    expect(closeButton.getAttribute("data-tip")).toBeNull();
    expect(closeButton.getAttribute("title")).toBeNull();

    await act(async () => {
      for (const cb of listeners.get("settings.windowCloseActionChanged") ?? []) cb({}, "tray");
    });
    expect(closeButton.getAttribute("aria-label")).toBe("Minimize to tray");
    expect(closeButton.getAttribute("data-tip")).toBeNull();

    await act(async () => {
      for (const cb of listeners.get("settings.windowCloseActionChanged") ?? []) cb({}, "quit");
    });
    expect(closeButton.getAttribute("aria-label")).toBe("Exit GSM");
    expect(closeButton.getAttribute("data-tip")).toBeNull();

    await act(async () => {
      for (const cb of listeners.get("settings.windowCloseActionChanged") ?? []) cb({}, "ask");
    });
    expect(closeButton.getAttribute("aria-label")).toBe("Close");
    expect(closeButton.getAttribute("data-tip")).toBeNull();
  });

  it("cycles forward and Shift-clicks backward around the titlebar theme cycle", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <TitleBar />
          </I18nProvider>
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const themeButton = container.querySelector<HTMLButtonElement>(".app-titlebar__theme-btn")!;
      expect(themeButton).toBeInstanceOf(HTMLButtonElement);
      expect(themeButton.getAttribute("data-tip")).toBeNull();
      expect(themeButton.getAttribute("title")).toBeNull();
      expect(container.querySelector(".app-titlebar__theme-badge")).toBeNull();

      const expectedSequence = [...CYCLE_THEMES.slice(1), CYCLE_THEMES[0]];
      for (const expectedTheme of expectedSequence) {
        await act(async () => {
          themeButton.click();
        });
        expect(document.documentElement.dataset.theme).toBe(expectedTheme);
        expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", { theme: expectedTheme });
        expect(container.querySelector(".app-titlebar__theme-badge")?.textContent?.length).toBeGreaterThan(0);
      }

      for (const expectedTheme of [...CYCLE_THEMES].reverse()) {
        await act(async () => {
          themeButton.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
        });
        expect(document.documentElement.dataset.theme).toBe(expectedTheme);
        expect(invokeMock).toHaveBeenLastCalledWith("settings.saveSettings", { theme: expectedTheme });
      }

      // Badge clears after timeout.
      await act(async () => {
        vi.advanceTimersByTime(1700);
      });
      expect(container.querySelector(".app-titlebar__theme-badge")).toBeNull();

      // Live hide/show event from settings removes and restores the button.
      await act(async () => {
        for (const cb of listeners.get("settings.showTitlebarThemeButtonChanged") ?? []) cb({}, false);
      });
      expect(container.querySelector(".app-titlebar__theme-btn")).toBeNull();

      await act(async () => {
        for (const cb of listeners.get("settings.showTitlebarThemeButtonChanged") ?? []) cb({}, true);
      });
      expect(container.querySelector(".app-titlebar__theme-btn")).toBeInstanceOf(HTMLButtonElement);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens all themes on right-click and saves only the selected theme", async () => {
    await act(async () => {
      root.render(<I18nProvider><TitleBar /></I18nProvider>);
    });
    const trigger = container.querySelector<HTMLButtonElement>(".app-titlebar__theme-btn")!;
    const rightClick = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
    await act(async () => {
      trigger.dispatchEvent(rightClick);
    });
    expect(rightClick.defaultPrevented).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_THEME);
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSettings", expect.anything());

    const menu = document.querySelector("#app-titlebar-themes")!;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
    expect(items).toHaveLength(THEMES.length);
    expect(items.map((item) => item.querySelector<HTMLElement>("[data-theme]")?.dataset.theme).sort())
      .toEqual(THEMES.map(({ id }) => id).sort());
    expect(document.activeElement).toBe(menu.querySelector('[aria-checked="true"]'));
    expect(document.activeElement?.textContent).toBe("GSM Dark (Default)");

    await act(async () => {
      items.find((item) => item.textContent === "Nord")!.click();
    });
    expect(document.documentElement.dataset.theme).toBe("nord");
    expect(invokeMock).toHaveBeenLastCalledWith("settings.saveSettings", { theme: "nord" });
    expect(container.querySelector(".app-titlebar__theme-badge")?.textContent).toBe("Nord");
    expect(document.querySelector("#app-titlebar-themes")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("navigates the theme menu without applying a theme and dismisses it on Escape or outside clicks", async () => {
    await act(async () => {
      root.render(<I18nProvider><TitleBar /></I18nProvider>);
    });
    const trigger = container.querySelector<HTMLButtonElement>(".app-titlebar__theme-btn")!;
    const press = (key: string) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await act(async () => {
      applyTheme("dracula");
      trigger.focus();
    });
    await press("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Dracula");
    await press("Home");
    expect(document.activeElement?.textContent).toBe("GSM Dark (Default)");
    await press("ArrowUp");
    expect(document.activeElement?.textContent).toBe("High Contrast");
    await press("Escape");
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector("#app-titlebar-themes")).toBeNull();
    await press("ArrowDown");
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector("#app-titlebar-themes")).toBeNull();
    expect(document.documentElement.dataset.theme).toBe("dracula");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSettings", expect.anything());
  });
});
