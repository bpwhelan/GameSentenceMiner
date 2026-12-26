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
      if (channel === "settings.getGameSettings") return {};
      if (channel === "settings.saveSceneLaunchProfile" || channel === "settings.saveGameSettings") return { success: true };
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

  it("names the active game and links directly to choosing a different game and integrated text hooks", async () => {
    const chooseGame = vi.fn();
    const openHook = vi.fn();
    await act(async () => root.render(<I18nProvider>
      <GameAutomationTab active onChooseGame={chooseGame} onOpenTextHook={openHook} />
    </I18nProvider>));
    expect(container.querySelector("h1")?.textContent).toBe("When Game is active");
    await act(async () => container.querySelector<HTMLButtonElement>(".automation-session button")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>("#automation-view-scene .automation-hook-shortcut button")!.click());
    expect(chooseGame).toHaveBeenCalledOnce();
    expect(openHook).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it.each([
    ["settings.getSceneLaunchProfile", "#automation-view-scene", "#scene-launch-overlay-scene-1"],
    ["settings.getGameSettings", "#automation-view-shared", "#agent-path-input"],
    ["settings.getSettings", "#automation-view-shared", "#automation-overlay-start-mode"]
  ])("keeps defaults from replacing unreadable settings and retries %s", async (api, panel, field) => {
    const original = invokeMock.getMockImplementation()!;
    let fail = true;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === api && fail) throw new Error("unavailable");
      return original(channel, ...args);
    });
    await render();
    const target = container.querySelector(panel)!;
    const input = target.querySelector<HTMLInputElement>(field);
    expect(!input || input.disabled).toBe(true);
    const retry = target.querySelector<HTMLButtonElement>("[role=alert] button")!;
    expect(retry.textContent).toBe("Retry");
    fail = false;
    await act(async () => retry.click());
    expect(target.querySelector("[role=alert]")).toBeNull();
    expect(target.querySelector<HTMLInputElement>(field)?.disabled).toBe(false);
    expect(invokeMock.mock.calls.filter(([channel]) => channel.startsWith("settings.save"))).toHaveLength(0);
  });

  it("retries unsaved edits together without sending fields owned by other settings", async () => {
    const original = invokeMock.getMockImplementation()!;
    let finish!: (value: { success: boolean }) => void;
    const writes: unknown[] = [];
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.saveSceneLaunchProfile") {
        writes.push(args[0]);
        if (writes.length === 1) return new Promise(resolve => { finish = resolve; });
        return { success: true };
      }
      return original(channel, ...args);
    });
    const overlay = await render();
    await act(async () => overlay.click());
    const modes = container.querySelectorAll<HTMLInputElement>('input[name="ocr-mode-scene-1"]');
    await act(async () => modes[1].click());
    await act(async () => modes[2].click());
    expect(writes).toEqual([{ scene, launchOverlay: false }]);
    await act(async () => finish({ success: false }));
    expect(container.querySelector("header [role=alert]")?.textContent).toContain("Changes not saved");
    expect(overlay.checked).toBe(false);
    expect(modes[2].checked).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>("header [role=alert] button")!.click());
    expect(writes).toEqual([{ scene, launchOverlay: false }, { scene, launchOverlay: false, ocrMode: "manual" }]);
    expect(container.querySelector("header [role=status]")?.textContent).toBe("Saved");
  });

  it("ignores a late save failure from a different game and never copies its edits", async () => {
    const original = invokeMock.getMockImplementation()!;
    let reject!: (reason: Error) => void;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.saveSceneLaunchProfile") {
        return new Promise((_resolve, fail) => { reject = fail; });
      }
      return original(channel, ...args);
    });
    const overlay = await render();
    await act(async () => overlay.click());
    await act(async () => listeners.get("obs.sceneChanged")?.({}, { id: "two", name: "Next" }));
    await act(async () => reject(new Error("old game save failed")));
    expect(container.querySelector("h1")?.textContent).toBe("When Next is active");
    expect(container.querySelector("header [role=alert]")).toBeNull();
    expect(container.querySelector<HTMLInputElement>("#scene-launch-overlay-two")!.checked).toBe(true);
  });

  it("keeps a failed shared toggle editable and retries the changed field", async () => {
    const original = invokeMock.getMockImplementation()!;
    let fail = true;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.saveGameSettings" && fail) throw new Error("offline");
      return original(channel, ...args);
    });
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>("#automation-nav-shared")!.click());
    const toggle = container.querySelector<HTMLInputElement>("#ignore-active-scene-for-ocr")!;
    await act(async () => toggle.click());
    expect(toggle.checked).toBe(true);
    expect(container.querySelector("header [role=alert]")?.textContent).toContain("Changes not saved");
    fail = false;
    await act(async () => container.querySelector<HTMLButtonElement>("header [role=alert] button")!.click());
    expect(invokeMock).toHaveBeenLastCalledWith("settings.saveGameSettings", { ignoreActiveSceneForOcr: true });
    expect(container.querySelector("header [role=status]")?.textContent).toBe("Saved");
  });

  it("allows blank launch delay drafts and displays the same limit as the desktop service", async () => {
    await render();
    const delay = container.querySelector<HTMLInputElement>("#scene-launch-delay-scene-1")!;
    expect(delay.max).toBe("60");
    await act(async () => { delay.focus(); delay.value = ""; delay.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(delay.value).toBe("");
    await act(async () => { delay.value = "120"; delay.blur(); });
    expect(delay.value).toBe("60");
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene, launchDelaySeconds: 60 });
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
    expect(toggle.dataset.tip).toContain("while this game is active");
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
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
      scene: otherScene, ocrMode: "auto",
    });
  });
});
