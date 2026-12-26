// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { GameAutomationTab } from "./GameAutomationTab";

const invokeMock = vi.fn();
const scene = { id: "scene-1", name: "Game" };

describe("GameAutomationTab overlay automation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let listeners: Map<string, (...args: unknown[]) => void>;
  let runOverlayOnStartup: boolean;
  let runOverlayWithActiveGame: boolean;

  beforeEach(() => {
    window.localStorage.clear();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    listeners = new Map();
    runOverlayOnStartup = false;
    runOverlayWithActiveGame = false;
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") return { runOverlayOnStartup, runOverlayWithActiveGame };
      if (channel === "obs.getScenes") return [scene];
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "settings.getSceneLaunchProfile") return { launchOverlay: true };
      if (channel === "scene-switcher.getState") return {};
      return null;
    });
    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          listeners.set(channel, listener);
          return () => listeners.delete(channel);
        }
      }
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  });

  async function render(active = true) {
    await act(async () => {
      root.render(<I18nProvider><GameAutomationTab active={active} /></I18nProvider>);
    });
    return container.querySelector<HTMLInputElement>("#scene-launch-overlay-scene-1")!;
  }

  it("opens the game picker when there is no active game", async () => {
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => channel === "obs.getActiveScene" ? null : original(channel, ...args));
    const chooseGame = vi.fn();
    await act(async () => root.render(<I18nProvider><GameAutomationTab active onChooseGame={chooseGame} /></I18nProvider>));
    const action = container.querySelector<HTMLButtonElement>("#automation-view-scene .ws-primary")!;
    expect(action.textContent).toBe("Choose a game");
    await act(async () => action.click());
    expect(chooseGame).toHaveBeenCalledOnce();
  });

  it("saves shared overlay startup and preserves the scene's own overlay choice", async () => {
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, patch) => {
      if (channel === "settings.saveSettings") return { success: true, settings: patch };
      return original(channel, patch);
    });
    const sceneToggle = await render();
    const shortcut = container.querySelector<HTMLButtonElement>(".automation-overlay button")!;
    await act(async () => shortcut.click());
    const startup = container.querySelector<HTMLSelectElement>("#automation-overlay-start-mode")!;
    expect(startup.closest("[hidden]")).toBeNull();
    await act(async () => {
      startup.value = "startup";
      startup.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", { runOverlayOnStartup: true, runOverlayWithActiveGame: false });
    expect(sceneToggle.disabled).toBe(true);
    expect(sceneToggle.checked).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it("keeps a pending scene profile load when polling returns the same scene", async () => {
    const original = invokeMock.getMockImplementation()!;
    let finish!: (profile: unknown) => void;
    invokeMock.mockImplementation((channel: string) => {
      if (channel === 'settings.getSceneLaunchProfile') return new Promise(resolve => { finish = resolve; });
      return original(channel);
    });
    await render();
    const resolveOriginal = finish;
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    await act(async () => { resolveOriginal({launchOverlay:true}); });
    expect(container.querySelector<HTMLInputElement>('#scene-launch-overlay-scene-1')?.checked).toBe(true);
    expect(invokeMock.mock.calls.filter(([channel]) => channel === 'settings.getSceneLaunchProfile')).toHaveLength(1);
  });

  it("disables scene overlay automation when the Home startup option is enabled without clearing the saved choice", async () => {
    runOverlayOnStartup = true;
    const toggle = await render();

    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(toggle.dataset.tip).toContain("Manually or per game");
    expect(container.querySelector("[title]")).toBeNull();
    await act(async () => toggle.click());
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it("refreshes the Home setting on tab activation and enables editing when startup is off", async () => {
    runOverlayOnStartup = true;
    await render();
    await render(false);
    runOverlayOnStartup = false;
    const toggle = await render();

    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(true);
    expect(toggle.dataset.tip).toContain("switching to an OBS scene");
    await act(async () => toggle.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({
      scene,
      launchOverlay: false
    }));
  });

  it("retains per-game preferences while universal active-game mode is enabled", async () => {
    runOverlayWithActiveGame = true;
    const toggle = await render();
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(toggle.dataset.tip).toContain("Manually or per game");
    await act(async () => toggle.click());
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    await render(false);
    runOverlayWithActiveGame = false;
    expect((await render()).disabled).toBe(false);
  });

  it.each(["false", "true"])("shows launcher options and shared tool paths directly regardless of the old expansion preference (%s)", async (expanded) => {
    window.localStorage.setItem("gsm.chrome.launcher.toolPathsLegacyExpanded", expanded);
    await render();
    expect(container.querySelector('input[name="text-hook-scene-1"]')?.closest("details, [hidden]")).toBeNull();
    expect(container.querySelector("#agent-path-input")?.closest("[hidden]")?.id).toBe("automation-view-shared");
    const shared = container.querySelector<HTMLButtonElement>("#automation-nav-shared")!;
    await act(async () => shared.click());
    expect(container.querySelector<HTMLElement>("#automation-view-scene")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>("#automation-view-shared")?.hidden).toBe(false);
    expect(container.querySelector('[aria-controls="tool-paths-legacy-panel"]')).toBeNull();
    for (const id of ["agent-path-input", "agent-scripts-path-input", "textractor-64-path-input", "textractor-32-path-input", "luna-path-input"]) {
      const input = container.querySelector<HTMLInputElement>("#" + id)!;
      expect(input, id).not.toBeNull();
      expect(input.closest("details, [hidden]")).toBeNull();
    }
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it("uses a scene change received during startup and clears the editor when capture disconnects", async () => {
    const original = invokeMock.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    invokeMock.mockImplementation((channel: string) => {
      if (channel === "obs.getActiveScene") return new Promise(resolve => { finish = resolve; });
      return original(channel);
    });
    await render();
    expect(container.querySelector("#scene-launch-overlay-scene-1")).toBeNull();
    const next = { id: "scene-2", name: "Other game" };
    await act(async () => {
      listeners.get("obs.sceneChanged")?.({}, next);
      finish(scene);
    });
    expect(container.querySelector("#scene-launch-overlay-scene-2")).not.toBeNull();
    await act(async () => listeners.get("obs.sceneChanged")?.({}, { id: "", name: "" }));
    expect(container.querySelector(".automation-overlay")).toBeNull();
  });

  it("edits the active game's native window match when it changes outside the tab", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let match = { kind: "window", title: "Trails", app: "sora_1st.exe", window_class: "FDKAppClass", priority: "executable" };
    invokeMock.mockImplementation(async (channel: string, payload) => {
      if (channel === "obs.getScenes") return [scene, { id: "trails", name: "Trails", windowMatch: match }];
      if (channel === "obs.native.setMatchPriority") {
        match = { ...match, priority: payload.priority };
        return {};
      }
      return fallback(channel, payload);
    });
    await render();
    expect(container.querySelector("#native-window-match")).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith("obs.getScenes", { includeWindowMatch: true });
    expect(container.querySelector("#launcher-scene-selector")).toBeNull();
    await act(async () => {
      listeners.get("obs.sceneChanged")?.({}, { id: "trails", name: "Trails" });
    });
    const select = container.querySelector<HTMLSelectElement>("#native-window-match")!;
    expect(select.closest("[hidden]")).toBeNull();
    expect([...select.options].map(o => o.value)).toEqual(["title", "executable", "class"]);
    expect(select.value).toBe("executable");
    for (const priority of ["class", "title"]) {
      const previousMatch = match;
      await act(async () => {
        select.value = priority;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(invokeMock).toHaveBeenCalledWith("obs.native.setMatchPriority", { game: "trails", priority, previousMatch });
      expect(select.value).toBe(priority);
    }
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", "trails");
  });

  it("keeps launcher options visible when changing scenes without copying the previous profile", async () => {
    const otherScene = { id: "scene-2", name: "Other game" };
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload: any) => {
      if (channel === "obs.getScenes") return [scene, otherScene];
      if (channel === "settings.getSceneLaunchProfile") return {
        textHookMode: payload.id === scene.id ? "agent" : "none",
        agentScriptPath: payload.id === scene.id ? "C:/scripts/game.js" : "",
      };
      return original(channel, payload);
    });
    await render();
    expect(container.querySelector("#scene-agent-script-scene-1")?.closest("details, [hidden]")).toBeNull();
    expect(container.querySelector<HTMLInputElement>("#scene-agent-script-scene-1")?.value).toBe("C:/scripts/game.js");
    await act(async () => {
      listeners.get("obs.sceneChanged")?.({}, otherScene);
    });
    expect(container.querySelector('input[name="text-hook-scene-2"]')?.closest("details, [hidden]")).toBeNull();
    expect(container.querySelector("#scene-agent-script-scene-1")).toBeNull();
    const autoOcr = container.querySelectorAll<HTMLInputElement>('input[name="ocr-mode-scene-2"]')[1];
    await act(async () => autoOcr.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({
      scene: otherScene, ocrMode: "auto", textHookMode: "none",
    }));
  });
});
