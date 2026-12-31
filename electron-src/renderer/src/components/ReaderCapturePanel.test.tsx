// @vitest-environment jsdom

import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../i18n";
import { ReaderCapturePanel, type ReaderCaptureDraft } from "./ReaderCapturePanel";

const invokeMock = vi.fn();
const sendMock = vi.fn();
const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function emitIpc(channel: string, ...args: unknown[]) {
  for (const listener of ipcListeners.get(channel) ?? []) {
    listener({}, ...args);
  }
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const button =
    buttons.find((candidate) => candidate.textContent?.trim() === text) ??
    buttons.find((candidate) => candidate.textContent?.includes(text));
  expect(button, `Expected a button containing "${text}"`).toBeInstanceOf(HTMLButtonElement);
  return button as HTMLButtonElement;
}

async function clickButton(container: HTMLElement, text: string) {
  await act(async () => {
    findButton(container, text).click();
    await flushAsyncWork();
  });
}

const exampleScene = { id: "scene-1", name: "Example Game" };

function mockSceneContext(responses: Record<string, unknown> = {}) {
  invokeMock.mockImplementation(async (channel: string) => {
    if (channel in responses) return responses[channel];
    if (channel === "obs.getActiveScene") return exampleScene;
    if (channel === "texthook.getActiveCapture") {
      return { sceneName: exampleScene.name, sceneId: exampleScene.id, exeName: "ExampleGame.exe" };
    }
    if (channel === "texthook.getStatus") return { running: false };
    if (channel === "texthook.listHooks") return { hooks: [], selectedHookId: null };
    if (channel === "settings.listGSMProfiles") return { profiles: ["Default"] };
    if (channel === "settings.saveSceneLaunchProfile" || channel === "texthook.saveProfile") {
      return { success: true };
    }
    return null;
  });
}

describe("ReaderCapturePanel", () => {
  let container: HTMLDivElement;
  let root: Root;

  async function setStartupMode(value: "none" | "manual" | "auto") {
    const mode = container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")!;
    await act(async () => {
      mode.value = value;
      mode.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  async function renderPanel(onClose = vi.fn(), onNavigateTab?: (tab: "ocr" | "textprocessing", page?: "excluded") => void) {
    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel initialScene={exampleScene} onClose={onClose} onNavigateTab={onNavigateTab} />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });
    return onClose;
  }

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    invokeMock.mockReset();
    sendMock.mockReset();
    ipcListeners.clear();

    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: sendMock,
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          const listeners = ipcListeners.get(channel) ?? new Set();
          listeners.add(listener);
          ipcListeners.set(channel, listeners);
          return () => listeners.delete(listener);
        },
        once: () => {},
        removeListener: () => {},
        removeAllListeners: () => {},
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
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("shows the game capture switch when the preview snapshot has no capture mode", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "obs.getScenePreviewSnapshot") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          sourceName: "Example Game",
          captureMode: null,
          imageData: null,
        };
      }
      if (channel === "obs.getSceneCaptureMode") return "window_capture";
      if (channel === "obs.switchSceneCaptureMode") return "game_capture";
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel
            initialScene={scene}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });

    const switchButton = Array.from(container.querySelectorAll("button")).find(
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

  it("opens on the screen preview with controls ready and without starting hook discovery", async () => {
    mockSceneContext();
    await renderPanel();
    expect(container.querySelector("[data-capture-method][aria-pressed=true]")?.textContent).toContain("OCR");
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.getStatus");
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.listHooks");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.listAgentScripts", expect.anything());
    expect(document.activeElement).toBe(container.querySelector("aside#reader-capture"));
    expect(container.querySelector("dialog")).toBeNull();
    expect(findButton(container, "Scan once").disabled).toBe(false);
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it("omits unsupported hook controls and preserves external launch settings on macOS", async () => {
    vi.stubGlobal("gsmEnv", { platform: "darwin" });
    try {
      mockSceneContext({
        "settings.getSceneLaunchProfile": {
          textHookMode: "agent", agentScriptPath: "saved.js", ocrMode: "none", launchDelaySeconds: 7,
        },
      });
      await renderPanel();
      expect(container.querySelectorAll("[data-capture-method]")).toHaveLength(0);
      expect(container.textContent).not.toMatch(/Texthook|text hook|Executable/i);
      expect(findButton(container, "Scan once").disabled).toBe(false);
      await setStartupMode("manual");
      await clickButton(container, "Save for this game");
      expect(invokeMock.mock.calls.some(([name]) => String(name).startsWith("texthook."))).toBe(false);
      expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene: exampleScene, ocrMode: "manual" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("only handles Escape within the capture panel and leaves the reader usable", async () => {
    mockSceneContext();
    const onClose = await renderPanel();
    const panel = container.querySelector("aside#reader-capture")!;
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it("lets readers switch capture methods freely and save from any method", async () => {
    mockSceneContext();
    const onClose = await renderPanel();
    await setStartupMode("auto");
    const methods = Array.from(container.querySelectorAll("[data-capture-method]"));
    expect(methods.map(button => button.textContent)).toEqual(["Read screen (OCR)", "Texthook", "Agent"]);
    await clickButton(container, "Texthook");
    expect(findButton(container, "Start hook engine").disabled).toBe(false);
    expect(invokeMock).not.toHaveBeenCalledWith("settings.listAgentScripts", expect.anything());
    await clickButton(container, "Agent");
    expect(findButton(container, "Search scripts").disabled).toBe(false);
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.start", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    await clickButton(container, "Save for this game");
    expect(onClose).toHaveBeenCalledOnce();
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({ scene: exampleScene }));
  });

  it("opens manual Agent script search and selects a script from the dialog", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "settings.resolveAgentScriptForScene") {
        return {
          status: "success",
          path: "C:\\Agent\\data\\scripts\\PC_Steam_9-nine.js",
          candidates: [
            { path: "C:\\Agent\\data\\scripts\\PC_Steam_9-nine.js", score: 0.1 },
          ],
        };
      }
      if (channel === "settings.listAgentScripts") {
        return {
          scripts: [
            "C:\\Agent\\data\\scripts\\PC_Steam_9-nine.js",
            "C:\\Agent\\data\\scripts\\PC_Steam_Nier_Replicant.js",
          ],
        };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel
            initialScene={scene}
            onClose={() => {}}
          />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });

    await clickButton(container, "Agent");

    const searchButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Search scripts",
    );
    expect(searchButton).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (searchButton as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      ".agent-script-search-dialog input[type='search']",
    );
    expect(searchInput).toBeInstanceOf(HTMLInputElement);
    expect(document.activeElement).toBe(searchInput);
    expect(searchInput?.value).toBe("");
    expect(container.querySelectorAll(".agent-script-search-option")).toHaveLength(2);

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(searchInput, "Nier");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
      await flushAsyncWork();
    });

    const nierOption = Array.from(container.querySelectorAll(".agent-script-search-option")).find(
      (button) => button.textContent?.includes("Nier Replicant"),
    );
    expect(nierOption).toBeInstanceOf(HTMLButtonElement);

    await act(async () => {
      (nierOption as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(container.querySelector(".agent-script-search-dialog")).toBeNull();
    expect(container.textContent).toContain("Nier Replicant");
    expect(container.querySelector(".capture-agent-choice")?.textContent).toContain("Selected");
    expect(container.querySelector(".capture-agent")?.textContent).not.toContain("Use this script");
    expect(container.querySelector(".capture-startup-hook")).not.toBeNull();
  });

  it("saves Agent as an integrated text-hook profile without enabling the external launcher", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "settings.resolveAgentScriptForScene") {
        return { status: "success", path: scriptPath, reason: "matched_exact_name", candidates: [{ path: scriptPath, score: 0 }] };
      }
      if (channel === "settings.listAgentScripts") return { scripts: [scriptPath] };
      if (channel === "settings.listGSMProfiles") return { profiles: ["Default"] };
      if (channel === "texthook.saveProfile") return { success: true };
      if (channel === "settings.saveSceneLaunchProfile") return { success: true };
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel initialScene={scene} onClose={() => {}} />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });
    await clickButton(container, "Agent");
    await clickButton(container, "Use this script");
    await clickButton(container, "Save for this game");

    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
      scene,
      textHookMode: "none",
      agentScriptPath: "",
    });
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      exeName: "ExampleGame.exe",
      sceneId: scene.id,
      engine: "agent",
      autoHook: true,
      flushDelayMs: 100,
      copyToClipboard: false,
      hookId: null,
      hookFunction: null,
      manualHookCode: null,
      agentScriptPath: scriptPath,
    }));
  });

  it("saves a Luna hook with the same scene-scoped profile fields as the Text Hook tab", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    const hook = {
      id: "hook-7",
      function: "Dialogue (123:456)",
      preview: "こんにちは",
      samples: ["こんにちは"],
    };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "texthook.getStatus") {
        return {
          running: true,
          engine: "luna",
          arch: "x64",
          pid: 123,
          exeName: "ExampleGame.exe",
          selectedHookId: hook.id,
          hookCount: 1,
        };
      }
      if (channel === "texthook.listHooks") {
        return { hooks: [hook], selectedHookId: hook.id };
      }
      if (channel === "settings.listGSMProfiles") return { profiles: ["Default"] };
      if (channel === "texthook.saveProfile") return { success: true };
      if (channel === "settings.saveSceneLaunchProfile") return { success: true };
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel initialScene={scene} onClose={() => {}} />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });
    await clickButton(container, "Texthook");
    await clickButton(container, "Use selected hook");
    await clickButton(container, "Save for this game");

    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      exeName: "ExampleGame.exe",
      sceneId: scene.id,
      engine: "luna",
      autoHook: true,
      flushDelayMs: 100,
      copyToClipboard: false,
      hookId: hook.id,
      hookFunction: hook.function,
      manualHookCode: null,
      agentScriptPath: null,
    }));
  });

  it("runs one OCR scan after area selection and previews the captured text", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-preview") return {sceneId:scene.id,sceneName:scene.name,sourceName:"Capture",
        width:800,height:400,imageData:"data:image/jpeg;base64,YQ==",boxes:[]};
      if (channel === "ocr.preview-layout") return {rects:[],revision:"1",help:false};
      if (channel === "ocr.apply-preview-layout") return {revision:"2",config:{}};

      if (channel === "obs.getActiveScene") return scene;
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "ocr.get-running-state") {
        return { isRunning: false, mode: "none", source: null };
      }
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel initialScene={scene} onClose={() => {}} />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });
    await clickButton(container, "Read screen (OCR)");
    await clickButton(container, "Select OCR area");

    expect(container.querySelector("dialog .ocr-selector")).not.toBeNull();
    const autoRefresh = [...container.querySelectorAll("dialog button")].find(button => button.textContent?.includes("Auto-Refresh"));
    expect(autoRefresh?.getAttribute("aria-pressed")).toBe("false");
    await clickButton(container, "Save areas");
    vi.unstubAllGlobals();
    expect(sendMock).toHaveBeenCalledWith("ocr.start-ocr-ss-only");

    await act(async () => {
      emitIpc("ocr-ipc-started");
      await flushAsyncWork();
    });
    expect(sendMock).toHaveBeenCalledWith("ocr.manual-ocr");

    await act(async () => {
      emitIpc("ocr-ipc-message", {
        event: "ocr_result",
        data: { text: "最初の会話サンプル" },
      });
      await flushAsyncWork();
    });

    expect(container.querySelector(".capture-wizard-ocr-sample")?.textContent).toBe(
      "最初の会話サンプル",
    );
    expect(container.textContent).not.toContain("Smaller areas avoid menus");
  });

  it("starts, resumes and stops live OCR without writing startup preferences or leaving the reader", async () => {
    const state = { isRunning: false, mode: "none" };
    mockSceneContext({ "ocr.get-running-state": state });
    const onClose = await renderPanel();
    await clickButton(container, "Start Auto OCR");
    expect(sendMock).toHaveBeenCalledWith("ocr.start-ocr");
    state.isRunning = true;
    state.mode = "auto";
    await act(async () => { emitIpc("ocr-ipc-started"); });
    await clickButton(container, "Pause OCR");
    expect(sendMock).toHaveBeenCalledWith("ocr.toggle-pause");
    await act(async () => { emitIpc("ocr-ipc-paused"); });
    expect(findButton(container, "Scan once").disabled).toBe(true);
    await clickButton(container, "Resume OCR");
    expect(sendMock).toHaveBeenCalledWith("ocr.toggle-pause");
    await act(async () => { emitIpc("ocr-ipc-unpaused"); });
    await clickButton(container, "Stop OCR");
    expect(sendMock).toHaveBeenCalledWith("ocr.kill-ocr");
    await act(async () => { emitIpc("ocr-ipc-stopped"); });
    expect(findButton(container, "Start Auto OCR").disabled).toBe(false);
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("none");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("reuses the existing manual engine, displays one sample and allows retry on error", async () => {
    mockSceneContext({ "ocr.get-running-state": { isRunning: true, mode: "ss-only" } });
    await renderPanel();
    await clickButton(container, "Scan once");
    expect(sendMock).not.toHaveBeenCalledWith("ocr.start-ocr-ss-only");
    expect(sendMock).toHaveBeenCalledWith("ocr.manual-ocr");
    await act(async () => { emitIpc("ocr-ipc-error"); });
    expect(container.textContent).toContain("OCR didn’t respond");
    await clickButton(container, "Scan once");
    await act(async () => {
      emitIpc("ocr-ipc-message", { event: "ocr_result", data: { sentence: "First result" } });
      emitIpc("ocr-ipc-message", { event: "ocr_result", data: { text: "Another result" } });
    });
    expect(container.querySelector(".capture-wizard-ocr-sample")?.textContent).toBe("First result");
    await clickButton(container, "Start Auto OCR");
    expect(sendMock).toHaveBeenCalledWith("ocr.start-ocr");
  });

  it("explains an excluded scan and lets the user restore this game’s exact sentence in place", async () => {
    mockSceneContext({
      "ocr.get-running-state": { isRunning: true, mode: "auto" },
      "textprocess.exclusions.remove": { success: true },
    });
    const navigate = vi.fn();
    await renderPanel(vi.fn(), navigate);
    await clickButton(container, "Scan once");
    await act(async () => { emitIpc("ocr-ipc-message", {
      event: "ocr_result", data: { text: "   こんばんは   ", excluded: true },
    }); });
    expect(container.textContent).toContain("Sentence excluded for this game");
    await clickButton(container, "Excluded sentences");
    expect(navigate).toHaveBeenCalledWith("textprocessing", "excluded");
    await clickButton(container, "Remove sentence exclusion");
    expect(invokeMock).toHaveBeenCalledWith("textprocess.exclusions.remove", { game: exampleScene.name, text: "こんばんは" });
    expect(container.textContent).toContain("Sentence exclusion removed for Example Game");
  });

  it.each(["Scan once", "Start Auto OCR", "Start hook engine", "Save for this game"])("blocks %s if the target changed", async (command) => {
    mockSceneContext();
    const onClose = await renderPanel();
    if (command === "Start hook engine") await clickButton(container, "Texthook");
    if (command === "Save for this game") await setStartupMode("auto");
    mockSceneContext({ "obs.getActiveScene": { id: "other", name: "Other game" } });
    await clickButton(container, command);
    expect(container.textContent).toContain("The active game changed");
    expect(sendMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.start", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(onClose).not.toHaveBeenCalled();
  });

  it("allows a live OCR test when saved settings are unavailable without overwriting the profile", async () => {
    mockSceneContext();
    const defaults = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "texthook.getActiveCapture") throw new Error("unavailable");
      return defaults(channel);
    });
    await renderPanel();
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.disabled).toBe(true);
    await clickButton(container, "Scan once");
    expect(sendMock).toHaveBeenCalledWith("ocr.start-ocr-ss-only");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it("saves the selected automatic OCR startup mode for the game", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "texthook.getActiveCapture") {
        return {
          sceneName: scene.name,
          sceneId: scene.id,
          exeName: "ExampleGame.exe",
        };
      }
      if (channel === "settings.listGSMProfiles") return { profiles: ["Default"] };
      if (channel === "settings.saveSceneLaunchProfile") return { success: true };
      return null;
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <ReaderCapturePanel initialScene={scene} onClose={() => {}} />
        </I18nProvider>,
      );
      await flushAsyncWork();
    });
    const mode = container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")!;
    expect(mode.value).toBe("none");
    await act(async () => {
      mode.value = "auto";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await clickButton(container, "Save for this game");

    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
      scene,
      ocrMode: "auto",
    });
  });

  it("offers only a strong Agent recommendation inside the Agent panel", async () => {
    const recommendedPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    const unrelatedPath = "C:\\Agent\\data\\scripts\\PC_Steam_Unrelated_Adventure.js";
    mockSceneContext({
      "settings.resolveAgentScriptForScene": {
        status: "success",
        path: recommendedPath,
        reason: "matched_exact_name",
        candidates: [
          { path: recommendedPath, score: 0 },
          { path: unrelatedPath, score: 0.8 },
        ],
      },
      "settings.listAgentScripts": { scripts: [recommendedPath, unrelatedPath] },
    });
    await renderPanel();
    await clickButton(container, "Texthook");

    expect(container.textContent).toContain("Luna");
    expect(container.textContent).toContain("Textractor");
    expect(container.textContent).toMatch(/visual novels/i);
    expect(invokeMock).not.toHaveBeenCalledWith("settings.listAgentScripts", expect.anything());
    await clickButton(container, "Agent");
    expect(container.textContent).toContain("Example Game");
    expect(container.textContent).not.toContain("Unrelated Adventure");
    expect(findButton(container, "Use this script")).toBeInstanceOf(HTMLButtonElement);
  });

  it("uses the captured title to recommend the right installment before search, without starting or saving it", async () => {
    const script = "C:\\scripts\\PC_Steam_Unreal_Dragon.Quest.XI.S_Echoes.of.an.Elusive.Age.js";
    const title = "DRAGON QUEST XI S: Echoes of an Elusive Age";
    mockSceneContext({
      "settings.listAgentScripts": {
        scripts: ["C:\\scripts\\NS_01003E601E324000_Dragon_Quest_III.js", script],
        names: { [script]: title },
      },
      "settings.resolveAgentScriptForScene": { windowTitle: "DRAGON QUEST XI S", isSwitchTarget: false },
    });
    await renderPanel();
    await clickButton(container, "Agent");
    const card = container.querySelector(".capture-agent-choice")!;
    expect(card.textContent).toContain("Recommended");
    expect(card.textContent).toContain(title);
    expect(card.textContent).toContain("Matches the window title");
    expect(card.textContent).not.toContain("C:\\");
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith("settings.resolveAgentScriptForScene", {
      scene: exampleScene, contextOnly: true,
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.listAgentScripts", expect.objectContaining({ includeNames: true }));
    await clickButton(container, "Search scripts");
    expect(container.querySelector(".script-search-featured button")?.textContent).toContain(title);
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "settings.listAgentScripts")).toHaveLength(1);
    const search = container.querySelector<HTMLInputElement>("dialog input[type=search]")!;
    await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(container.querySelector("dialog")).toBeNull();
    expect(container.querySelector(".capture-startup-hook")?.textContent).toContain(title);
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.start", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    await clickButton(container, "Save for this game");
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({ agentScriptPath: script }));
  });

  it("offers tied versions as separate choices and never commits one on its own", async () => {
    mockSceneContext({
      "settings.resolveAgentScriptForScene": { windowTitle: "Persona 3" },
      "settings.listAgentScripts": {
        scripts: ["PC_Persona_3_Portable.js", "PC_Persona_3_Reload.js", "NS_Persona_3_Portable.js"],
      },
    });
    await renderPanel();
    await clickButton(container, "Agent");
    expect(container.querySelector(".capture-agent-choice")).toBeNull();
    expect(container.querySelector(".capture-agent-suggestions")?.textContent).toContain("Possible matches");
    expect(container.querySelectorAll(".capture-agent-suggestions button")).toHaveLength(2);
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    await clickButton(container, "Persona 3 Reload");
    expect(container.querySelector(".capture-startup-hook")?.textContent).toContain("Persona 3 Reload");
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.start", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
  });

  it("reuses an in-flight lookup and lets users filter, navigate and inspect paths across the whole library", async () => {
    let finish!: (value: { scripts: string[] }) => void;
    mockSceneContext({
      "settings.listAgentScripts": new Promise(resolve => { finish = resolve; }),
    });
    await renderPanel();
    await clickButton(container, "Agent");
    await clickButton(container, "Search scripts");
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "settings.listAgentScripts")).toHaveLength(1);
    const path = "C:\\long path\\NS_01000AE01954A000_Unicorn_Overlord.js";
    await act(async () => {
      finish({ scripts: [path, ...Array.from({ length: 105 }, (_, i) => "PC_Steam_Adventure_" + i + ".js")] });
    });
    const dialog = container.querySelector<HTMLDialogElement>(".agent-script-search-dialog")!;
    const rows = () => dialog.querySelectorAll<HTMLButtonElement>(".agent-script-search-option");
    const search = dialog.querySelector<HTMLInputElement>("input[type=search]")!;
    const platform = dialog.querySelector("select")!;
    const press = (key: string, isComposing = false) => act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, isComposing }));
    });
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.activeElement).toBe(search);
    expect(rows()).toHaveLength(106);
    expect(dialog.textContent).not.toContain(path);
    await press("Enter");
    expect(dialog.open).toBe(true);
    await press("ArrowDown");
    expect(document.activeElement).toBe(rows()[0]);
    await press("End");
    expect(document.activeElement).toBe(rows()[105]);
    await press("Home");
    await press("ArrowUp");
    expect(document.activeElement).toBe(search);
    await act(async () => {
      platform.value = "Switch";
      platform.dispatchEvent(new Event("change", { bubbles: true }));
      dialog.querySelector<HTMLInputElement>("input[type=checkbox]")!.click();
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain(path);
    expect(dialog.querySelector("[role=status]")?.textContent).toBe("Showing 1 of 106");
    await type("adventure");
    expect(rows()).toHaveLength(0);
    await clickButton(dialog, "Clear filters");
    expect(rows()).toHaveLength(106);
    expect(document.activeElement).toBe(search);
    await type("01000ae");
    await press("Enter", true);
    expect(dialog.open).toBe(true);
    await press("Enter");
    expect(container.querySelector(".capture-agent-choice")?.textContent).toContain("Unicorn Overlord");
  });

  it("clears an empty-library error when a retry succeeds", async () => {
    mockSceneContext({ "settings.listAgentScripts": { scripts: [] } });
    await renderPanel();
    await clickButton(container, "Agent");
    expect(container.querySelector(".capture-agent [role=alert]")?.textContent).toContain("No Agent scripts");
    mockSceneContext({ "settings.listAgentScripts": { scripts: ["PC_Example_Game.js"] } });
    await clickButton(container, "Search scripts");
    expect(container.querySelector(".capture-agent [role=alert]")).toBeNull();
    expect(container.querySelector(".agent-script-search-option")?.textContent).toContain("Example Game");
  });

  it("does not promote a weak resolved Agent script into a recommendation", async () => {
    const unrelatedPath = "C:\\Agent\\data\\scripts\\PC_Steam_Unrelated_Adventure.js";
    mockSceneContext({
      "settings.resolveAgentScriptForScene": {
        status: "success",
        path: unrelatedPath,
        reason: "matched_fuzzy_name",
        candidates: [{ path: unrelatedPath, reason: "matched_fuzzy_name", score: 0.65 }],
      },
      "settings.listAgentScripts": { scripts: [unrelatedPath] },
    });
    await renderPanel();
    await clickButton(container, "Agent");

    expect(container.textContent).not.toContain("Unrelated Adventure");
    expect(Array.from(container.querySelectorAll("button")).some(
      (button) => button.textContent === "Use this script",
    )).toBe(false);
    await clickButton(container, "Search scripts");
    expect(container.querySelector(".agent-script-search-option")?.textContent).toContain("Unrelated Adventure");
  });

  it("starts manual Agent search with all scripts ranked using capture context", async () => {
    const matchingPath = "C:\\Agent\\data\\scripts\\PC_Steam_Nier_Replicant.js";
    const unrelatedPath = "C:\\Agent\\data\\scripts\\PC_Steam_9-nine.js";
    mockSceneContext({
      "settings.resolveAgentScriptForScene": {
        status: "no_match",
        windowTitle: "NieR Replicant",
        processName: "NieRReplicant.exe",
        candidates: [],
      },
      "settings.listAgentScripts": { scripts: [unrelatedPath, matchingPath] },
    });
    await renderPanel();
    await clickButton(container, "Agent");
    await clickButton(container, "Search scripts");

    expect(container.querySelector<HTMLInputElement>(".agent-script-search-dialog input[type='search']")?.value).toBe("");
    const options = container.querySelectorAll(".agent-script-search-option");
    expect(options).toHaveLength(2);
    expect(options[0].textContent).toContain("Nier Replicant");
    expect(options[1].textContent).toContain("9-nine");
  });

  it("surfaces engine start errors and lets users retry and stop in the reader", async () => {
    let running = false;
    let startCount = 0;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return exampleScene;
      if (channel === "texthook.getActiveCapture") {
        return { sceneName: exampleScene.name, sceneId: exampleScene.id, exeName: "ExampleGame.exe" };
      }
      if (channel === "texthook.getStatus") {
        return running
          ? { running: true, engine: "luna", exeName: "ExampleGame.exe", pid: 123, arch: "x64", selectedHookId: null, hookCount: 0 }
          : { running: false };
      }
      if (channel === "texthook.listHooks") return { hooks: [], selectedHookId: null };
      if (channel === "texthook.start") {
        startCount += 1;
        if (startCount === 1) throw new Error("Game process could not be opened");
        running = true;
        return { success: true };
      }
      if (channel === "texthook.stop") {
        running = false;
        return { success: true };
      }
      return null;
    });
    await renderPanel();
    await clickButton(container, "Texthook");
    await clickButton(container, "Start hook engine");
    expect(container.textContent).toMatch(/Game process could not be opened|Failed to start/i);
    expect(findButton(container, "Start hook engine").disabled).toBe(false);

    await clickButton(container, "Start hook engine");
    expect(invokeMock).toHaveBeenCalledWith("texthook.start", expect.objectContaining({
      engine: "luna", exeName: "ExampleGame.exe",
    }));
    await clickButton(container, "Stop engine");
    expect(invokeMock).toHaveBeenCalledWith("texthook.stop");
    expect(findButton(container, "Start hook engine").disabled).toBe(false);
  });

  it("only offers to save startup edits, and discarding leaves live capture alone", async () => {
    mockSceneContext();
    const onClose = await renderPanel();
    await setStartupMode("auto");
    expect(findButton(container, "Save for this game").disabled).toBe(false);
    await setStartupMode("none");
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    await setStartupMode("manual");
    await clickButton(container, "Discard changes");
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("none");
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    expect(sendMock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(["same", "activity", "window", "profile"])("restores a startup draft only for the same window and setup (%s)", async change => {
    const hook = { engine: "luna", autoHook: false, lastUsed: 50 };
    mockSceneContext(change === "activity" ? { "texthook.getProfile": hook } : {});
    const onClose = vi.fn();
    let draft: ReaderCaptureDraft | undefined;
    const remember = vi.fn((sceneId: string, next: ReaderCaptureDraft | null) => {
      expect(sceneId).toBe(exampleScene.id);
      draft = next ?? undefined;
    });
    const open = async () => {
      await act(async () => {
        root.render(<I18nProvider>
          <ReaderCapturePanel initialScene={exampleScene} onClose={onClose} draft={draft} onDraftChange={remember} />
        </I18nProvider>);
        await flushAsyncWork();
      });
    };
    await open();
    await setStartupMode("auto");
    await clickButton(container, "Texthook");
    await act(async () => container.querySelector<HTMLButtonElement>(".reader-companion-header button")!.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(draft).toMatchObject({ method: "hook", choices: { ocrMode: "auto" } });
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    await act(async () => root.render(null));
    if (change === "activity") mockSceneContext({ "texthook.getProfile": { ...hook, lastUsed: 100 } });
    if (change === "window") mockSceneContext({
      "texthook.getActiveCapture": { sceneId: exampleScene.id, sceneName: exampleScene.name, exeName: "New.exe" },
    });
    if (change === "profile") mockSceneContext({
      "settings.getSceneLaunchProfile": { ocrMode: "manual", textHookMode: "none", launchOverlay: false },
    });
    await open();
    if (change === "same" || change === "activity") {
      expect(container.querySelector('[aria-pressed="true"][data-capture-method]')?.textContent).toBe("Texthook");
      await clickButton(container, "Read screen (OCR)");
      expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("auto");
      await clickButton(container, "Save for this game");
      expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({ ocrMode: "auto" }));
    } else {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("The game window or saved setup changed");
      expect(container.querySelector(".capture-panel-footer")).toBeNull();
      expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe(change === "profile" ? "manual" : "none");
      expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    }
    expect(draft).toBeUndefined();
  });

  it("keeps the panel open when saving fails and closes after a successful retry", async () => {
    const onClose = vi.fn();
    mockSceneContext({ "settings.saveSceneLaunchProfile": { success: false, error: "Save unavailable" } });
    await renderPanel(onClose);
    await setStartupMode("auto");
    await clickButton(container, "Save for this game");

    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toMatch(/Failed to save setup|Save unavailable/);
    expect(findButton(container, "Save for this game").disabled).toBe(false);

    mockSceneContext();
    await clickButton(container, "Save for this game");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("loads an existing setup on open and preserves advanced settings when navigating and saving", async () => {
    const savedScriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Saved_Adventure.js";
    const savedHookProfile = {
      exeName: "ExampleGame.exe",
      sceneId: exampleScene.id,
      engine: "agent",
      autoHook: false,
      flushDelayMs: 375,
      copyToClipboard: true,
      hookId: null,
      hookFunction: null,
      manualHookCode: null,
      agentScriptPath: savedScriptPath,
      agentDetached: false,
    };
    mockSceneContext({
      "texthook.getProfile": savedHookProfile,
      "settings.getSceneLaunchProfile": {
        textHookMode: "none", ocrMode: "manual", launchOverlay: true, launchDelaySeconds: 8,
      },
      "settings.listAgentScripts": { scripts: ["C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js"] },
    });
    await renderPanel();
    expect(invokeMock).toHaveBeenCalledWith("texthook.getProfile", {
      exeName: "ExampleGame.exe", sceneId: exampleScene.id,
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.getSceneLaunchProfile", exampleScene);

    await clickButton(container, "Agent");
    expect(container.textContent).toContain("Saved Adventure");
    await clickButton(container, "Read screen (OCR)");
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("manual");
    expect(container.querySelector(".capture-startup-hook")?.textContent).toContain("Agent script");
    await setStartupMode("auto");
    await clickButton(container, "Save for this game");

    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene: exampleScene, ocrMode: "auto" });
  });

  it("keeps a saved Luna hook and manual code when the runtime is stopped", async () => {
    const savedHookProfile = {
      exeName: "ExampleGame.exe",
      sceneId: exampleScene.id,
      engine: "luna",
      autoHook: true,
      flushDelayMs: 240,
      copyToClipboard: true,
      hookId: "saved-hook",
      hookFunction: "Saved dialogue hook",
      manualHookCode: "/HSN4@1234:ExampleGame.exe",
      agentScriptPath: null,
    };
    mockSceneContext({ "texthook.getProfile": savedHookProfile });
    await renderPanel();
    await clickButton(container, "Texthook");
    await clickButton(container, "Read screen (OCR)");
    await setStartupMode("manual");
    await clickButton(container, "Save for this game");

    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene: exampleScene, ocrMode: "manual" });
  });

  it("disables the saved text hook only when explicitly switching to OCR", async () => {
    const savedHookProfile = {
      exeName: "ExampleGame.exe",
      sceneId: exampleScene.id,
      engine: "luna",
      autoHook: true,
      flushDelayMs: 240,
      copyToClipboard: false,
      hookId: "saved-hook",
      hookFunction: "Saved dialogue hook",
      manualHookCode: null,
      agentScriptPath: null,
    };
    mockSceneContext({ "texthook.getProfile": savedHookProfile });
    await renderPanel();
    await clickButton(container, "Read screen (OCR)");

    expect(container.querySelector(".capture-startup-hook")).not.toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());

    await clickButton(container, "Use OCR instead");
    expect(container.querySelector(".capture-startup-hook")).toBeNull();
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("auto");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    await clickButton(container, "Save for this game");
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({ ocrMode: "auto" }));

    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", {
      exeName: savedHookProfile.exeName, sceneId: exampleScene.id, autoHook: false,
    });
  });

  it("only sends the changed auto-attach flag for a game with a saved hook", async () => {
    mockSceneContext({
      "texthook.getProfile": { sceneId: exampleScene.id, engine: "luna", hookId: "saved", autoHook: true, flushDelayMs: 225 },
    });
    await renderPanel();
    await act(async () => container.querySelector<HTMLInputElement>('.capture-startup-hook input')!.click());
    await clickButton(container, "Save for this game");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", {
      exeName: "ExampleGame.exe", sceneId: exampleScene.id, autoHook: false,
    });
  });

  it("preserves on-demand OCR and points out when two sources would start", async () => {
    mockSceneContext({
      "texthook.getProfile": { engine: "luna", autoHook: true, hookId: "saved-hook" },
      "settings.getSceneLaunchProfile": { ocrMode: "auto", textHookMode: "none" },
    });
    await renderPanel();
    expect(container.textContent).toContain("Auto OCR and a text hook will both start");
    await clickButton(container, "Read screen (OCR)");
    await setStartupMode("manual");
    expect(container.textContent).not.toContain("Auto OCR and a text hook will both start");
    await clickButton(container, "Use OCR instead");
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("manual");
    await clickButton(container, "Save for this game");
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene: exampleScene, ocrMode: "manual" });
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({ autoHook: false }));
  });

  it("keeps unsaved hook edits after a partial save and retries only the failed write", async () => {
    const initial = { textHookMode: "none", launchOverlay: false, ocrMode: "none" };
    mockSceneContext({
      "texthook.getProfile": { engine: "luna", autoHook: true, hookId: "saved-hook" },
      "settings.getSceneLaunchProfile": initial,
      "settings.saveSceneLaunchProfile": { success: true, profile: { ...initial, ocrMode: "auto" } },
      "texthook.saveProfile": { success: false },
    });
    const onClose = await renderPanel();
    await clickButton(container, "Read screen (OCR)");
    await clickButton(container, "Use OCR instead");
    await clickButton(container, "Save for this game");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Game startup settings saved");
    expect(onClose).not.toHaveBeenCalled();
    invokeMock.mockClear();
    mockSceneContext();
    await clickButton(container, "Save for this game");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({ autoHook: false }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps OCR as the startup choice after trying a new hook", async () => {
    const hook = { id: "new-hook", function: "Dialogue", preview: "会話です", samples: ["会話です"] };
    mockSceneContext({
      "texthook.getStatus": {
        running: true, engine: "textractor", exeName: "ExampleGame.exe", pid: 123, selectedHookId: null,
      },
      "texthook.listHooks": { hooks: [hook], selectedHookId: null },
      "texthook.selectHook": { success: true },
    });
    await renderPanel();
    await clickButton(container, "Texthook");
    await clickButton(container, hook.preview);
    await clickButton(container, "Read screen (OCR)");
    await clickButton(container, "Use OCR instead");
    await clickButton(container, "Save for this game");

    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", {
      exeName: "ExampleGame.exe", sceneId: exampleScene.id, engine: "textractor", autoHook: false,
    });
  });

  it("uses the running Agent script without misattributing its hook to Luna", async () => {
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    const hook = { id: "agent-hook", function: "Dialogue", preview: "会話", samples: ["会話"] };
    mockSceneContext({
      "texthook.getStatus": {
        running: true, engine: "agent", exeName: "ExampleGame.exe", pid: 123, arch: "x64",
        selectedHookId: hook.id, hookCount: 1, agentScriptPath: scriptPath,
      },
      "texthook.listHooks": { hooks: [hook], selectedHookId: hook.id },
    });
    await renderPanel();
    await clickButton(container, "Agent");
    expect(Array.from(container.querySelectorAll("button")).some(
      (button) => button.textContent === "Use selected hook",
    )).toBe(false);
    await clickButton(container, "Use this script");
    await clickButton(container, "Save for this game");

    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      engine: "agent", agentScriptPath: scriptPath,
    }));
  });

  it("does not accept a running hook belonging to a different game", async () => {
    const hook = { id: "other-game-hook", function: "Other game's dialogue", preview: "別のゲーム", samples: ["別のゲーム"] };
    mockSceneContext({
      "texthook.getStatus": {
        running: true, engine: "luna", exeName: "OtherGame.exe", pid: 456, arch: "x64",
        selectedHookId: hook.id, hookCount: 1,
      },
      "texthook.listHooks": { hooks: [hook], selectedHookId: hook.id },
    });
    await renderPanel();
    await clickButton(container, "Texthook");

    const useHook = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Use selected hook",
    );
    expect(useHook?.disabled ?? true).toBe(true);
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    await clickButton(container, "Read screen (OCR)");
    await setStartupMode("auto");
    await clickButton(container, "Save for this game");
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
  });

  it.each(["agent", "luna"] as const)("preserves OCR fallback when accepting the saved %s source again", async (engine) => {
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    const hook = { id: "saved-hook", function: "Dialogue", preview: "会話", samples: ["会話"] };
    mockSceneContext({
      "texthook.getProfile": {
        engine, autoHook: true, agentScriptPath: engine === "agent" ? scriptPath : null,
        hookId: engine === "luna" ? hook.id : null,
        hookFunction: engine === "luna" ? hook.function : null,
      },
      "settings.getSceneLaunchProfile": {
        textHookMode: "none", ocrMode: "manual", launchOverlay: false, launchDelaySeconds: 0,
      },
      "texthook.getStatus": {
        running: true, engine, exeName: "ExampleGame.exe", pid: 123, arch: "x64",
        selectedHookId: hook.id, hookCount: 1, agentScriptPath: scriptPath,
      },
      "texthook.listHooks": { hooks: [hook], selectedHookId: hook.id },
    });
    await renderPanel();
    await clickButton(container, engine === "agent" ? "Agent" : "Texthook");
    await clickButton(container, engine === "agent" ? "Use this script" : "Use selected hook");
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("manual");
    await clickButton(container, "Read screen (OCR)");
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.value).toBe("manual");
    await clickButton(container, "Save for this game");

    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({ engine, autoHook: true }));
  });

  it.each(["agent", "luna", "textractor"] as const)("preserves existing external %s automation with OCR when saving without a new source choice", async (engine) => {
    const sceneAutomation = {
      textHookMode: engine,
      ocrMode: "manual",
      launchOverlay: true,
      launchDelaySeconds: 6,
      agentScriptPath: engine === "agent" ? "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js" : "",
    };
    mockSceneContext({ "settings.getSceneLaunchProfile": sceneAutomation });
    await renderPanel();
    await setStartupMode("auto");
    await clickButton(container, "Save for this game");

    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
      scene: exampleScene, ocrMode: "auto",
    });
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
  });

  it("blocks saving if the active game changes while the reader is open", async () => {
    let currentScene = exampleScene;
    const nextScene = { id: "scene-2", name: "Another Game" };
    const oldScriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    invokeMock.mockImplementation(async (channel: string, payload?: { sceneId?: string }) => {
      if (channel === "obs.getActiveScene") return currentScene;
      if (channel === "texthook.getActiveCapture") {
        return { sceneName: currentScene.name, sceneId: currentScene.id, exeName: currentScene.id === exampleScene.id ? "ExampleGame.exe" : "AnotherGame.exe" };
      }
      if (channel === "texthook.getProfile" && payload?.sceneId === exampleScene.id) {
        return { engine: "agent", autoHook: true, agentScriptPath: oldScriptPath };
      }
      if (channel === "texthook.getStatus") return { running: false };
      if (channel === "texthook.listHooks") return { hooks: [], selectedHookId: null };
      if (channel === "settings.saveSceneLaunchProfile" || channel === "texthook.saveProfile") return { success: true };
      return null;
    });
    await renderPanel();
    await clickButton(container, "Agent");
    expect(container.querySelector(".capture-wizard-script")?.textContent).toContain("Example Game");
    await clickButton(container, "Read screen (OCR)");
    await setStartupMode("manual");
    currentScene = nextScene;
    await clickButton(container, "Refresh");
    expect(container.textContent).toContain("The active game changed");
    expect(findButton(container, "Save for this game").disabled).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
  });

  it.each(["settings.getSceneLaunchProfile", "texthook.getProfile"])("blocks saving after %s fails and reloads saved settings on refresh", async (failedChannel) => {
    let failedOnce = false;
    const savedHook = {
      engine: "luna", autoHook: true, flushDelayMs: 350, copyToClipboard: true,
      hookId: "saved-hook", hookFunction: "Saved dialogue", manualHookCode: null, agentScriptPath: null,
    };
    const savedAutomation = {
      textHookMode: "none", ocrMode: "manual", launchOverlay: true, launchDelaySeconds: 9,
    };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === failedChannel && !failedOnce) {
        failedOnce = true;
        throw new Error("Profile could not be read");
      }
      if (channel === "obs.getActiveScene") return exampleScene;
      if (channel === "texthook.getActiveCapture") {
        return { sceneName: exampleScene.name, sceneId: exampleScene.id, exeName: "ExampleGame.exe" };
      }
      if (channel === "settings.getSceneLaunchProfile") return savedAutomation;
      if (channel === "texthook.getProfile") return savedHook;
      if (channel === "texthook.getStatus") return { running: false };
      if (channel === "texthook.listHooks") return { hooks: [], selectedHookId: null };
      if (channel === "settings.saveSceneLaunchProfile" || channel === "texthook.saveProfile") return { success: true };
      return null;
    });
    const onClose = await renderPanel();
    expect(container.textContent).toContain("Couldn’t load capture settings.");
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    expect(container.querySelector<HTMLSelectElement>("#capture-wizard-ocr-mode")?.disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.anything());
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    await clickButton(container, "Refresh");
    await clickButton(container, "Read screen (OCR)");
    await setStartupMode("auto");
    expect(findButton(container, "Save for this game").disabled).toBe(false);
    await clickButton(container, "Save for this game");

    expect(onClose).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", { scene: exampleScene, ocrMode: "auto" });
  });

  it("leaves an unsupported saved hook engine unchanged when saving OCR fallback preferences", async () => {
    mockSceneContext({
      "texthook.getProfile": { engine: "mages", autoHook: true, flushDelayMs: 100 },
      "settings.getSceneLaunchProfile": {
        textHookMode: "none", ocrMode: "manual", launchOverlay: false, launchDelaySeconds: 0,
      },
    });
    await renderPanel();
    await setStartupMode("auto");
    await clickButton(container, "Save for this game");

    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({ ocrMode: "auto" }));
  });

  it.each([
    { navigation: "the Agent panel", steps: [] },
    { navigation: "the OCR panel", steps: ["Read screen (OCR)"] },
  ])("saves a manually selected Agent script without starting it via $navigation", async ({ steps }) => {
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Picked_Adventure.js";
    mockSceneContext({
      "settings.listAgentScripts": { scripts: [scriptPath] },
    });
    const onClose = await renderPanel();
    await clickButton(container, "Agent");
    await clickButton(container, "Search scripts");
    await clickButton(container, "Picked Adventure");
    expect(container.querySelector(".agent-script-search-dialog")).toBeNull();

    for (const step of steps) await clickButton(container, step);
    await clickButton(container, "Save for this game");

    expect(onClose).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith("texthook.start", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      exeName: "ExampleGame.exe",
      sceneId: exampleScene.id,
      engine: "agent",
      autoHook: true,
      hookId: null,
      hookFunction: null,
      agentScriptPath: scriptPath,
    }));
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", expect.objectContaining({
      scene: exampleScene, textHookMode: "none", agentScriptPath: "",
    }));
  });

  it("replaces a saved Luna hook with a selected Agent script while preserving disabled auto-start", async () => {
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Picked_Adventure.js";
    mockSceneContext({
      "texthook.getProfile": {
        engine: "luna", autoHook: false, flushDelayMs: 350, adaptiveFlushDelay: false, copyToClipboard: true,
        hookId: "saved-hook", hookFunction: "Saved dialogue", manualHookCode: "/HSN4@1234:ExampleGame.exe",
      },
      "settings.listAgentScripts": { scripts: [scriptPath] },
    });
    await renderPanel();
    await clickButton(container, "Agent");
    await clickButton(container, "Search scripts");
    await clickButton(container, "Picked Adventure");
    await clickButton(container, "Save for this game");

    expect(invokeMock).not.toHaveBeenCalledWith("texthook.start", expect.anything());
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      exeName: "ExampleGame.exe",
      sceneId: exampleScene.id,
      engine: "agent",
      autoHook: false,
      flushDelayMs: 350,
      adaptiveFlushDelay: false,
      copyToClipboard: true,
      hookId: null,
      hookFunction: null,
      manualHookCode: null,
      agentScriptPath: scriptPath,
    }));
  });

  it("does not save a recommended Agent script that was never selected", async () => {
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    mockSceneContext({
      "settings.listAgentScripts": { scripts: [scriptPath] },
    });
    await renderPanel();
    await clickButton(container, "Agent");
    expect(findButton(container, "Use this script")).toBeInstanceOf(HTMLButtonElement);
    expect(container.querySelector(".capture-panel-footer")).toBeNull();
    await clickButton(container, "Read screen (OCR)");
    await setStartupMode("auto");
    await clickButton(container, "Save for this game");

    expect(invokeMock).not.toHaveBeenCalledWith("texthook.saveProfile", expect.anything());
  });

  it("saves a successfully started Agent script when jumping directly to Finalize", async () => {
    const scriptPath = "C:\\Agent\\data\\scripts\\PC_Steam_Example_Game.js";
    let running = false;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return exampleScene;
      if (channel === "texthook.getActiveCapture") {
        return { sceneName: exampleScene.name, sceneId: exampleScene.id, exeName: "ExampleGame.exe" };
      }
      if (channel === "settings.listAgentScripts") return { scripts: [scriptPath] };
      if (channel === "texthook.getStatus") {
        return running
          ? { running: true, engine: "agent", exeName: "ExampleGame.exe", pid: 123, arch: "x64", agentScriptPath: scriptPath, selectedHookId: null, hookCount: 0 }
          : { running: false };
      }
      if (channel === "texthook.listHooks") return { hooks: [], selectedHookId: null };
      if (channel === "texthook.start") {
        running = true;
        return { success: true };
      }
      if (channel === "settings.saveSceneLaunchProfile" || channel === "texthook.saveProfile") return { success: true };
      return null;
    });
    const onClose = await renderPanel();
    await clickButton(container, "Agent");
    await clickButton(container, "Start script");
    expect(invokeMock).toHaveBeenCalledWith("texthook.start", expect.objectContaining({
      engine: "agent", agentScriptPath: scriptPath,
    }));
    await act(async () => {
      emitIpc("texthook.text", { text: "スクリプトで取得した会話" });
      await flushAsyncWork();
    });
    expect(container.querySelector('[role="log"]')?.textContent).toContain("スクリプトで取得した会話");
    await clickButton(container, "Save for this game");

    expect(onClose).toHaveBeenCalledOnce();
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      engine: "agent", agentScriptPath: scriptPath, autoHook: true,
    }));
  });

  it("filters and ranks live hooks by the target language in the reader", async () => {
    const menu = { id: "menu", function: "Menu text", preview: "Start a new game", samples: ["Start a new game"] };
    const dialogue = { id: "dialogue", function: "Dialogue text", preview: "今日はいい天気ですね。", samples: ["今日はいい天気ですね。"] };
    const asset = { id: "asset", function: "WideCharToMultiByte", preview: "q0000031.uux", samples: ["q0000031.uux"] };
    mockSceneContext({
      "texthook.getSettings": { targetLanguage: "ja" },
      "texthook.getStatus": { running: true, engine: "luna", exeName: "ExampleGame.exe", pid: 123, sessionId: "11" },
      "texthook.listHooks": { hooks: [menu, asset, dialogue], selectedHookId: null },
      "texthook.getRecommendations": {
        status: "ok", sessionId: "11", sceneId: exampleScene.id,
        matches: [{ hookId: "menu", tier: "exact", processorOverrides: {} }],
      },
    });
    await renderPanel();
    await clickButton(container, "Texthook");
    const rows = () => Array.from(container.querySelectorAll(".capture-wizard-hook strong"), (row) => row.textContent);
    expect(rows()).toEqual([dialogue.preview, menu.preview]);
    expect(container.textContent).toContain("Show likely noise (1)");
    await act(async () => { container.querySelector<HTMLInputElement>("#capture-wizard-show-noise")?.click(); });
    expect(rows()).toEqual([dialogue.preview, menu.preview, asset.preview]);
  });

  it("keeps a clicked hook row selected when switching methods and saving", async () => {
    const previousHook = { id: "old-hook", function: "Menu text", preview: "メニュー", samples: ["メニュー"] };
    const selectedHook = { id: "dialogue-hook", function: "Dialogue text", preview: "選んだ会話", samples: ["選んだ会話"] };
    mockSceneContext({
      "texthook.getStatus": {
        running: true, engine: "textractor", exeName: "ExampleGame.exe", pid: 123, arch: "x64",
        selectedHookId: previousHook.id, hookCount: 2,
      },
      "texthook.listHooks": { hooks: [previousHook, selectedHook], selectedHookId: previousHook.id },
      "texthook.selectHook": { success: true },
    });
    const onClose = await renderPanel();
    await clickButton(container, "Texthook");
    await clickButton(container, selectedHook.preview);
    expect(invokeMock).toHaveBeenCalledWith("texthook.selectHook", selectedHook.id);
    await clickButton(container, "Read screen (OCR)");
    expect(container.querySelector(".capture-startup-hook")).not.toBeNull();
    await clickButton(container, "Save for this game");

    expect(onClose).toHaveBeenCalledOnce();
    expect(invokeMock).toHaveBeenCalledWith("texthook.saveProfile", expect.objectContaining({
      engine: "textractor", hookId: selectedHook.id, hookFunction: selectedHook.function, autoHook: true,
    }));
  });

  it("shows preparing feedback while texthook engines are downloading on demand in the reader", async () => {
    mockSceneContext();
    await renderPanel();
    await clickButton(container, "Texthook");
    expect(container.textContent).not.toContain("Preparing text capture…");

    await act(async () => {
      emitIpc("texthook.engineDownloadStarted", { engine: "luna" });
      await flushAsyncWork();
    });
    expect(container.textContent).toContain("Preparing text capture…");

    await act(async () => {
      emitIpc("texthook.engineDownloadComplete", { success: true });
      await flushAsyncWork();
    });
    expect(container.textContent).not.toContain("Preparing text capture…");
  });
});
