// @vitest-environment jsdom
import { choose, openMenu } from "../../../test/contextMenu";

import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../../i18n";
import { SpeechRecognitionTab } from "./SpeechRecognitionTab";

const invokeMock = vi.fn();

describe("SpeechRecognitionTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let listeners: Map<string, (...args: unknown[]) => void>;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    listeners = new Map();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (channel: string, payload) => {
      if (channel === "obs.getActiveScene") {
        return { id: "scene-a", name: "Game A" };
      }
      if (channel === "speech-recognition.loadScene") {
        return {
          success: true,
          exists: true,
          scene: payload.scene,
          settings: {
            backend: "embedded",
            language: "ja",
            modelPath: "",
            runtimePath: "",
            licenseFile: ""
          }
        };
      }
      if (channel === "speech-recognition.saveScene" || channel === "speech-recognition.start") {
        return { success: true };
      }
      return { success: true };
    });
    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: vi.fn(),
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
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("offers a route to the reader when there is no current game", async () => {
    const chooseGame = vi.fn();
    invokeMock.mockResolvedValue(null);
    await act(async () => root.render(<I18nProvider><SpeechRecognitionTab active onChooseGame={chooseGame} /></I18nProvider>));
    const action = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Choose a game");
    expect(action).toBeDefined();
    await act(async () => action!.click());
    expect(chooseGame).toHaveBeenCalledOnce();
    expect(invokeMock).not.toHaveBeenCalledWith("speech-recognition.loadScene", expect.anything());
  });

  it("saves and starts speech recognition for the selected OBS scene", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SpeechRecognitionTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Game A");
    expect(invokeMock).toHaveBeenCalledWith("speech-recognition.loadScene", {
      scene: { id: "scene-a", name: "Game A" }
    });

    const backend = container.querySelector<HTMLSelectElement>("#speech-backend");
    await act(async () => {
      if (backend) {
        backend.value = "sapi";
        backend.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    const startButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Start Speech Recognition"
    );
    await act(async () => {
      startButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith("speech-recognition.start", {
      scene: { id: "scene-a", name: "Game A" },
      settings: expect.objectContaining({ backend: "sapi", language: "ja" })
    });
  });

  it("shows backend log events in the local console", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SpeechRecognitionTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const consoleElement = container.querySelector<HTMLDivElement>(".speech-recognition-console");
    if (!consoleElement) throw new Error("Speech recognition console was not rendered");
    Object.defineProperty(consoleElement, "scrollHeight", { configurable: true, value: 240 });
    Object.defineProperty(consoleElement, "scrollTop", { configurable: true, value: 0, writable: true });

    await act(async () => {
      listeners.get("speech-recognition.log")?.(
        { sender: null },
        { level: "result", message: "[final] 認識された文", timestamp: 1234 }
      );
    });

    expect(container.textContent).toContain("[final] 認識された文");
    expect(consoleElement.scrollTop).toBe(240);
  });

  it("replaces interim dialogue with the final sentence while preserving the activity log", async () => {
    const preview = vi.fn();
    await act(async () => root.render(<I18nProvider><SpeechRecognitionTab active onPreviewText={preview} /></I18nProvider>));
    const emit = (message: string) => listeners.get("speech-recognition.log")?.(
      { sender: null }, { level: "result", message, timestamp: 1234 }
    );
    await act(async () => { emit("[partial] 今日"); emit("[partial] 今日は一緒に"); });
    expect(container.querySelectorAll(".speech-transcript-line")).toHaveLength(1);
    expect(container.querySelector(".speech-transcript-line p")?.textContent).toBe("今日は一緒に");
    await act(async () => emit("[final] 今日は一緒に帰ろう。"));
    expect(container.querySelectorAll(".speech-transcript-line")).toHaveLength(1);
    expect(container.querySelector(".speech-transcript-line.is-partial")).toBeNull();
    expect(container.querySelector(".speech-transcript-line p")?.textContent).toBe("今日は一緒に帰ろう。");
    await openMenu(container.querySelector(".speech-transcript-line p")!);
    await choose("Test in text filters");
    expect(preview).toHaveBeenCalledWith("今日は一緒に帰ろう。");
    expect(container.querySelectorAll(".speech-recognition-log")).toHaveLength(3);

    await act(async () => emit("[py:speech] [final] 明日は晴れです。"));
    const transcriptTexts = Array.from(container.querySelectorAll(".speech-transcript-line p")).map((el) => el.textContent);
    expect(transcriptTexts).toEqual(["今日は一緒に帰ろう。", "明日は晴れです。"]);
    expect(container.querySelector(".log-origin-badge--python")?.textContent).toBe("[py:speech]");
  });

  it("keeps only twenty recent sentences and fifty activity entries", async () => {
    await act(async () => root.render(<I18nProvider><SpeechRecognitionTab active /></I18nProvider>));
    await act(async () => {
      for (let i = 0; i < 65; i++) {
        listeners.get("speech-recognition.log")?.({}, { level: "result", message: `[final] Sentence ${i}`, timestamp: i });
      }
    });
    const transcript = container.querySelectorAll(".speech-transcript-line p");
    expect(transcript).toHaveLength(20);
    expect(transcript[0].textContent).toBe("Sentence 45");
    expect(transcript[19].textContent).toBe("Sentence 64");
    expect(container.querySelectorAll(".speech-recognition-log")).toHaveLength(50);
    expect(container.querySelector(".speech-recognition-log")?.textContent).toContain("Sentence 15");
  });

  it("keeps draft recognition settings when moving between views", async () => {
    await act(async () => root.render(<I18nProvider><SpeechRecognitionTab active /></I18nProvider>));
    const backend = container.querySelector<HTMLSelectElement>("#speech-backend")!;
    await act(async () => {
      backend.value = "sapi";
      backend.dispatchEvent(new Event("change", { bubbles: true }));
      container.querySelector<HTMLButtonElement>("#speech-nav-advanced")!.click();
    });
    expect(container.querySelector<HTMLElement>("#speech-view-advanced")!.hidden).toBe(false);
    await act(async () => {
      container.querySelector<HTMLButtonElement>("#speech-nav-advanced")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true })
      );
    });
    expect(container.querySelector<HTMLElement>("#speech-view-capture")!.hidden).toBe(false);
    expect(backend.value).toBe("sapi");
    const save = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Save")!;
    await act(async () => save.click());
    expect(invokeMock).toHaveBeenCalledWith("speech-recognition.saveScene", expect.objectContaining({
      scene: {id: "scene-a", name: "Game A"}, settings: expect.objectContaining({ backend: "sapi" })
    }));
  });

  it("follows the active scene and keeps unsaved speech settings with their game", async () => {
    await act(async () => root.render(<I18nProvider><SpeechRecognitionTab active /></I18nProvider>));
    expect(container.querySelector("#speech-scene")).toBeNull();
    const language = container.querySelector<HTMLSelectElement>("#speech-language")!;
    await act(async () => {
      language.value = "en";
      language.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const gameA = { id: "scene-a", name: "Game A" };
    const gameB = { id: "scene-b", name: "Game B" };
    await act(async () => listeners.get("obs.sceneChanged")?.({}, gameB));
    expect(invokeMock).toHaveBeenCalledWith("speech-recognition.loadScene", { scene: gameB });
    expect(language.value).toBe("ja");
    expect(container.querySelector(".speech-session strong")?.textContent).toBe("Game B");

    await act(async () => listeners.get("obs.sceneChanged")?.({}, gameA));
    expect(language.value).toBe("en");
    const save = [...container.querySelectorAll("button")].find(button => button.textContent === "Save")!;
    await act(async () => save.click());
    expect(invokeMock).toHaveBeenCalledWith("speech-recognition.saveScene", {
      scene: gameA, settings: expect.objectContaining({ language: "en" })
    });
    expect(invokeMock).not.toHaveBeenCalledWith("obs.switchScene.id", expect.anything());
  });
});
