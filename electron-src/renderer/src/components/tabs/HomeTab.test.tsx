// @vitest-environment jsdom
import { choose, openMenu } from "../../../test/contextMenu";

import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../../i18n";
import { HomeTab } from "./HomeTab";
import { DictionarySettings } from "./DictionarySettings";
import type { GsmStatus, ObsWindow } from "../../types/models";

const chooseRequest = { kind: "choose" } as const;
const invokeMock = vi.fn();
const sendMock = vi.fn();
const STATUS_POLL_MS = 1000;

const okStatus: GsmStatus = {
  ready: true,
  status: "Running",
  websockets_connected: {},
  obs_connected: true,
  anki_connected: true,
  anki_beacon_connected: true,
  clipboard_enabled: true,
};

function setElementValue(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
  eventName: "input" | "change",
) {
  const prototype = element instanceof HTMLInputElement
    ? HTMLInputElement.prototype
    : HTMLSelectElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event(eventName, { bubbles: true }));
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function advanceTimers(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await flushAsyncWork();
  });
}

function useExistingGame() {
  const fallback = invokeMock.getMockImplementation()!;
  const game = { id: "saved", name: "Saved game" };
  invokeMock.mockImplementation(async (channel: string, ...args) => {
    if (channel === "obs.getScenes") return [game];
    if (channel === "obs.getActiveScene") return game;
    return fallback(channel, ...args);
  });
}

async function openOptions(container: HTMLElement) {
  await act(async () => container.querySelector<HTMLButtonElement>(".reader-options-button")!.click());
}

async function openOverlayOptions(container: HTMLElement) {
  await act(async () => container.querySelector<HTMLButtonElement>(".reader-overlay > button")!.click());
}

async function openAddGameDialog(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(".home-add-game")!;
  await act(async () => { trigger.focus(); trigger.click(); await flushAsyncWork(); });
  return container.querySelector<HTMLElement>("#home-new-capture")!;
}

async function openLibrary(container: HTMLElement) {
  const toggle = container.querySelector<HTMLButtonElement>(".home-library-toggle")!;
  if (toggle.getAttribute("aria-expanded") === "false") await act(async () => toggle.click());
}

async function openGameMenu(container: HTMLElement, sceneId: string) {
  await openLibrary(container);
  const trigger = container.querySelector<HTMLButtonElement>(`[data-game-menu-id="${sceneId}"]`)!;
  await act(async () => { trigger.focus(); trigger.click(); await flushAsyncWork(); });
  return document.querySelector<HTMLElement>("#home-game-menu")!;
}

function selectCaptureTarget(container: HTMLElement, value: string) {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-window-value]'))
    .find(button => button.dataset.windowValue === value);
  expect(button).toBeInstanceOf(HTMLButtonElement);
  button!.click();
}

describe("HomeTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let windowFetchCount: number;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    invokeMock.mockReset();
    sendMock.mockReset();
    windowFetchCount = 0;

    const firstWindowList: ObsWindow[] = [
      {
        title: "Original Window Title",
        value: "window-1",
        targetKind: "window",
      },
    ];
    const refreshedWindowList: ObsWindow[] = [
      {
        title: "Refreshed Window Title",
        value: "window-1",
        targetKind: "window",
      },
    ];

    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "get_gsm_status") {
        return okStatus;
      }
      if (channel === "settings.getSettings") {
        return { runOverlayOnStartup: false };
      }
      if (channel === "settings.saveSettings") {
        return { success: true, settings: { runOverlayOnStartup: true } };
      }
      if (channel === "obs.getScenes") {
        return [];
      }
      if (channel === "obs.getActiveScene") {
        return null;
      }
      if (channel === "obs.getCaptureCardProbeEnabled") {
        return false;
      }
      if (channel === "obs.getWindows") {
        windowFetchCount += 1;
        return windowFetchCount === 1 ? firstWindowList : refreshedWindowList;
      }
      return null;
    });

    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: sendMock,
        on: () => () => {},
        once: () => {},
        removeListener: () => {},
        removeAllListeners: () => {},
      },
    });

    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: {
        platform: "win32",
      },
    });

    Object.defineProperty(window, "clipboard", {
      configurable: true,
      value: {
        readText: vi.fn(() => ""),
        writeText: vi.fn(),
      },
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("does not overwrite a manually edited override scene name during window refresh polling", async () => {
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    await openAddGameDialog(container);
    await act(async () => {
      selectCaptureTarget(container, "window-1");
      await flushAsyncWork();
    });

    const overrideInput = container.querySelector("#home-scene-name-override");
    expect(overrideInput).toBeInstanceOf(HTMLInputElement);
    expect((overrideInput as HTMLInputElement).value).toBe("Original Window Title");

    await act(async () => {
      setElementValue(overrideInput as HTMLInputElement, "My Custom Scene", "input");
      await flushAsyncWork();
    });

    expect((overrideInput as HTMLInputElement).value).toBe("My Custom Scene");

    await act(async () => {
      vi.advanceTimersByTime(3000);
      await flushAsyncWork();
    });

    const overrideInputAfterRefresh = container.querySelector("#home-scene-name-override");
    expect(overrideInputAfterRefresh).toBeInstanceOf(HTMLInputElement);
    expect((overrideInputAfterRefresh as HTMLInputElement).value).toBe("My Custom Scene");
  });

  it("does not enumerate capture windows while a saved game is selected and the picker is closed", async () => {
    useExistingGame();
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    await advanceTimers(10000);
    expect(windowFetchCount).toBe(0);
    await openAddGameDialog(container);
    expect(windowFetchCount).toBe(1);
    await advanceTimers(3000);
    expect(windowFetchCount).toBe(2);
  });

  it.each([false, true])("uses the shared Games list and Add a game dialog with native capture %s", async (active) => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") return { textCaptureWizardEnabled: false };
      if (channel === "obs.native.preference") return { active, enabled: active };
      if (channel === "obs.native.state") return { running: false };
      if (channel === "obs.getScenes") return [{id: "existing", name: "Saved game"}];
      if (channel === "obs.getActiveScene") return {id: "existing", name: "Saved game"};
      if (channel === "obs.getWindows") return [{title: "Game window", value: "window-1", targetKind: "window",
        captureValues: {window_capture: "Game window:Class:game.exe"}}];
      return fallback(channel);
    });
    await act(async () => {root.render(<I18nProvider><HomeTab active /></I18nProvider>); await flushAsyncWork();});
    expect(!!container.querySelector(".home-status-card .home-replay-status")).toBe(active);
    await openLibrary(container);
    expect(container.querySelector("[data-scene-id='existing']")?.textContent).toContain("Saved game");
    const dialog = await openAddGameDialog(container);
    await act(async () => selectCaptureTarget(dialog, "window-1"));
    await act(async () => { dialog.querySelector<HTMLButtonElement>("button[type=submit]")!.click(); await flushAsyncWork(); });
    expect(invokeMock).toHaveBeenCalledWith("obs.createScene", expect.objectContaining({value: "window-1", sceneName: "Game window"}));
  });

  it.each(["selected", "other game", "unavailable", "disabled"])(
    "only opens capture for the game just added when the active game is %s", async state => {
      const fallback = invokeMock.getMockImplementation()!;
      const previous = { id: "old", name: "Previous game" };
      const added = { id: "new", name: "New game" };
      let created = false;
      invokeMock.mockImplementation(async (channel, ...args) => {
        if (channel === "settings.getSettings") return { textCaptureWizardEnabled: state !== "disabled" };
        if (channel === "obs.getWindows") return [{
          title: "Window", value: "window-1", targetKind: "window",
          captureValues: { window_capture: "Window:Class:game.exe" },
        }];
        if (channel === "obs.createScene") { created = true; return null; }
        if (channel === "obs.getScenes") return created ? [previous, added] : [previous];
        if (channel === "obs.getActiveScene") {
          if (created && state === "unavailable") throw Error("Disconnected");
          return created && state !== "other game" ? added : previous;
        }
        return fallback(channel, ...args);
      });
      await act(async () => root.render(<HomeTab active />));
      const dialog = await openAddGameDialog(container);
      await act(async () => selectCaptureTarget(dialog, "window-1"));
      await act(async () => setElementValue(dialog.querySelector<HTMLInputElement>("#home-scene-name-override")!, added.name, "input"));
      await act(async () => dialog.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
      expect(invokeMock).toHaveBeenCalledWith("obs.createScene", expect.objectContaining({ sceneName: added.name }));
      expect(!!container.querySelector("#reader-capture")).toBe(state === "selected");
      if (state === "selected") {
        expect(invokeMock).toHaveBeenCalledWith("settings.getSceneLaunchProfile", added);
      } else if (state === "other game" || state === "unavailable") {
        expect(container.querySelector('[data-scene-id="new"]')?.textContent).toContain(added.name);
        expect(container.querySelector(".saved-game-list [role=alert]")?.textContent).toContain(added.name);
        expect(invokeMock).not.toHaveBeenCalledWith("settings.getSceneLaunchProfile", previous);
      }
    },
  );

  it("requests the portal once on open, selects a single window and preserves the edited scene name", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "linux" } });
    const fallback = invokeMock.getMockImplementation()!;
    const game = { title: "Game", value: "portal:window:17:41", targetKind: "window" };
    let shared = [game];
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.native.preference") return { active: true };
      if (channel === "obs.native.permission") return { granted: true, systemPickerRequired: true };
      if (channel === "obs.native.preview") return { image: "data:image/png;base64,AAAA" };
      if (channel === "obs.getWindows") return shared;
      return fallback(channel);
    });
    await act(async () => root.render(<HomeTab active />));
    const prompts = () => invokeMock.mock.calls.filter(([channel]) => channel === "obs.native.permission");
    expect(prompts()).toHaveLength(0);
    const dialog = await openAddGameDialog(container);
    expect(prompts()).toEqual([["obs.native.permission", { replace: false }]]);
    expect(dialog.textContent).not.toContain("Allow screen capture");
    expect(dialog.querySelector('[aria-pressed="true"]')?.textContent).toContain("Game");
    expect(invokeMock).toHaveBeenCalledWith("obs.native.preview", game.value);
    const input = dialog.querySelector<HTMLInputElement>("#home-scene-name-override")!;
    expect(input.value).toBe("Game");
    await act(async () => setElementValue(input, "Custom", "input"));
    await advanceTimers(6000);
    expect(input.value).toBe("Custom");
    expect(prompts()).toHaveLength(1);
    shared = [{ ...game, value: "portal:window:18" }, { ...game, value: "portal:window:19" }];
    await act(async () => Array.from(dialog.querySelectorAll("button"))
      .find(button => button.textContent === "Change shared windows")!.click());
    expect(prompts()[1]).toEqual(["obs.native.permission", { replace: true }]);
    expect(dialog.querySelector('[aria-pressed="true"]')).toBeNull();
    expect(dialog.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    await act(async () => dialog.querySelector<HTMLButtonElement>(".home-add-game-close")!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.native.closePicker");
  });

  it("can replace a shared window on an existing native Linux game after a cancelled prompt", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "linux" } });
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "game", name: "My game" };
    let requests = 0;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.native.preference") return { active: true };
      if (channel === "obs.native.permission") return { granted: ++requests > 1, systemPickerRequired: true };
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "obs.getSceneWindowKind") return "window";
      if (channel === "obs.getWindows") return requests < 2 ? [] : [{ title: "New", value: "portal:window:23", targetKind: "window" }];
      return fallback(channel);
    });
    await act(async () => root.render(<HomeTab active />));
    const menu = await openGameMenu(container, scene.id);
    await act(async () => Array.from(menu.querySelectorAll("button")).find(b => b.textContent === "Change window")!.click());
    const dialog = container.querySelector<HTMLElement>("#home-new-capture")!;
    await advanceTimers(6000);
    expect(requests).toBe(1);
    await act(async () => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Change shared windows")!.click());
    await act(async () => dialog.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.changeSceneWindow", expect.objectContaining({
      sceneUuid: "game", value: "portal:window:23",
    }));
  });

  it("starts, saves and stops native capture from the Home status icons", async () => {
    const game = { id: "trails", name: "Trails" };
    const fallback = invokeMock.getMockImplementation()!;
    let running = false;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return [game];
      if (channel === "obs.getActiveScene") return game;
      if (channel === "obs.native.preference") return { active: true };
      if (channel === "obs.native.save") return { savedReplayPath: "Replay.mp4" };
      if (channel === "obs.native.start") running = true;
      if (channel === "obs.native.stop") running = false;
      if (channel.startsWith("obs.native.")) return { running, seconds: 12 };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><HomeTab active /></I18nProvider>));
    const status = container.querySelector(".home-status-card .home-replay-status")!;
    const icon = (label: string) => status.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    expect(icon("Capture preview").getAttribute("aria-haspopup")).toBe("dialog");
    expect(status.textContent).toContain("Replay buffer stopped");
    expect(icon("Save replay").disabled).toBe(true);
    await act(async () => icon("Start capture").click());
    expect(invokeMock).toHaveBeenCalledWith("obs.native.start", { game: game.id });
    expect(status.textContent).toContain("12 seconds buffered");
    await act(async () => icon("Save replay").click());
    expect(status.querySelector('[role="status"]')?.textContent).toContain("Replay.mp4");
    await act(async () => icon("Stop capture").click());
    expect(invokeMock).toHaveBeenCalledWith("obs.native.stop", { game: game.id });
    expect(icon("Start capture").disabled).toBe(false);
    expect(icon("Save replay").disabled).toBe(true);
    expect(container.querySelector("#native-window-match")).toBeNull();
  });

  it("probes game background controls only while their disclosure is open", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'obs.getScenes') return [{ id: 'game', name: 'Saved game' }];
      if (channel === 'obs.getActiveScene') return { id: 'game', name: 'Saved game' };
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    await advanceTimers(10000);
    expect(invokeMock).not.toHaveBeenCalledWith('game-background.getState');
    await openOptions(container);
    expect(invokeMock).toHaveBeenCalledWith('game-background.getState');
    expect(container.querySelector(".reading-pane")).not.toBeNull();
    await openOptions(container);
    invokeMock.mockClear();
    await advanceTimers(10000);
    expect(invokeMock).not.toHaveBeenCalledWith('game-background.getState');
  });

  it("refreshes immediately on opening and does not let background polling replace the pending list", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let resolveWindows!: (value: ObsWindow[]) => void;
    invokeMock.mockImplementation(async (channel: string, payload?: { refresh?: boolean }) => {
      if (channel === "obs.getWindows" && payload?.refresh) {
        return new Promise<ObsWindow[]>(resolve => { resolveWindows = resolve; });
      }
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    expect(invokeMock).not.toHaveBeenCalledWith("obs.getWindowPreviews");
    await act(async () => container.querySelector<HTMLInputElement>(".reader-preview-switch input")!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.getWindows", { quick: true, refresh: true });
    const requests = invokeMock.mock.calls.filter(([channel]) => channel === "obs.getWindows").length;
    await advanceTimers(3000);
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "obs.getWindows")).toHaveLength(requests);
    await act(async () => resolveWindows([{ title: "Just opened game", value: "new", targetKind: "window" }]));
    expect(container.querySelector('[data-window-value="new"]')?.textContent).toContain("Just opened game");
    expect(invokeMock).toHaveBeenCalledWith("obs.getWindowPreviews");
  });

  it("clears the selected capture when its window disappears from an empty refresh", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let list: ObsWindow[] = [{ title: "Game", value: "game", targetKind: "window", captureValues: { window_capture: "Game:Class:game.exe" } }];
    invokeMock.mockImplementation(async (channel: string) => channel === "obs.getWindows" ? list : fallback(channel));
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    await openAddGameDialog(container);
    await act(async () => selectCaptureTarget(container, "game"));
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
    list = [];
    await advanceTimers(3000);
    expect(container.querySelector("#home-scene-name-override")).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  });

  it("offers running windows directly on first use without taking snapshots until requested", async () => {
    const setup = vi.fn();
    await act(async () => root.render(<HomeTab active onOpenSetup={setup} />));
    const first = container.querySelector(".reader-first-game")!;
    expect(first.textContent).toContain("Original Window Title");
    expect(container.querySelector(".reading-empty")).toBeNull();
    expect(container.querySelector("#home-new-capture")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("obs.getWindowPreviews");
    await act(async () => first.querySelector<HTMLButtonElement>(".reader-first-links button")!.click());
    expect(setup).toHaveBeenCalledOnce();
    await act(async () => first.querySelector<HTMLButtonElement>(".reader-first-links button:nth-child(2)")!.click());
    expect(invokeMock).toHaveBeenCalledWith("openTexthooker");
    await act(async () => first.querySelector<HTMLInputElement>(".reader-preview-switch input")!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.getWindowPreviews");
    expect(invokeMock).not.toHaveBeenCalledWith("obs.createScene", expect.anything());
  });

  it("focuses the first window picker once for a game request and stops polling while hidden", async () => {
    await act(async () => root.render(<HomeTab active readerRequest={chooseRequest} />));
    expect(document.activeElement).toBe(container.querySelector("#home-window-search"));
    const preview = container.querySelector<HTMLInputElement>(".reader-preview-switch input")!;
    await act(async () => { preview.focus(); preview.click(); });
    await act(async () => root.render(<HomeTab active={false} readerRequest={chooseRequest} />));
    const count = windowFetchCount;
    await advanceTimers(10000);
    expect(windowFetchCount).toBe(count);
    await act(async () => root.render(<HomeTab active readerRequest={chooseRequest} />));
    expect(document.activeElement).toBe(preview);
    expect(preview.checked).toBe(false);
  });

  it("distinguishes an enumeration error from an empty list and retries in place", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let offline = true;
    invokeMock.mockImplementation(async (channel: string, ...args) => {
      if (offline && channel === "obs.getWindows") throw new Error("No connection");
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    expect(container.querySelector(".reader-first-game [role=alert]")?.textContent).toContain("Couldn’t list windows");
    offline = false;
    await act(async () => container.querySelector<HTMLButtonElement>(".home-picker-empty button")!.click());
    expect(container.querySelector(".reader-first-game [role=alert]")).toBeNull();
    expect(container.querySelector("[data-window-value]")).toBeTruthy();
  });

  it("handles a unique saved game search by keyboard without switching on partial matches", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const games = Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: "Example " + i }));
    invokeMock.mockImplementation(async (channel: string, ...args) => {
      if (channel === "obs.getScenes") return games;
      if (channel === "obs.getActiveScene") return games[0];
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    await openLibrary(container);
    const input = container.querySelector<HTMLInputElement>(".home-library-search input")!;
    const press = async (key: string) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
    await press("ArrowDown");
    await press("End");
    expect(document.activeElement?.getAttribute("data-scene-id")).toBe("8");
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
    await act(async () => { input.focus(); setElementValue(input, "example 2", "input"); });
    await press("Enter");
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", "2");
    expect(document.activeElement).toBe(container.querySelector(".home-library-toggle"));
  });

  it("focuses the saved games list when another tool asks for a game", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => channel === "obs.getScenes"
      ? [{ id: "game-a", name: "Saved game" }] : fallback(channel, ...args));
    await act(async () => root.render(<HomeTab active readerRequest={chooseRequest} />));
    expect(container.querySelector("#home-new-capture")).toBeNull();
    const game = container.querySelector('[data-scene-id="game-a"]');
    expect(game).toBeTruthy();
    expect(document.activeElement).toBe(game);
  });

  it("distinguishes an unreachable library from a new one and recovers on refresh", async () => {
    let unavailable = true;
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (unavailable && channel === "obs.getScenes") throw new Error("offline");
      return fallback(channel, ...args);
    });
    const settings = vi.fn();
    await act(async () => root.render(<HomeTab active readerRequest={chooseRequest} onOpenCaptureSettings={settings} />));
    expect(container.querySelector(".home-start h1")?.textContent).toBe("Couldn’t load your games");
    expect(container.querySelector("#home-new-capture")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".home-start-actions .reader-capture-settings")!.click());
    expect(settings).toHaveBeenCalledOnce();
    unavailable = false;
    await act(async () => container.querySelector<HTMLButtonElement>(".home-start-actions .ws-primary")!.click());
    expect(container.querySelector("#home-new-game-heading")?.textContent).toBe("Choose a game");
  });

  it("makes capture available after a game is chosen from the library", async () => {
    const game = { id: "a", name: "First" };
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return [game];
      if (channel === "obs.getActiveScene") return null;
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    expect(container.querySelector(".home-library-toggle")).toBeNull();
    expect(container.querySelector(".reader-saved-library .home-game-button")?.textContent).toBe("First");
    expect(container.querySelector(".home-session-action-btn")).toBeNull();
    expect(container.querySelector(".reading-pane")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-scene-id="a"]')!.click());
    expect(container.querySelector(".home-session-action-btn")).not.toBeNull();
    expect(container.querySelector(".reading-pane")).not.toBeNull();
    expect(document.activeElement).toBe(container.querySelector(".home-library-toggle"));
  });

  it("searches saved games in place and opens a unique result without a pointer", async () => {
    const games = Array.from({ length: 8 }, (_, i) => ({ id: String(i), name: `Play ${i}` }));
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return [...games, { id: "hidden", name: "GSM Helper" }];
      if (channel === "obs.getActiveScene") return { id: "hidden", name: "GSM Helper" };
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    const search = container.querySelector<HTMLInputElement>(".home-library-search input")!;
    const trigger = (el: EventTarget, key: string, ctrlKey = false) =>
      el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ctrlKey }));
    await act(async () => { trigger(document, "f", true); });
    expect(document.activeElement).toBe(search);
    expect(container.querySelectorAll(".home-game-button")).toHaveLength(8);
    await act(async () => setElementValue(search, "missing", "input"));
    await act(async () => container.querySelector<HTMLButtonElement>(".home-library-no-results button")!.click());
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("");
    await act(async () => { trigger(search, "ArrowDown"); trigger(document.activeElement!, "ArrowRight"); });
    expect(document.activeElement?.textContent).toBe("Play 1");
    await act(async () => setElementValue(search, "plAy 3", "input"));
    await act(async () => { trigger(search, "Enter"); });
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", "3");
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Play 3");
  });

  it("can still select a saved game if the current game is unknown", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return [{ id: "a", name: "First" }];
      if (channel === "obs.getActiveScene") throw new Error("unavailable");
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-scene-id="a"]')!.click());
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("First");
  });

  it("opens capture from the empty reader without replacing the transcript", async () => {
    useExistingGame();
    await act(async () => root.render(<HomeTab active />));
    const reading = container.querySelector('.reading-pane');
    expect(reading).toBeTruthy();
    await act(async () => container.querySelector<HTMLButtonElement>('.reading-empty-action')!.click());
    expect(container.querySelector('#reader-capture')).toBeTruthy();
    expect(container.querySelector('.reading-empty-action')).toBeNull();
    expect(container.querySelector('.reading-pane')).toBe(reading);
  });

  it.each(["win32", "linux", "darwin"])("points an empty reader to available text sources while the overlay runs on %s", async platform => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform } });
    useExistingGame();
    const fallback = invokeMock.getMockImplementation()!;
    let isRunning = true;
    invokeMock.mockImplementation(async (channel, ...args) =>
      channel === "getOverlayStatus" ? { isRunning } : fallback(channel, ...args)
    );
    await act(async () => root.render(<HomeTab active />));
    const hint = () => container.querySelector(".reading-empty p")?.textContent;
    expect(hint()).toContain("automatic OCR");
    expect(hint()?.includes("text hook")).toBe(platform !== "darwin");
    expect(container.querySelector(".reading-empty-action")?.textContent).toBe("Check text capture");

    isRunning = false;
    await advanceTimers(STATUS_POLL_MS);
    expect(hint()).toContain("New lines will appear here");
  });

  it("opens capture from Find and switches by ID only once after refreshing the library", async () => {
    const games = [{ id: "a", name: "First" }, { id: "b", name: "Second" }];
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return games;
      if (channel === "obs.getActiveScene") return games[0];
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active readerRequest={{ kind: "capture" }} />));
    expect(container.querySelector("#reader-capture")).toBeTruthy();
    await act(async () => root.render(<HomeTab active={false} />));
    const request = { kind: "game", scene: games[1] } as const;
    await act(async () => root.render(<HomeTab active readerRequest={request} />));
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", "b");
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Second");
    await act(async () => root.render(<HomeTab active={false} readerRequest={request} />));
    await act(async () => root.render(<HomeTab active readerRequest={request} />));
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "obs.switchScene.id")).toHaveLength(1);

    await act(async () => root.render(<HomeTab active={false} />));
    games.pop();
    await act(async () => root.render(<HomeTab active readerRequest={{ ...request }} />));
    expect(container.querySelector("#home-saved-games [role=alert]")?.textContent).toContain("Second");
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "obs.switchScene.id")).toHaveLength(1);
  });

  it("keeps the last active game and the picker on a failed switch, then retries", async () => {
    const games = [{ id: "a", name: "First" }, { id: "b", name: "Second" }];
    let fail = true;
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return games;
      if (channel === "obs.getActiveScene") return games[0];
      if (channel === "obs.switchScene.id" && fail) throw new Error("offline");
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    await openLibrary(container);
    const second = container.querySelector<HTMLButtonElement>('[data-scene-id="b"]')!;
    await act(async () => second.click());
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("First");
    expect(container.querySelector("#home-saved-games [role=alert]")?.textContent).toContain("Second");
    fail = false;
    await act(async () => second.click());
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Second");
    expect(container.querySelector("#home-saved-games")?.hasAttribute("hidden")).toBe(true);
  });

  it("keeps the overlay, utilities, and connection controls available on Home", async () => {
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    await openOverlayOptions(container);
    const overlayCard = container.querySelector(".reader-overlay");
    const settingsLink = container.querySelector(".home-settings-link");
    const statusCard = container.querySelector(".home-status-card");
    const library = container.querySelector(".reader-first-game");

    expect(container.querySelector("#home-new-capture")).toBeNull();
    expect(container.querySelector(".home-library-toggle")).toBeNull();
    expect(library).not.toBeNull();
    expect(library?.hasAttribute("hidden")).toBe(false);
    expect(container.querySelector("#home-new-game-heading")?.textContent).toBe("Choose a game");
    expect(overlayCard).not.toBeNull();
    expect(settingsLink).not.toBeNull();
    expect(statusCard).not.toBeNull();

    expect(overlayCard?.textContent).toContain("Overlay");
    expect(overlayCard?.querySelector('[role="switch"]')).not.toBeNull();
    expect(overlayCard?.textContent).toContain("When GSM starts");
    expect(overlayCard?.textContent).toContain("With each game");
    expect(overlayCard?.textContent).not.toContain("Look up words and mine sentences");
    expect(settingsLink?.textContent).toContain("GSM Settings");

    const guideButton = container.querySelector(".home-overlay-guide-btn");
    expect(guideButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (guideButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(invokeMock).toHaveBeenCalledWith(
      "open-external-link",
      "https://docs.gamesentenceminer.com/docs/features/overlay",
    );
  });

  it("shows the selected game's profile and assigns a new one from Home", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = [
      { id: "g1", name: "Game 1" },
      { id: "g2", name: "Game 2" },
    ];
    let assigned = "Japanese";
    invokeMock.mockImplementation(async (channel: string, input) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      if (channel === "settings.listGSMProfiles") {
        return { profiles: ["Default", "Japanese"], profileScenes: { [assigned]: ["Game 1"] } };
      }
      if (channel === "settings.relateSceneToProfile") assigned = input.profileName;
      return fallback(channel);
    });
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });
    expect(container.querySelector("#home-scene-profile-select")).toBeNull();
    await openOptions(container);
    const picker = container.querySelector<HTMLSelectElement>("#home-scene-profile-select")!;
    expect(picker?.value).toBe("Japanese");
    await act(async () => setElementValue(picker, "Default", "change"));
    expect(invokeMock).toHaveBeenCalledWith("settings.relateSceneToProfile", {
      sceneName: "Game 1", profileName: "Default", createNew: false,
    });
    expect(picker.value).toBe("Default");
    expect(container.querySelector(".home-library-search")).toBeNull();
  });

  it("does not query for unrelated profile and dictionary preferences before choosing a game", async () => {
    await act(async () => root.render(<HomeTab active />));
    expect(container.querySelector("#home-scene-profile-select")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("settings.listGSMProfiles");
    expect(container.querySelector(".home-dictionary-card")).toBeNull();
  });

  it("keeps sidebar statuses visible and updates them without a disclosure", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let status = okStatus;
    invokeMock.mockImplementation(async (channel: string) => channel === "get_gsm_status" ? status : fallback(channel));
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });
    const statuses = container.querySelector<HTMLElement>(".home-session .home-status-card")!;
    expect(statuses.querySelector("[aria-expanded]")).toBeNull();
    expect(statuses.querySelector(".home-status-grid")?.closest("[hidden]")).toBeNull();
    expect(statuses.querySelector(".home-last-line")).toBeNull();
    const obs = Array.from(statuses.querySelectorAll("button")).find(button => button.textContent?.includes("OBS"))!;
    expect(obs.textContent).toContain("Connected");

    status = { ...okStatus, obs_connected: false };
    await advanceTimers(STATUS_POLL_MS);
    expect(obs.textContent).toContain("Disconnected");
    await act(async () => obs.click());
    expect(invokeMock).toHaveBeenCalledWith("openOBS");
  });

  it("opens game linking for the selected scene only when requested", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "new-game", name: "New game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      return fallback(channel);
    });
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });
    expect(invokeMock).not.toHaveBeenCalledWith("dictionary.linkGame", scene.name);
    await openOptions(container);
    const link = Array.from(container.querySelectorAll<HTMLButtonElement>(".reader-options-body button"))
      .find(button => button.textContent === "Link game metadata")!;
    expect(link.closest("[hidden]")).toBeNull();
    await act(async () => link.click());
    expect(invokeMock).toHaveBeenCalledWith("dictionary.linkGame", scene.name);
  });

  it("filters a library of 50 games without changing the capture and scrolls the selected game into view", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = Array.from({ length: 50 }, (_, index) => ({ id: `game-${index}`, name: `Game ${String(index + 1).padStart(2, "0")}` }));
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[49];
      return fallback(channel);
    });
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      await act(async () => {
        root.render(<HomeTab active />);
        await flushAsyncWork();
      });
      expect(container.querySelector(".home-game-button")).toBeNull();
      expect(container.querySelector(".home-library-search")).toBeNull();
      expect(container.querySelector(".home-add-game")?.closest("[hidden]")).toBeNull();
      await openLibrary(container);
      expect(container.querySelectorAll(".home-game-button")).toHaveLength(50);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      const search = container.querySelector<HTMLInputElement>(".home-library-search input")!;
      await act(async () => setElementValue(search, " gAmE 4 ", "input"));
      expect(container.querySelectorAll(".home-game-button")).toHaveLength(10);
      expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Game 50");
      expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
      await act(async () => setElementValue(search, "missing", "input"));
      expect(container.querySelector(".home-library-empty")?.textContent).toBe("No matching games.");
      await act(async () => setElementValue(search, "", "input"));
      expect(container.querySelectorAll(".home-game-button")).toHaveLength(50);
      expect(container.querySelector('[aria-current="true"]')?.textContent).toBe("Game 50");
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("opens a game dialog, contains keyboard focus, and retains edits across closing and polling", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "saved-game", name: "Saved Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      return fallback(channel);
    });
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    const toggle = container.querySelector<HTMLButtonElement>(".home-add-game")!;
    expect(toggle).toBeInstanceOf(HTMLButtonElement);
    expect(toggle.getAttribute("aria-haspopup")).toBe("dialog");
    expect(container.querySelector("#home-new-capture")).toBeNull();

    const setup = await openAddGameDialog(container);
    expect(setup.getAttribute("role")).toBe("dialog");
    expect(setup.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(container.querySelector("#home-window-search"));
    expect(container.querySelector<HTMLElement>(".home-topbar")?.hidden).toBe(false);
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Saved Game");
    await act(async () => {
      selectCaptureTarget(container, "window-1");
    });
    await act(async () => {
      setElementValue(container.querySelector<HTMLInputElement>("#home-scene-name-override")!, "My Capture", "input");
    });
    const controls = Array.from(setup.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not(:disabled)'));
    await act(async () => {
      controls[0].focus();
      controls[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(controls[controls.length - 1]);
    await act(async () => controls[controls.length - 1].dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
    expect(document.activeElement).toBe(controls[0]);
    await act(async () => setup.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(container.querySelector("#home-new-capture")).toBeNull();
    expect(document.activeElement).toBe(toggle);
    await advanceTimers(3000);
    const reopened = await openAddGameDialog(container);
    expect(container.querySelector<HTMLInputElement>("#home-scene-name-override")?.value).toBe("My Capture");
    await act(async () => {
      reopened.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      reopened.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      reopened.click();
    });
    expect(container.querySelector("#home-new-capture")).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it("keeps Add Game open when a drag crosses the backdrop boundary", async () => {
    useExistingGame();
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const dialog = await openAddGameDialog(container);
    const search = dialog.querySelector<HTMLInputElement>("#home-window-search")!;
    await act(async () => setElementValue(search, "Original", "input"));

    for (const [start, end] of [[search, dialog], [dialog, search]]) {
      await act(async () => {
        start.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        end.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        // The browser can dispatch the click to the press and release targets' common ancestor.
        dialog.click();
      });
      expect(container.querySelector("#home-new-capture")).toBe(dialog);
      expect(search.value).toBe("Original");
    }
  });

  it("switches games from the library and returns from add-game setup to that game's tools", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = [{ id: "first", name: "First Game" }, { id: "second", name: "Second Game" }];
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      return fallback(channel);
    });
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });
    const addGame = container.querySelector<HTMLButtonElement>(".home-topbar [aria-controls='home-new-capture']")!;
    expect(addGame?.textContent).toContain("Add a game");
    await act(async () => addGame.click());
    expect(container.querySelector("#home-new-capture")?.getAttribute("role")).toBe("dialog");
    await act(async () => container.querySelector<HTMLElement>("#home-new-capture")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await openLibrary(container);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-scene-id="second"]')!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", "second");
    expect(container.querySelector("#home-new-capture")).toBeNull();
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Second Game");
    expect(container.querySelector(".home-library-toggle")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps unsaved capture options when the player cancels game removal", async () => {
    useExistingGame();
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.removeScene") return { success: false, canceled: true };
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    const toggle = container.querySelector<HTMLButtonElement>(".home-session-action-btn")!;
    const mode = () => container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")!;
    await act(async () => toggle.click());
    await act(async () => setElementValue(mode(), "auto", "change"));
    await act(async () => toggle.click());
    expect(toggle.querySelector(".reader-capture-unsaved")).toBeTruthy();

    const menu = await openGameMenu(container, "saved");
    await act(async () => menu.querySelector<HTMLButtonElement>(".home-game-menu__remove")!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.removeScene", "saved");
    expect(toggle.querySelector(".reader-capture-unsaved")).toBeTruthy();
    await act(async () => toggle.click());
    expect(mode().value).toBe("auto");
    expect(container.querySelector(".capture-panel-footer")).toBeTruthy();
  });

  it("returns to the add-game prompt after the last saved game is removed", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let scenes = [{ id: "only-game", name: "Only Game" }];
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0] ?? null;
      if (channel === "obs.removeScene") { scenes = []; return null; }
      return fallback(channel);
    });
    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });
    const menu = await openGameMenu(container, "only-game");
    await act(async () => {
      menu.querySelector<HTMLButtonElement>(".home-game-menu__remove")!.click();
      await flushAsyncWork();
    });
    expect(invokeMock).toHaveBeenCalledWith("obs.removeScene", "only-game");
    expect(container.querySelector("#home-new-capture")).toBeNull();
    expect(container.querySelector(".home-topbar")).toBeNull();
    expect(container.querySelector("#home-new-game-heading")?.textContent).toBe("Choose a game");
    expect(container.querySelector("#home-window-search")).not.toBeNull();
  });

  it("opens a saved game from a duplicate name without asking OBS to replace its sources", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const games = [{ id: "active", name: "First game" }, { id: "second", name: "Saved game" }];
    invokeMock.mockImplementation(async (channel: string, ...args) => {
      if (channel === "obs.getScenes") return games;
      if (channel === "obs.getActiveScene") return games[0];
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    const dialog = await openAddGameDialog(container);
    await act(async () => selectCaptureTarget(dialog, "window-1"));
    const field = dialog.querySelector<HTMLInputElement>("#home-scene-name-override")!;
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => setElementValue(field, " Saved game ", "input"));
    expect(submit.disabled).toBe(true);
    expect(dialog.querySelector(".home-name-conflict")?.textContent).toContain("already saved");
    await act(async () => { submit.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await act(async () => dialog.querySelector<HTMLButtonElement>(".home-name-conflict button")!.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", "second");
    expect(invokeMock).not.toHaveBeenCalledWith("obs.createScene", expect.anything());
    expect(container.querySelector("#home-new-capture")).toBeNull();
  });

  it("keeps the window and name editable after a native name conflict and blocks internal names", async () => {
    useExistingGame();
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, ...args) => {
      if (channel === "obs.getWindows") return [{ value: "window-1", title: "Original Window Title",
        targetKind: "window", captureValues: { window_capture: "Original Window Title:Game:story.exe" } }];
      if (channel === "obs.createScene") throw Error("game_name_in_use");
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    const dialog = await openAddGameDialog(container);
    await act(async () => selectCaptureTarget(dialog, "window-1"));
    const field = dialog.querySelector<HTMLInputElement>("#home-scene-name-override")!;
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.createScene", expect.anything());
    expect(field.value).toBe("Original Window Title");
    expect(dialog.querySelector(".home-name-conflict")?.textContent).toContain("already in use");
    expect(submit.disabled).toBe(true);
    await act(async () => setElementValue(field, "GSM Helper - DONT TOUCH", "input"));
    expect(submit.disabled).toBe(true);
    await act(async () => setElementValue(field, "New name", "input"));
    expect(submit.disabled).toBe(false);
    expect(dialog.querySelector(".home-name-conflict")).toBeNull();
  });

  it("keeps the rename dialog open when a name is taken or the save fails", async () => {
    useExistingGame();
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, ...args) => {
      if (channel === "obs.renameScene") throw Error("Offline");
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    const menu = await openGameMenu(container, "saved");
    await act(async () => Array.from(menu.querySelectorAll("button")).find(button => button.textContent === "Rename")!.click());
    const field = container.querySelector<HTMLInputElement>(".home-rename-dialog input")!;
    expect(document.activeElement).toBe(field);
    const submit = container.querySelector<HTMLButtonElement>('.home-rename-dialog button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    await act(async () => setElementValue(field, "GSM HELPER", "input"));
    expect(submit.disabled).toBe(true);
    await act(async () => setElementValue(field, "Safer name", "input"));
    await act(async () => submit.click());
    expect(field.value).toBe("Safer name");
    expect(container.querySelector(".home-rename-dialog [role=alert]")?.textContent).toContain("rename");
    expect(submit.disabled).toBe(false);
  });

  it("keeps first-game errors beside the selection, blocks duplicate submissions, and closes after a successful retry", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let createdScene: { id: string; name: string } | null = null;
    let attempt = 0;
    let finishCreate: () => void = () => {};
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") return { textCaptureWizardEnabled: false };
      if (channel === "obs.getScenes") return createdScene ? [createdScene] : [];
      if (channel === "obs.getActiveScene") return createdScene;
      if (channel === "obs.getWindows") return [{
        title: "Example Game", value: "example-window", targetKind: "window",
        captureValues: { window_capture: "Example Game:Game:game.exe" },
      }];
      if (channel === "obs.createScene") {
        attempt += 1;
        return new Promise((resolve, reject) => {
          finishCreate = () => {
            if (attempt === 1) reject(new Error("OBS unavailable"));
            else { createdScene = { id: "created", name: "My Game" }; resolve(null); }
          };
        });
      }
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const dialog = container.querySelector<HTMLFormElement>(".reader-first-game")!;
    await act(async () => selectCaptureTarget(dialog, "example-window"));
    await act(async () => setElementValue(dialog.querySelector<HTMLInputElement>("#home-scene-name-override")!, "My Game", "input"));
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());
    expect(submit.disabled).toBe(true);
    await act(async () => {
      dialog.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(attempt).toBe(1);
    expect(container.contains(dialog)).toBe(true);
    await act(async () => { finishCreate(); await flushAsyncWork(); });
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Could not set up capture");
    expect(dialog.querySelector<HTMLInputElement>("#home-scene-name-override")?.value).toBe("My Game");
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    await act(async () => { finishCreate(); await flushAsyncWork(); });
    expect(attempt).toBe(2);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("My Game");
    await openLibrary(container);
    expect(container.querySelector('[aria-current="true"]')?.textContent).toBe("My Game");
  });

  it("opens the clicked game's actions from the name without switching until requested", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const games = [{ id: "current", name: "Current Game" }, { id: "other", name: "Other Game" }];
    invokeMock.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === "obs.getScenes") return games;
      if (channel === "obs.getActiveScene") return games[0];
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<HomeTab active />));
    const current = await openMenu(container.querySelector("#home-current-game-heading span")!);
    expect(current.textContent).not.toContain("Open in Reader");
    await choose("Copy game name");
    expect(window.clipboard.writeText).toHaveBeenCalledWith("Current Game");
    await openLibrary(container);
    const other = container.querySelector('[data-scene-id="other"] span')!;
    await openMenu(other);
    await choose("Copy game name");
    expect(window.clipboard.writeText).toHaveBeenLastCalledWith("Other Game");
    await openMenu(other);
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
    await choose("Open in Reader");
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", "other");
  });

  it("opens another game's menu without changing capture, supports keyboard navigation, and targets rename and capture type correctly", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = [{ id: "current", name: "Current Game" }, { id: "other", name: "Other Game" }];
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      if (channel === "obs.getSceneCaptureMode") return payload === "other" ? "game_capture" : "window_capture";
      if (channel === "obs.switchSceneCaptureMode") return "window_capture";
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    let menu = await openGameMenu(container, "other");
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Current Game");
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(document.activeElement).toBe(items[0]);
    await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(document.activeElement).toBe(items[items.length - 1]);
    await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement).toBe(items[0]);
    await act(async () => menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector("#home-game-menu")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-game-menu-id="other"]'));

    menu = await openGameMenu(container, "other");
    await act(async () => Array.from(menu.querySelectorAll("button")).find(button => button.textContent === "Rename")!.click());
    const rename = container.querySelector<HTMLInputElement>(".home-modal input")!;
    expect(rename.value).toBe("Other Game");
    await act(async () => setElementValue(rename, "Renamed Game", "input"));
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLButtonElement>(".home-modal button")).find(button => button.textContent === "Rename")!.click();
      await flushAsyncWork();
    });
    expect(invokeMock).toHaveBeenCalledWith("obs.renameScene", { sceneUuid: "other", newSceneName: "Renamed Game" });

    menu = await openGameMenu(container, "other");
    await act(async () => {
      Array.from(menu.querySelectorAll("button")).find(button => button.textContent === "Switch to Window Capture")!.click();
      await flushAsyncWork();
    });
    expect(invokeMock).toHaveBeenCalledWith("obs.switchSceneCaptureMode", { sceneUuid: "other", targetMode: "window_capture" });
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Current Game");
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
  });

  it.each([false, true])("changes an inactive game's window using native capture %s", async (native) => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = [{ id: "active", name: "Playing" }, { id: "edit", name: "Saved game" }];
    let fail = true;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.native.preference") return { active: native };
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      if (channel === "obs.getSceneCaptureMode") return "game_capture";
      if (channel === "obs.getSceneWindowKind") return "window";
      if (channel === "obs.getWindows") return [
        { title: "Replacement", value: "replacement", targetKind: "window" },
        { title: "Monitor", value: "display", targetKind: "monitor" },
      ];
      if (channel === "obs.changeSceneWindow" && fail) throw new Error("disconnected");
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const openPicker = async () => {
      const menu = await openGameMenu(container, "edit");
      await act(async () => Array.from(menu.querySelectorAll("button")).find(b => b.textContent === "Change window")!.click());
      return container.querySelector<HTMLElement>("#home-new-capture")!;
    };
    let dialog = await openPicker();
    expect(dialog.textContent).toContain("Choose the window to capture for Saved game.");
    expect(dialog.querySelector('[data-window-value="display"]')).toBeNull();
    expect(dialog.querySelector("#home-scene-name-override")).toBeNull();
    await act(async () => selectCaptureTarget(dialog, "replacement"));
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(invokeMock.mock.calls.some(([channel]) => channel === "obs.changeSceneWindow")).toBe(false);
    expect(document.activeElement).toBe(container.querySelector('[data-game-menu-id="edit"]'));
    dialog = await openPicker();
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    await act(async () => selectCaptureTarget(dialog, "replacement"));
    await act(async () => submit.click());
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("change the capture window");
    fail = false;
    await act(async () => submit.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.changeSceneWindow", expect.objectContaining({ sceneUuid: "edit", value: "replacement" }));
    expect(invokeMock.mock.calls.some(([channel]) => ["obs.createScene", "obs.switchScene.id"].includes(channel))).toBe(false);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector("#home-current-game-heading")?.textContent).toBe("Playing");
  });

  it("removes an unselected game from its own menu and preserves the current game", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let scenes = [{ id: "current", name: "Current Game" }, { id: "other", name: "Other Game" }];
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      if (channel === "obs.removeScene") { scenes = scenes.filter(scene => scene.id !== payload); return null; }
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const menu = await openGameMenu(container, "other");
    await act(async () => { menu.querySelector<HTMLButtonElement>(".home-game-menu__remove")!.click(); await flushAsyncWork(); });
    expect(invokeMock).toHaveBeenCalledWith("obs.removeScene", "other");
    expect(container.querySelectorAll(".home-game-button")).toHaveLength(1);
    expect(container.querySelector('[aria-current="true"]')?.textContent).toBe("Current Game");
    expect(document.querySelector("#home-game-menu")).toBeNull();
  });

  it("allows retrying a failed menu action and dismisses the menu when the library scrolls", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "game", name: "Game" };
    let fail = true;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "obs.switchSceneCaptureMode") { if (fail) throw new Error("OBS unavailable"); return "game_capture"; }
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    let menu = await openGameMenu(container, "game");
    const switchButton = Array.from(menu.querySelectorAll("button")).find(button => button.textContent === "Switch to Game Capture")!;
    await act(async () => { switchButton.click(); await flushAsyncWork(); });
    expect(menu.querySelector('[role="alert"]')?.textContent).toContain("Could not update this game");
    expect(switchButton.disabled).toBe(false);
    fail = false;
    await act(async () => { switchButton.click(); await flushAsyncWork(); });
    expect(document.querySelector("#home-game-menu")).toBeNull();
    menu = await openGameMenu(container, "game");
    expect(menu).not.toBeNull();
    await act(async () => container.querySelector(".home-game-list")!.dispatchEvent(new Event("scroll")));
    expect(document.querySelector("#home-game-menu")).toBeNull();
  });

  it("does not close a newly opened menu when an earlier game's action finishes", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = [{ id: "first", name: "First Game" }, { id: "second", name: "Second Game" }];
    let finishSwitch: (mode: string) => void = () => {};
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "obs.switchSceneCaptureMode") return new Promise(resolve => { finishSwitch = resolve; });
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const firstMenu = await openGameMenu(container, "first");
    await act(async () => Array.from(firstMenu.querySelectorAll("button")).find(button => button.textContent === "Switch to Game Capture")!.click());
    await act(async () => firstMenu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    const nextMenu = await openGameMenu(container, "second");
    await act(async () => { finishSwitch("game_capture"); await flushAsyncWork(); });
    expect(document.querySelector("#home-game-menu")).toBe(nextMenu);
    expect(nextMenu.contains(document.activeElement)).toBe(true);
  });

  it("switches between mutually exclusive overlay modes and restores both after a failed save", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let saved = { runOverlayOnStartup: true, runOverlayWithActiveGame: false };
    let failSave = false;
    invokeMock.mockImplementation(async (channel: string, patch: Partial<typeof saved>) => {
      if (channel === "settings.getSettings") return saved;
      if (channel === "settings.saveSettings") {
        if (failSave) return { success: false };
        saved = { ...saved, ...patch };
        return { success: true, settings: saved };
      }
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><HomeTab active /></I18nProvider>));
    await openOverlayOptions(container);
    const mode = container.querySelector<HTMLSelectElement>("#home-overlay-start-mode")!;
    const choose = async (value: string) => act(async () => setElementValue(mode, value, "change"));
    expect(mode.value).toBe("startup");
    await choose("game");
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", { runOverlayWithActiveGame: true, runOverlayOnStartup: false });
    expect(mode.value).toBe("game");
    failSave = true;
    await choose("startup");
    expect(mode.value).toBe("game");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load or save");
    failSave = false;
    await choose("manual");
    expect(mode.value).toBe("manual");
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", { runOverlayWithActiveGame: false, runOverlayOnStartup: false });
    await choose("startup");
    expect(mode.value).toBe("startup");
  });

  it("toggles the integrated overlay in both directions and keeps settings separate", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let running = false;
    invokeMock.mockImplementation(async (channel: string, enabled?: boolean) => {
      if (channel === "getOverlayStatus") return { isRunning: running };
      if (channel === "setOverlayEnabled") {
        running = enabled === true;
        return { success: true, isRunning: running };
      }
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const toggle = container.querySelector<HTMLInputElement>('#home-overlay-toggle')!;
    await openOverlayOptions(container);
    const settings = container.querySelector<HTMLButtonElement>('.home-overlay-primary-btn')!;
    expect(toggle).not.toBeNull();
    expect(toggle.checked).toBe(false);
    expect(settings.disabled).toBe(true);
    await act(async () => { toggle.click(); await flushAsyncWork(); });
    expect(invokeMock).toHaveBeenCalledWith("setOverlayEnabled", true);
    expect(toggle.checked).toBe(true);
    expect(settings.disabled).toBe(false);
    await act(async () => { settings.click(); await flushAsyncWork(); });
    expect(invokeMock).toHaveBeenCalledWith("settings.openOverlaySettings");
    await act(async () => { toggle.click(); await flushAsyncWork(); });
    expect(invokeMock).toHaveBeenCalledWith("setOverlayEnabled", false);
    expect(toggle.checked).toBe(false);
    expect(settings.disabled).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith("runOverlay");
  });

  it("disables the overlay switch while changing and shows failed enables without claiming it is on", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "getOverlayStatus") return { isRunning: false };
      if (channel === "setOverlayEnabled") return new Promise(resolve => { finish = resolve; });
      return fallback(channel);
    });
    await act(async () => { root.render(<HomeTab active />); await flushAsyncWork(); });
    const toggle = container.querySelector<HTMLInputElement>('#home-overlay-toggle')!;
    expect(toggle).not.toBeNull();
    await act(async () => { toggle.click(); await flushAsyncWork(); });
    expect(toggle.disabled).toBe(true);
    await advanceTimers(STATUS_POLL_MS);
    expect(toggle.disabled).toBe(true);
    await act(async () => { finish({ success: false, isRunning: false }); await flushAsyncWork(); });
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    expect(container.querySelector('.reader-overlay [role="alert"]')?.textContent).toContain("Could not");
  });

  it("links a disconnected Anki to settings and treats AnkiBeacon as optional once connected", async () => {
    let connected = false;
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) =>
      channel === "get_gsm_status" ? { ...okStatus, anki_connected: connected, anki_beacon_connected: false } : fallback(channel, ...args)
    );
    await act(async () => root.render(<HomeTab active />));
    const anki = () => Array.from(container.querySelectorAll<HTMLButtonElement>("button.home-status-pill"))
      .find(button => button.textContent?.includes("Anki"))!;
    expect(anki().textContent).toContain("Disconnected");
    await act(async () => anki().click());
    expect(invokeMock).toHaveBeenCalledWith("settings.openGSMSettings", { rootTabKey: "anki", subtabKey: "general" });
    connected = true;
    await advanceTimers(STATUS_POLL_MS);
    expect(anki().textContent).toContain("Connected");
    await advanceTimers(16_000);
    expect(anki().className).toContain("home-status-pill--ok");
    expect(anki().textContent).toContain("Connected");
    expect(anki().textContent).not.toContain("⚠");
  });

  it("opens AnkiBeacon install guidance from a working Anki connection", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "get_gsm_status") {
        return {
          ...okStatus,
          anki_connected: true,
          anki_beacon_connected: false,
        };
      }
      if (channel === "settings.getSettings") return { runOverlayOnStartup: false };
      if (channel === "obs.getScenes") return [];
      if (channel === "obs.getActiveScene") return null;
      if (channel === "obs.getCaptureCardProbeEnabled") return false;
      if (channel === "obs.getWindows") return [];
      if (channel === "ankiBeacon.install") {
        return { success: false, error: "No application is associated with the file." };
      }
      return null;
    });

    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    const ankiStatusButton = Array.from(container.querySelectorAll("button.home-status-pill")).find((button) =>
      button.textContent?.includes("Anki"),
    );
    expect(ankiStatusButton).toBeInstanceOf(HTMLButtonElement);
    expect(ankiStatusButton?.className).toContain("home-status-pill--ok");

    await act(async () => {
      (ankiStatusButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(container.textContent).toContain("Install AnkiBeacon");
    expect(container.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);

    const ankiWebLink = Array.from(container.querySelectorAll("a")).find(
      (link) => link.textContent === "AnkiWeb",
    );
    const githubLink = Array.from(container.querySelectorAll("a")).find(
      (link) => link.textContent === "GitHub",
    );
    expect(ankiWebLink).toBeInstanceOf(HTMLAnchorElement);
    expect(githubLink).toBeInstanceOf(HTMLAnchorElement);

    await act(async () => {
      (ankiWebLink as HTMLAnchorElement).click();
      (githubLink as HTMLAnchorElement).click();
      await flushAsyncWork();
    });

    expect(invokeMock).toHaveBeenCalledWith(
      "open-external-link",
      "https://ankiweb.net/shared/info/1577021707",
    );
    expect(invokeMock).toHaveBeenCalledWith(
      "open-external-link",
      "https://github.com/bpwhelan/AnkiBeacon",
    );

    const installButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Install Now",
    );
    expect(installButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (installButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(invokeMock).toHaveBeenCalledWith("ankiBeacon.install");
    expect(container.textContent).toContain("AnkiWeb code");
    expect(
      Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Close"),
    ).toBe(true);

    const copyCodeButton = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("1577021707"),
    );
    expect(copyCodeButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (copyCodeButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(window.clipboard.writeText).toHaveBeenCalledWith("1577021707");

    const closeButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Close",
    );
    expect(closeButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      closeButton!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await flushAsyncWork();
    });

    expect(container.textContent).not.toContain("Install AnkiBeacon");
  });

  it("shows AnkiBeacon waiting state and closes the dialog when a heartbeat arrives", async () => {
    let ankiBeaconConnected = false;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "get_gsm_status") {
        return {
          ...okStatus,
          anki_connected: true,
          anki_beacon_connected: ankiBeaconConnected,
        };
      }
      if (channel === "settings.getSettings") return { runOverlayOnStartup: false };
      if (channel === "obs.getScenes") return [];
      if (channel === "obs.getActiveScene") return null;
      if (channel === "obs.getCaptureCardProbeEnabled") return false;
      if (channel === "obs.getWindows") return [];
      if (channel === "ankiBeacon.install") return { success: true, filePath: "Anki.Beacon.ankiaddon" };
      return null;
    });

    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    const ankiStatusButton = Array.from(container.querySelectorAll("button.home-status-pill")).find((button) =>
      button.textContent?.includes("Anki"),
    );
    expect(ankiStatusButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (ankiStatusButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    const installButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Install Now",
    );
    expect(installButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (installButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(container.textContent).toContain("Waiting for AnkiBeacon signal");
    expect(
      Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Close"),
    ).toBe(true);
    expect(
      Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Install Now"),
    ).toBe(false);

    ankiBeaconConnected = true;
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await flushAsyncWork();
    });

    expect(container.textContent).toContain("AnkiBeacon signal received");

    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        root.render(<HomeTab active />);
        vi.advanceTimersByTime(300);
        await flushAsyncWork();
      });
    }

    expect(container.textContent).not.toContain("Install AnkiBeacon");
  });

  it("groups monitors separately and creates a monitor scene without a window capture mode", async () => {
    const monitor: ObsWindow = {
      title: "Display 2: 2560x1440 @ 1920,0",
      value: '["monitor","display-2"]',
      targetKind: "monitor",
      monitorId: "display-2",
    };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "get_gsm_status") return okStatus;
      if (channel === "settings.getSettings") return { textCaptureWizardEnabled: false };
      if (channel === "obs.getScenes") return [];
      if (channel === "obs.getWindows") return [
        { title: "Game", value: "game", targetKind: "window" },
        { title: "Card", value: "card", targetKind: "capture_card" },
        monitor,
      ];
      return null;
    });

    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    await openAddGameDialog(container);
    const monitorGroup = container.querySelector('[aria-labelledby="home-capture-monitors"]');
    expect(monitorGroup?.textContent).toContain(monitor.title);
    expect(container.querySelector('[aria-labelledby="home-capture-windows"]')?.textContent).not.toContain(monitor.title);

    await act(async () => {
      selectCaptureTarget(container, monitor.value);
      await flushAsyncWork();
    });

    expect(container.querySelector('input[name="home-capture-mode"]')).toBeNull();
    const setupButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Add game",
    )!;
    expect(setupButton.disabled).toBe(false);

    await act(async () => {
      setElementValue(container.querySelector<HTMLInputElement>("#home-scene-name-override")!, "Freeflow", "input");
      await flushAsyncWork();
    });
    await act(async () => {
      setupButton.click();
      await flushAsyncWork();
    });

    expect(invokeMock).toHaveBeenCalledWith("obs.createScene", expect.objectContaining({
      targetKind: "monitor", monitorId: "display-2", sceneName: "Freeflow", captureMode: undefined,
    }));
  });

  it("sends the selected capture mode when creating a scene", async () => {
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "get_gsm_status") return okStatus;
      if (channel === "settings.getSettings") return { runOverlayOnStartup: false };
      if (channel === "obs.getScenes") return [];
      if (channel === "obs.getActiveScene") return null;
      if (channel === "obs.getCaptureCardProbeEnabled") return false;
      if (channel === "obs.getWindows") {
        return [
          {
            title: "Example Game",
            value: "example-window",
            targetKind: "window",
            captureValues: {
              window_capture: "Example Game:GameWindowClass:ExampleGame.exe",
              game_capture: "Example Game:GameWindowClass:ExampleGame.exe",
            },
          },
        ];
      }
      if (channel === "obs.createScene") return { ok: true, payload };
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <HomeTab active />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });

    await openAddGameDialog(container);
    await act(async () => {
      selectCaptureTarget(container, "example-window");
      await flushAsyncWork();
    });

    const windowCaptureRadio = container.querySelector(
      'input[name="home-capture-mode"][value="window_capture"]',
    );
    expect(windowCaptureRadio).toBeInstanceOf(HTMLInputElement);

    await act(async () => {
      (windowCaptureRadio as HTMLInputElement).click();
      await flushAsyncWork();
    });

    const setupButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Add game",
    );
    expect(setupButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (setupButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(invokeMock).toHaveBeenCalledWith(
      "obs.createScene",
      expect.objectContaining({
        title: "Example Game",
        captureMode: "window_capture",
      }),
    );
  });

  it("shows and invokes the scene capture switch action", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "get_gsm_status") return okStatus;
      if (channel === "settings.getSettings") return { runOverlayOnStartup: false };
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "obs.switchSceneCaptureMode") return "game_capture";
      if (channel === "obs.getCaptureCardProbeEnabled") return false;
      if (channel === "obs.getWindows") return [];
      return null;
    });

    await act(async () => {
      root.render(<HomeTab active />);
      await flushAsyncWork();
    });

    const menu = await openGameMenu(container, scene.id);
    const switchButton = Array.from(menu.querySelectorAll("button")).find(
      (button) => button.textContent === "Switch to Game Capture",
    );
    expect(switchButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (switchButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(invokeMock).toHaveBeenCalledWith("obs.switchSceneCaptureMode", {
      sceneUuid: "scene-1",
      targetMode: "game_capture",
    });
  });

  it.each([false, true])("opens live capture beside the selected game with native capture %s", async (native) => {
    const scene = { id: "scene-1", name: "Example Game" };
    const crop = { x: 40, y: 0, width: 600, height: 480, reference_width: 640, reference_height: 480 };
    const suggestedCrop = { ...crop, x: 20 };
    let savedCrop: typeof crop | null = crop;
    invokeMock.mockImplementation(async (channel: string, args?: { fullSource?: boolean; crop?: typeof crop | null }) => {
      if (channel === "get_gsm_status") return okStatus;
      if (channel === "settings.getSettings") return { runOverlayOnStartup: false };
      if (channel === "obs.native.preference") return { active: native };
      if (channel === "obs.native.cropSuggestion") return savedCrop ? null : {
        game: scene.id, name: scene.name, source: "game-window", previousCrop: null, crop: suggestedCrop, running: false,
      };
      if (channel === "obs.native.capturePreview") {
        const width = args?.fullSource || !savedCrop ? 640 : 600;
        return { source: "game-window", crop: savedCrop, width, height: 480, image: `data:image/png;base64,${width}` };
      }
      if (channel === "obs.native.setCrop") {
        savedCrop = args?.crop ?? null;
        return null;
      }
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "obs.getScenePreviewSnapshot") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          sourceName: "Example Game",
          captureMode: "window_capture",
          imageData: null,
        };
      }
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "obs.getCaptureCardProbeEnabled") return false;
      if (channel === "obs.getWindows") return [];
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <HomeTab active />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });

    const menu = await openGameMenu(container, scene.id);
    expect(menu.textContent?.includes("Switch to Game Capture")).toBe(!native);
    const wizardButton = Array.from(menu.querySelectorAll("button")).find(
      (button) => button.textContent === "Set up text capture",
    );
    expect(wizardButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (wizardButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    const wizard = container.querySelector<HTMLElement>("#reader-capture")!;
    expect(wizard.getAttribute("aria-label")).toBe("Text capture");
    expect(wizard.textContent?.includes("Switch to Game Capture")).toBe(!native);
    if (!native) {
      expect(invokeMock).not.toHaveBeenCalledWith("obs.native.cropSuggestion", { game: scene.id });
      expect(invokeMock).toHaveBeenCalledWith("obs.getScenePreviewSnapshot", scene.id);
      expect(wizard.textContent).not.toContain("Crop output");
      return;
    }

    expect(invokeMock).not.toHaveBeenCalledWith("obs.getScenePreviewSnapshot", scene.id);
    expect(invokeMock).toHaveBeenCalledWith("obs.native.cropSuggestion", { game: scene.id });
    expect(wizard.textContent).not.toContain("try switching the capture type");
    const wizardButtonWithText = (label: string) => [...wizard.querySelectorAll("button")].find(button => button.textContent === label)!;
    expect(wizard.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,600");
    await act(async () => wizardButtonWithText("Crop output").click());
    expect(invokeMock).toHaveBeenCalledWith("obs.native.capturePreview", { game: scene.id, fullSource: true });
    await act(async () => wizardButtonWithText("Use full frame").click());
    await act(async () => wizardButtonWithText("Apply crop").click());
    expect(invokeMock).toHaveBeenCalledWith("obs.native.setCrop", { game: scene.id, source: "game-window", previousCrop: crop, crop: null });
    expect(wizard.querySelector("dialog")).toBeNull();
    expect(wizard.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,640");
    const firstCheck = performance.now() + 10_000;
    const now = vi.spyOn(performance, "now").mockReturnValue(firstCheck);
    try {
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(wizardButtonWithText("Crop to 5:4")).toBeUndefined();
      now.mockReturnValue(firstCheck + 10_000);
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await act(async () => wizardButtonWithText("Crop to 5:4").click());
      expect(invokeMock).toHaveBeenCalledWith("obs.native.setCrop", {
        game: scene.id, source: "game-window", previousCrop: null, crop: suggestedCrop, requireDetected: true,
      });
      expect(wizard.querySelector("dialog")).toBeNull();
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(wizard.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,600");
    } finally { now.mockRestore(); }
  });

  it("exposes active game actions and text capture directly without opening the game library, and dismisses the library on Escape", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scenes = [{ id: "active-1", name: "Active Game" }, { id: "other-2", name: "Other Game" }];
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return scenes;
      if (channel === "obs.getActiveScene") return scenes[0];
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "obs.getScenePreviewSnapshot") {
        return { sceneName: scenes[0].name, sceneId: scenes[0].id, sourceName: "Active Game", captureMode: "window_capture", imageData: null };
      }
      if (channel === "texthook.getActiveCapture") {
        return { sceneName: scenes[0].name, sceneId: scenes[0].id, exeName: "ActiveGame.exe" };
      }
      return fallback(channel);
    });

    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });

    // Active game menu trigger works directly from the top header while library stays closed.
    expect(container.querySelector(".home-library-toggle")?.getAttribute("aria-expanded")).toBe("false");
    const activeMenuBtn = container.querySelector<HTMLButtonElement>("[data-active-game-menu]")!;
    expect(activeMenuBtn).toBeInstanceOf(HTMLButtonElement);
    await act(async () => { activeMenuBtn.click(); await flushAsyncWork(); });
    expect(document.querySelector("#home-game-menu")?.textContent).toContain("Active Game");
    await act(async () => {
      document.querySelector("#home-game-menu")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("#home-game-menu")).toBeNull();

    // Library popover opens and dismisses cleanly on Escape.
    await openLibrary(container);
    expect(container.querySelector(".home-library-toggle")?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".home-library-toggle")?.getAttribute("aria-expanded")).toBe("false");

    // The reader toolbar opens capture without going through the game menu.
    const wizardShortcut = container.querySelector<HTMLButtonElement>(".home-session-action-btn")!;
    expect(wizardShortcut.textContent).toContain("Text capture");
    await act(async () => { wizardShortcut.click(); await flushAsyncWork(); });
    expect(container.querySelector("#reader-capture")?.getAttribute("aria-label")).toBe("Text capture");
  });

  it("hides the clipboard status pill when clipboard monitoring is disabled in settings and shows it when enabled or paused", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let currentStatus: GsmStatus = {
      ...okStatus,
      clipboard_enabled: false,
      clipboard_state: "disabled",
      websockets_connected: { "ws://127.0.0.1:6677": "GSM OCR" },
    };
    invokeMock.mockImplementation(async (channel: string) =>
      channel === "get_gsm_status" ? currentStatus : fallback(channel),
    );

    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    const statusBar = container.querySelector<HTMLElement>(".home-status-card")!;
    expect(statusBar.textContent).not.toContain("Clipboard");

    // Enabled in settings but paused by WebSocket -> pill appears with WebSocket pause label.
    currentStatus = { ...currentStatus, clipboard_enabled: false, clipboard_state: "paused" };
    await advanceTimers(STATUS_POLL_MS);
    expect(statusBar.textContent).toContain("Clipboard");
    expect(statusBar.textContent).toContain("Disabled (WebSocket)");

    // Actively listening -> pill appears as Enabled.
    currentStatus = { ...currentStatus, clipboard_enabled: true, clipboard_state: "listening" };
    await advanceTimers(STATUS_POLL_MS);
    expect(statusBar.textContent).toContain("Clipboard");
    expect(statusBar.textContent).toContain("Enabled");
  });

  it("hides Link game metadata when the active scene is already linked and refreshes on metadata changes", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "sg", name: "Steins;Gate" };
    let linked = true;
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    window.ipcRenderer.on = ((channel: string, cb: (...args: unknown[]) => void) => {
      const set = listeners.get(channel) ?? new Set();
      set.add(cb);
      listeners.set(channel, set);
      return () => set.delete(cb);
    }) as typeof window.ipcRenderer.on;

    invokeMock.mockImplementation(async (channel: string, arg?: unknown) => {
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "dictionary.gameLinkStatus") {
        expect(arg).toBe("Steins;Gate");
        return { linked };
      }
      return fallback(channel);
    });

    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    await openOptions(container);
    const findLinkBtn = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>(".reader-options-body button"))
        .find(b => b.textContent === "Link game metadata");
    expect(findLinkBtn()).toBeUndefined();

    // If unlinked externally and metadata-changed fires, button reappears.
    linked = false;
    await act(async () => {
      listeners.get("game-metadata-changed")?.forEach(fn => fn({ sender: null }));
      await flushAsyncWork();
    });
    expect(findLinkBtn()).toBeInstanceOf(HTMLButtonElement);

    // Once linked again and window regains focus, button disappears.
    linked = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await flushAsyncWork();
    });
    expect(findLinkBtn()).toBeUndefined();
  });

  it("does not attach tooltips to self-explanatory Home action buttons", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "g1", name: "Game 1" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      return fallback(channel);
    });
    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    await openLibrary(container);
    await openOverlayOptions(container);
    expect(container.querySelector('[aria-label="Refresh games"]')?.hasAttribute("data-tip")).toBe(false);
    expect(container.querySelector("[data-active-game-menu]")?.hasAttribute("data-tip")).toBe(false);
    expect(container.querySelector(".home-session-action-btn")?.hasAttribute("data-tip")).toBe(false);
    expect(container.querySelector(".home-overlay-primary-btn")?.hasAttribute("data-tip")).toBe(false);
    expect(container.querySelector(".home-overlay-guide-btn")?.hasAttribute("data-tip")).toBe(false);
    expect(container.querySelector(".home-settings-link")?.hasAttribute("data-tip")).toBe(false);
  });

  it("hides Calibrate Overlay on Windows and shows it in Tauri on non-Windows platforms", async () => {
    const nativeInvokeMock = vi.fn(async () => ({ isRunning: false }));
    const previousNativeInvoke = window.__GSM_INVOKE__;
    Object.defineProperty(window, "__GSM_INVOKE__", {
      configurable: true,
      writable: true,
      value: nativeInvokeMock,
    });
    try {
      Object.defineProperty(window, "gsmEnv", {
        configurable: true,
        value: { platform: "win32", shell: "tauri" },
      });
      await act(async () => {
        root.render(<I18nProvider><HomeTab active /></I18nProvider>);
        await flushAsyncWork();
      });
      await openOverlayOptions(container);
      const findCalibrate = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>(".reader-overlay-options button"))
          .find(button => button.textContent?.trim() === "Calibrate Overlay");
      expect(findCalibrate()).toBeUndefined();
      const settings = container.querySelector<HTMLButtonElement>(".home-overlay-primary-btn")!;
      expect(settings.disabled).toBe(false);
      await act(async () => settings.click());
      expect(nativeInvokeMock).toHaveBeenCalledWith("overlay_lifecycle", { request: { action: "openSettings" } });
      expect(nativeInvokeMock).not.toHaveBeenCalledWith("overlay_lifecycle", {
        request: expect.objectContaining({ action: "setEnabled" }),
      });

      Object.defineProperty(window, "gsmEnv", {
        configurable: true,
        value: { platform: "linux", shell: "tauri" },
      });
      await act(async () => {
        root.render(<I18nProvider><HomeTab active /></I18nProvider>);
        await flushAsyncWork();
      });
      const linuxCalibrate = findCalibrate();
      expect(linuxCalibrate).toBeInstanceOf(HTMLButtonElement);
      await act(async () => {
        linuxCalibrate!.click();
        await flushAsyncWork();
      });
      expect(nativeInvokeMock).toHaveBeenCalledWith("overlay_lifecycle", {
        request: { action: "openCalibration" },
      });
    } finally {
      Object.defineProperty(window, "__GSM_INVOKE__", {
        configurable: true,
        writable: true,
        value: previousNativeInvoke,
      });
    }
  });

  it("opens platform-specific Game options alongside the reader and restores focus on Escape", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    const scene = { id: "eve", name: "EVE burst error R" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "texthook.getActiveCapture") {
        return { sceneName: scene.name, sceneId: scene.id, exeName: "EVE_A.exe" };
      }
      return fallback(channel);
    });

    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector("#reader-game-options")).toBeNull();
    await openOptions(container);
    const exeChip = container.querySelector<HTMLElement>(".reader-game-options .home-game-executable");
    expect(exeChip?.textContent).toBe("EVE_A.exe");
    expect(exeChip?.getAttribute("data-tip")).toContain("OBS");
    expect(container.querySelector(".home-topbar .home-meta-chip")).toBeNull();
    expect(container.querySelector(".home-session-card h2")).toBeNull();
    expect(container.querySelector(".home-bottom-bar .home-support")).toBeNull();

    expect(container.querySelector("#reader-options-heading")?.textContent).toBe("Game options");
    expect(container.querySelector(".reader-options-button")?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".reading-pane")).not.toBeNull();

    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "linux", shell: "tauri" },
    });
    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector("#home-game-exe")).not.toBeNull();
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.activeElement).toBe(container.querySelector(".reader-options-button"));
  });

  it("shows live activity status on the Home tab and opens the event history dialog on click", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "activity.getSnapshot") {
        return {
          tracks: {
            ocr: {
              id: "ocr",
              category: "ocr",
              tone: "active",
              status: {
                key: "home.activity.status.ocrScanningEngine",
                params: { engine: "ScreenAI" },
                fallback: "Scanning (ScreenAI)",
              },
              detail: "Sample Game",
              active: true,
              updatedAt: 1_700_000_000_000,
            },
            texthook: {
              id: "texthook",
              category: "texthook",
              tone: "neutral",
              status: { key: "home.activity.status.texthookOff", fallback: "Off" },
              detail: null,
              active: false,
              updatedAt: 1_700_000_000_000,
            },
            intake: {
              id: "intake",
              category: "intake",
              tone: "active",
              status: { key: "home.activity.status.intakeWaiting", fallback: "Waiting for text" },
              detail: null,
              active: true,
              updatedAt: 1_700_000_000_000,
            },
            mining: {
              id: "mining",
              category: "mining",
              tone: "active",
              status: {
                key: "home.activity.status.miningStarting",
                params: { word: "走る" },
                fallback: "Mining 走る…",
              },
              detail: null,
              active: true,
              updatedAt: 1_700_000_000_000,
            },
          },
          events: [
            {
              id: 1,
              ts: 1_700_000_000_000,
              category: "ocr",
              tone: "active",
              title: { key: "home.activity.events.ocrStartedAuto", fallback: "OCR started (Auto)" },
              detail: "Sample Game · ScreenAI",
            },
          ],
          totalRecorded: 1,
        };
      }
      return fallback(channel);
    });

    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });

    const trigger = container.querySelector<HTMLButtonElement>(".reader-history-button")!;
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger.click();
      await flushAsyncWork();
    });
    const dialog = container.querySelector<HTMLElement>("#home-activity-history-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("OCR started (Auto)");
    expect(dialog.textContent).toContain("Scanning (ScreenAI)");
    expect(dialog.textContent).toContain("Waiting for text");
    expect(dialog.textContent).toContain("Mining 走る…");

    await act(async () => {
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await flushAsyncWork();
    });
    expect(container.querySelector("#home-activity-history-dialog")).toBeNull();
  });

  it("keeps reader switching and its errors in the dedicated Dictionary workspace", async () => {
    await act(async () => {
      root.render(<I18nProvider><HomeTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector(".home-dictionary-card")).toBeNull();

    const listeners = new Map<string, Set<(_event: unknown, ...args: unknown[]) => void>>();
    const emit = (channel: string, ...args: unknown[]) => {
      for (const listener of listeners.get(channel) ?? []) listener({}, ...args);
    };
    let currentReader: "yomitan" | "owotan" | "hachidori" = "yomitan";
    const nativeInvokeMock = vi.fn(async (command: string, payload?: { request?: Record<string, unknown> }) => {
      if (command === "dictionary_service") {
        const action = payload?.request?.action;
        if (action === "settings") {
          return { reader: currentReader, browserImport: { supported: false, selection: {} } };
        }
        if (action === "select") {
          currentReader = payload?.request?.reader as typeof currentReader;
          return null;
        }
        if (action === "openSettings") {
          return null;
        }
      }
      if (command === "overlay_lifecycle") {
        return { isRunning: false };
      }
      return null;
    });
    const previousNativeInvoke = window.__GSM_INVOKE__;
    Object.defineProperty(window, "__GSM_INVOKE__", {
      configurable: true,
      writable: true,
      value: nativeInvokeMock,
    });
    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: sendMock,
        on: (channel: string, listener: (_event: unknown, ...args: unknown[]) => void) => {
          const set = listeners.get(channel) ?? new Set();
          set.add(listener);
          listeners.set(channel, set);
          return () => set.delete(listener);
        },
        once: () => {},
        removeListener: () => {},
        removeAllListeners: () => {},
      },
    });
    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "win32", shell: "tauri" },
    });

    try {
      await act(async () => {
        root.render(<I18nProvider><DictionarySettings active /></I18nProvider>);
        await flushAsyncWork();
      });

      const card = container.querySelector<HTMLElement>(".settings-form-width")!;
      expect(card).not.toBeNull();
      const select = card.querySelector<HTMLSelectElement>("select")!;
      const settingsBtn = card.querySelector<HTMLButtonElement>(".ws-header-actions button")!;
      expect(select.value).toBe("yomitan");
      expect(select.disabled).toBe(false);
      expect(settingsBtn.textContent).toBe("Open Yomitan Settings");
      expect(settingsBtn.getAttribute("data-tip")).toBeNull();
      expect(settingsBtn.getAttribute("title")).toBeNull();

      await act(async () => {
        settingsBtn.click();
        await flushAsyncWork();
      });
      expect(nativeInvokeMock).toHaveBeenCalledWith("dictionary_service", {
        request: { action: "openSettings" },
      });

      await act(async () => {
        setElementValue(select, "owotan", "change");
        await flushAsyncWork();
      });
      expect(nativeInvokeMock).toHaveBeenCalledWith("dictionary_service", {
        request: { action: "select", reader: "owotan" },
      });
      expect(select.disabled).toBe(true);
      expect(settingsBtn.disabled).toBe(true);
      expect(card.querySelector('.dictionary-reader [role="status"]')?.textContent).toBe("Switching dictionary reader…");

      await act(async () => {
        emit("dictionary-reader-switching", false);
        await flushAsyncWork();
      });
      expect(select.value).toBe("owotan");
      expect(select.disabled).toBe(false);
      expect(settingsBtn.disabled).toBe(false);
      expect(settingsBtn.textContent).toBe("Open OwOtan Settings");
      expect(card.querySelector('.dictionary-reader [role="status"]')).toBeNull();

      await act(async () => {
        emit("dictionary-reader-error", "Extension failed");
        await flushAsyncWork();
      });
      expect(card.querySelector('.alert-error[role="alert"]')?.textContent).toContain("Extension failed");
    } finally {
      Object.defineProperty(window, "__GSM_INVOKE__", {
        configurable: true,
        writable: true,
        value: previousNativeInvoke,
      });
    }
  });
});
