// @vitest-environment jsdom
import { choose, openMenu } from "../../../test/contextMenu";

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { GameAutomationTab } from "./GameAutomationTab";

const invokeMock = vi.fn();
const scene = { id: "scene-1", name: "Game" };

describe("GameAutomationTab automation hub", () => {
  let container: HTMLDivElement;
  let root: Root;
  let listeners: Map<string, Set<(...args: unknown[]) => void>>;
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
      if (channel === "settings.getGameSettings") return { sceneProfiles: [{ sceneId: scene.id, sceneName: scene.name, launchOverlay: true }] };
      if (channel === "settings.saveSceneLaunchProfile" || channel === "settings.saveGameSettings") return { success: true };
      if (channel === "scene-switcher.getState") return { supported: true, migrationReady: true, rule: null };
      if (channel === "scene-switcher.getAllRules") return { supported: true, migrationReady: true, rules: [] };
      if (channel === "game-launcher.getAllOptions") return {};
      if (channel === "game-launcher.getOptions") return {};
      if (channel === "game-launcher.getStatus") return { running: false };
      if (channel === "texthook.getAllProfiles") return {};
      if (channel === "settings.listGSMProfiles") return { profiles: ["Default", "VN"], currentProfile: "Default", profileScenes: { VN: [scene.name] } };
      if (channel === "game-background.getState") return { sceneId: scene.id, phase: "disabled", options: { enabled: false, keepRendering: false, blockGamepad: true } };
      return null;
    });
    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          const set = listeners.get(channel) ?? new Set();
          set.add(listener);
          listeners.set(channel, set);
          return () => {
            set.delete(listener);
            if (set.size === 0) listeners.delete(channel);
          };
        },
      },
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

  function emit(channel: string, ...args: unknown[]) {
    listeners.get(channel)?.forEach((listener) => listener({}, ...args));
  }

  async function render(active = true, props: Partial<React.ComponentProps<typeof GameAutomationTab>> = {}) {
    await act(async () => {
      root.render(
        <I18nProvider>
          <GameAutomationTab active={active} {...props} />
        </I18nProvider>,
      );
    });
    return container.querySelector<HTMLInputElement>("#scene-launch-overlay-scene-1")!;
  }

  it("shows an empty state with Add game when no saved games exist", async () => {
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return [{ id: "helper", name: "GSM Helper" }];
      if (channel === "obs.getActiveScene") return null;
      return original(channel, ...args);
    });
    const addGame = vi.fn();
    await render(true, { onAddGame: addGame });
    const action = container.querySelector<HTMLButtonElement>(".automation-empty-state .ws-primary")!;
    expect(action.textContent).toBe("Add a game");
    await act(async () => action.click());
    expect(addGame).toHaveBeenCalledOnce();
  });

  it("lists all saved games with status badges and lets you inspect another game without switching OBS scenes", async () => {
    const gameTwo = { id: "scene-2", name: "Steins;Gate" };
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "obs.getScenes") return [scene, gameTwo, { id: "helper", name: "GSM Helper" }];
      if (channel === "settings.getGameSettings") {
        return {
          sceneProfiles: [
            { sceneId: scene.id, sceneName: scene.name, ocrMode: "auto", launchOverlay: true },
            { sceneId: gameTwo.id, sceneName: gameTwo.name, ocrMode: "none", launchOverlay: false },
          ],
        };
      }
      if (channel === "settings.getSceneLaunchProfile") {
        const arg = args[0] as { id?: string };
        return arg?.id === gameTwo.id
          ? { ocrMode: "none", launchOverlay: false }
          : { ocrMode: "auto", launchOverlay: true };
      }
      if (channel === "texthook.getAllProfiles") {
        return {
          "scene:scene-2": {
            sceneId: gameTwo.id,
            exeName: "gate.exe",
            engine: "luna",
            autoHook: true,
            hookFunction: "TextOutW",
          },
        };
      }
      if (channel === "scene-switcher.getAllRules") {
        return {
          supported: true,
          migrationReady: true,
          rules: [{ sceneUuid: gameTwo.id, sceneName: gameTwo.name, titlePattern: "STEINS;GATE", enabled: true }],
        };
      }
      if (channel === "game-launcher.getAllOptions") {
        return { [gameTwo.id]: { mode: "executable", executablePath: "C:\\Games\\SG\\gate.exe" } };
      }
      return original(channel, ...args);
    });

    const openInReader = vi.fn();
    await render(true, { onOpenGameInReader: openInReader });

    const rows = container.querySelectorAll<HTMLButtonElement>("[data-automation-scene-id]");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Game");
    expect(rows[0].textContent).toContain("Active");
    expect(rows[0].textContent).toContain("Auto OCR");
    expect(rows[0].textContent).toContain("Overlay");
    expect(rows[1].textContent).toContain("Steins;Gate");
    expect(rows[1].textContent).toContain("LunaTranslator");
    expect(rows[1].textContent).toContain("Auto-switch");
    expect(rows[1].textContent).toContain("Launch");

    await openMenu(rows[1].querySelector(".automation-game-row__name")!);
    expect(rows[0].getAttribute("aria-current")).toBe("true");
    await choose("Open in Reader");
    expect(openInReader).toHaveBeenCalledWith(gameTwo);
    openInReader.mockClear();

    // Clicking the second game inspects it without switching the active OBS scene.
    await act(async () => rows[1].click());
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
    expect(container.querySelector(".automation-detail-identity h2")?.textContent).toBe("Steins;Gate");
    expect(container.querySelector(".automation-inactive-bg")).not.toBeNull();

    // Open in Reader targets the inspected game.
    const openReaderBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".automation-detail-actions button"))
      .find((btn) => btn.textContent?.includes("Open in Reader"))!;
    await act(async () => openReaderBtn.click());
    expect(openInReader).toHaveBeenCalledWith(gameTwo);

    // Explicit "Switch to game" switches the active scene.
    const switchBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".automation-detail-actions button"))
      .find((btn) => btn.textContent?.includes("Switch to game"))!;
    await act(async () => switchBtn.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.switchScene.id", gameTwo.id);
  });

  it("shows integrated Texthook auto-attach, toggles autoHook, warns on dual Auto OCR, and links to Texthook/OCR", async () => {
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.getSceneLaunchProfile") return { ocrMode: "auto", launchOverlay: false, launchDelaySeconds: 2 };
      if (channel === "texthook.getAllProfiles") {
        return {
          "scene:scene-1": {
            sceneId: scene.id,
            exeName: "vn.exe",
            engine: "luna",
            autoHook: true,
            hookFunction: "TextOutW",
          },
        };
      }
      if (channel === "texthook.saveProfile") {
        return { success: true, profile: args[0] };
      }
      return original(channel, ...args);
    });

    const openHook = vi.fn();
    const openOcr = vi.fn();
    await render(true, { onOpenTextHook: openHook, onOpenOcr: openOcr });

    expect(container.querySelector(".automation-hook-card")?.textContent).toContain("LunaTranslator");
    expect(container.querySelector(".automation-hook-card")?.textContent).toContain("TextOutW");
    expect(container.querySelector(".automation-inline-note--warning")?.textContent).toContain("duplicate lines");

    // Inline attach delay is visible directly when auto-attach is active.
    const delay = container.querySelector<HTMLInputElement>("#scene-launch-delay-scene-1")!;
    expect(delay.closest("details")).toBeNull();
    expect(delay.value).toBe("2");

    // Toggle auto-attach off.
    const autoHookCheckbox = container.querySelector<HTMLInputElement>("#scene-auto-hook-scene-1")!;
    expect(autoHookCheckbox.checked).toBe(true);
    await act(async () => autoHookCheckbox.click());
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      exeName: "vn.exe",
      sceneId: scene.id,
      autoHook: false,
    }));
    // Dual capture warning disappears once auto-attach is off.
    expect(container.querySelector(".automation-inline-note--warning")).toBeNull();

    // Shortcut links navigate cleanly.
    const hookBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".automation-compact-btn"))
      .find((btn) => btn.textContent?.includes("Configure"))!;
    const ocrBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".automation-compact-btn"))
      .find((btn) => btn.textContent?.includes("Open OCR"))!;
    await act(async () => hookBtn.click());
    await act(async () => ocrBtn.click());
    expect(openHook).toHaveBeenCalledOnce();
    expect(openOcr).toHaveBeenCalledOnce();
  });

  it("drops dead external tool paths/downloaders from UI and keeps legacy fallback and custom scripts folder collapsed in Advanced", async () => {
    await render();

    // Legacy hook fallback is tucked inside a collapsed <details> on the game page.
    const legacyRadio = container.querySelector<HTMLInputElement>('input[name="text-hook-scene-1"]')!;
    const gameAdvanced = legacyRadio.closest("details")!;
    expect(gameAdvanced).not.toBeNull();
    expect(gameAdvanced.open).toBe(false);

    // Switch to Global rules.
    await act(async () => container.querySelector<HTMLButtonElement>("#automation-nav-shared")!.click());
    expect(container.querySelector<HTMLElement>("#automation-view-games")?.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>("#automation-view-shared")?.hidden).toBe(false);

    // Dead external tool path inputs and downloaders are gone from the UI.
    for (const deadId of [
      "agent-path-input",
      "textractor-64-path-input",
      "textractor-32-path-input",
      "luna-path-input",
      "launch-agent-minimized",
    ]) {
      expect(container.querySelector("#" + deadId), deadId).toBeNull();
    }
    expect(container.querySelector(".launcher-download-button")).toBeNull();

    // Custom Agent scripts folder lives inside a collapsed <details> under Global rules.
    const scriptsInput = container.querySelector<HTMLInputElement>("#agent-scripts-path-input")!;
    const sharedAdvanced = scriptsInput.closest("details")!;
    expect(sharedAdvanced).not.toBeNull();
    expect(sharedAdvanced.open).toBe(false);
  });

  it("assigns the game's card mining profile and saves Windows launch options inline", async () => {
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.relateSceneToProfile") return { success: true };
      if (channel === "game-launcher.save") return { success: true };
      if (channel === "game-launcher.launch") return { success: true };
      return original(channel, ...args);
    });

    await render();

    // Mining profile change.
    const profileSelect = container.querySelector<HTMLSelectElement>("#scene-mining-profile-scene-1")!;
    expect(profileSelect.value).toBe("VN");
    await act(async () => {
      profileSelect.value = "Default";
      profileSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.relateSceneToProfile", {
      sceneName: scene.name,
      profileName: "Default",
      createNew: false,
    });

    // Inline game launch editor.
    const editLaunchBtn = Array.from(container.querySelectorAll<HTMLButtonElement>(".automation-launch-summary__actions button"))
      .find((btn) => btn.textContent?.includes("Launch options"))!;
    await act(async () => editLaunchBtn.click());

    const exeInput = container.querySelector<HTMLInputElement>("#auto-launch-exe-scene-1")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(exeInput, "C:\\Games\\Demo\\demo.exe");
      exeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveLaunchBtn = container.querySelector<HTMLButtonElement>('.automation-launch-form button[type="submit"]')!;
    await act(async () => saveLaunchBtn.click());
    expect(invokeMock).toHaveBeenCalledWith(
      "game-launcher.save",
      scene.id,
      expect.objectContaining({ executablePath: "C:\\Games\\Demo\\demo.exe" }),
    );
    // Launch badge updates in the left master list immediately.
    expect(container.querySelector('[data-automation-scene-id="scene-1"]')?.textContent).toContain("Launch");
  });

  it.each([
    ["settings.getSceneLaunchProfile", "#automation-view-games", "#scene-launch-overlay-scene-1"],
    ["settings.getGameSettings", "#automation-view-shared", "#force-manual-ocr-all-profiles"],
    ["settings.getSettings", "#automation-view-shared", "#automation-overlay-start-mode"],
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
        if (writes.length === 1) return new Promise((resolve) => { finish = resolve; });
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
    await act(async () => emit("obs.sceneChanged", { id: "two", name: "Next" }));
    await act(async () => reject(new Error("old game save failed")));
    expect(container.querySelector(".automation-detail-identity h2")?.textContent).toBe("Next");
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

  it("allows blank attach delay drafts and clamps to 60 seconds on blur", async () => {
    await render();
    const delay = container.querySelector<HTMLInputElement>("#scene-launch-delay-scene-1")!;
    expect(delay.max).toBe("60");
    await act(async () => {
      delay.focus();
      delay.value = "";
      delay.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(delay.value).toBe("");
    await act(async () => {
      delay.value = "120";
      delay.blur();
    });
    expect(delay.value).toBe("60");
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene, launchDelaySeconds: 60 });
  });

  it("preserves per-game overlay choice when global overlay startup is enabled and re-enables when set back to manual", async () => {
    runOverlayOnStartup = true;
    const toggle = await render();
    expect(toggle.disabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(toggle.dataset.tip).toContain("Manually or per game");
    expect(container.querySelector("[title]")).toBeNull();
    await act(async () => toggle.click());
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());

    // Shortcut to Global rules is visible when managed globally.
    const shortcut = container.querySelector<HTMLButtonElement>(".automation-overlay button")!;
    await act(async () => shortcut.click());
    expect(container.querySelector<HTMLSelectElement>("#automation-overlay-start-mode")?.closest("[hidden]")).toBeNull();

    await render(false);
    runOverlayOnStartup = false;
    runOverlayWithActiveGame = false;
    const reopened = await render();
    expect(reopened.disabled).toBe(false);
    expect(reopened.checked).toBe(true);
    await act(async () => reopened.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({
      scene,
      launchOverlay: false,
    }));
  });

  it("keeps a pending scene profile load when polling returns the same scene", async () => {
    const original = invokeMock.getMockImplementation()!;
    let finish!: (profile: unknown) => void;
    invokeMock.mockImplementation((channel: string) => {
      if (channel === "settings.getSceneLaunchProfile") return new Promise((resolve) => { finish = resolve; });
      return original(channel);
    });
    await render();
    const resolveOriginal = finish;
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    await act(async () => { resolveOriginal({ launchOverlay: true }); });
    expect(container.querySelector<HTMLInputElement>("#scene-launch-overlay-scene-1")?.checked).toBe(true);
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "settings.getSceneLaunchProfile")).toHaveLength(1);
  });

  it("edits native window match priority when switching active or inspected games without calling switchScene", async () => {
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
    await act(async () => {
      emit("obs.sceneChanged", { id: "trails", name: "Trails" });
    });
    const select = container.querySelector<HTMLSelectElement>("#native-window-match")!;
    expect(select.closest("[hidden]")).toBeNull();
    expect([...select.options].map((o) => o.value)).toEqual(["title", "executable", "class"]);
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

  it("discards late script matches when switching games and applies only the explicitly picked path", async () => {
    const other = { id: "scene-2", name: "Persona 5 Royal" };
    const original = invokeMock.getMockImplementation()!;
    const saved = "C:/scripts/PC_Saved.js";
    const match = "C:/scripts/PC_Persona_5_Royal.js";
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    let first = true;
    invokeMock.mockImplementation(async (channel: string, payload: unknown) => {
      if (channel === "obs.getScenes") return [scene, other];
      if (channel === "settings.getSceneLaunchProfile") return { textHookMode: "agent", agentScriptPath: saved };
      if (channel === "settings.listAgentScripts") {
        if (!first) return { scripts: [saved, match] };
        first = false;
        return pending;
      }
      return original(channel, payload);
    });
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>("#scene-agent-script-scene-1 + button")!.click());
    await act(async () => { emit("obs.sceneChanged", other); });
    await act(async () => { finish({ scripts: ["C:/scripts/PC_Old_Game.js"] }); });
    expect(container.querySelector(".agent-script-search-dialog")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>("#scene-agent-script-scene-2 + button")!.click());
    const dialog = container.querySelector<HTMLDialogElement>(".agent-script-search-dialog")!;
    expect(dialog.querySelector('[aria-pressed="true"]')?.textContent).toContain("Saved");
    const option = dialog.querySelector<HTMLButtonElement>("[data-recommended]")!;
    expect(option.textContent).toContain(other.name);
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    await act(async () => option.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene: other, agentScriptPath: match });
  });

  it("keeps legacy fallback edits isolated per scene when switching games", async () => {
    const otherScene = { id: "scene-2", name: "Other game" };
    const original = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload: any) => {
      if (channel === "obs.getScenes") return [scene, otherScene];
      if (channel === "settings.getSceneLaunchProfile") {
        return {
          textHookMode: payload.id === scene.id ? "agent" : "none",
          agentScriptPath: payload.id === scene.id ? "C:/scripts/game.js" : "",
        };
      }
      return original(channel, payload);
    });
    await render();
    expect(container.querySelector<HTMLInputElement>("#scene-agent-script-scene-1")?.value).toBe("C:/scripts/game.js");
    await act(async () => {
      emit("obs.sceneChanged", otherScene);
    });
    expect(container.querySelector("#scene-agent-script-scene-1")).toBeNull();
    const autoOcr = container.querySelectorAll<HTMLInputElement>('input[name="ocr-mode-scene-2"]')[1];
    await act(async () => autoOcr.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
      scene: otherScene,
      ocrMode: "auto",
    });
  });
});
