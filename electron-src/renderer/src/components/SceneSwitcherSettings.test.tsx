// @vitest-environment jsdom

import React from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";

import { I18nProvider } from "../i18n";
import { SceneSwitcherSettings } from "./SceneSwitcherSettings";

const invokeMock = vi.fn();

describe("SceneSwitcherSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "scene-switcher.getState") {
        return {
          supported: true,
          hookStatus: "running",
          obsConnected: true,
          collectionName: "Games",
          migrationReady: true,
          rule: null,
          foreground: null
        };
      }
      if (channel === "scene-switcher.suggestRule") {
        return {
          windowTitle: "Game (v2.0) - Chapter 1",
          titlePattern: String.raw`.*Game \(v2\.0\).*`,
          executableName: "game.exe"
        };
      }
      return { success: true };
    });

    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        on: () => () => {}
      }
    });
    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "win32" }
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
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = false;
  });

  async function renderRule() {
    await act(async () => {
      root.render(<I18nProvider><SceneSwitcherSettings scene={{ id: "scene-1", name: "Game" }} /></I18nProvider>);
    });
  }

  const toggle = () => container.querySelector<HTMLInputElement>("#scene-switcher-rule-scene-1")!;
  const pattern = () => container.querySelector<HTMLInputElement>("#scene-switcher-pattern-scene-1")!;
  const action = (label: string) => Array.from(container.querySelectorAll("button")).find(button => button.textContent === label)!;
  const edit = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("lets the suggested window be enabled directly without preemptively saving a rule", async () => {
    await renderRule();
    expect(container.querySelector("details")?.open).toBe(false);
    expect(container.textContent).toContain("Game (v2.0) - Chapter 1");
    expect(invokeMock).not.toHaveBeenCalledWith("scene-switcher.saveRule", expect.anything());
    await act(async () => toggle().click());
    expect(invokeMock).toHaveBeenCalledWith("scene-switcher.saveRule", {
      sceneUuid: "scene-1", sceneName: "Game", enabled: true,
      titlePattern: String.raw`.*Game \(v2\.0\).*`, executableName: "game.exe"
    });
    expect(toggle().checked).toBe(true);
    await act(async () => toggle().click());
    expect(invokeMock).toHaveBeenCalledWith("scene-switcher.saveRule", expect.objectContaining({
      executableName: "game.exe", enabled: false
    }));
  });

  it("keeps a saved executable filter across toggles and title edits even with another suggested program", async () => {
    invokeMock.mockResolvedValueOnce({
      rule: { titlePattern: "^Target", executableName: "custom.exe", enabled: false }, migrationReady: true
    });
    await renderRule();
    await act(async () => toggle().click());
    expect(invokeMock).toHaveBeenCalledWith("scene-switcher.saveRule", expect.objectContaining({
      titlePattern: "^Target", executableName: "custom.exe", enabled: true
    }));
    await act(async () => action("Starts with").click());
    expect(invokeMock).toHaveBeenLastCalledWith("scene-switcher.saveRule", expect.objectContaining({
      executableName: "custom.exe", enabled: true
    }));
    await edit(container.querySelector<HTMLInputElement>("#scene-switcher-exe-scene-1")!, "");
    await act(async () => action("Save rule").click());
    expect(invokeMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("executableName");
  });

  it("allows a cleared draft to be canceled and requires explicit confirmation to remove a rule", async () => {
    invokeMock.mockResolvedValueOnce({ rule: { titlePattern: "Keep me", enabled: true }, migrationReady: true });
    await renderRule();
    await edit(pattern(), "");
    await act(async () => { pattern().focus(); pattern().blur(); });
    expect(action("Save rule").disabled).toBe(true);
    expect(toggle().disabled).toBe(true);
    await act(async () => action("Cancel").click());
    expect(pattern().value).toBe("Keep me");
    await act(async () => action("Remove rule").click());
    expect(container.textContent).toContain("Remove the switching rule for Game?");
    expect(invokeMock).not.toHaveBeenCalledWith("scene-switcher.removeRule", "scene-1");
    await act(async () => action("Remove rule").click());
    expect(invokeMock).toHaveBeenCalledWith("scene-switcher.removeRule", "scene-1");
    expect(container.textContent).toContain("Switching rule removed.");
    expect(toggle().checked).toBe(false);
  });

  it("explains a missing window and accepts a title without a regex", async () => {
    invokeMock.mockResolvedValueOnce({ rule: null, migrationReady: true }).mockResolvedValueOnce(null);
    await renderRule();
    expect(container.textContent).toContain("Enter part of the window title");
    expect(toggle().disabled).toBe(true);
    expect(container.querySelector("details")?.open).toBe(false);
    expect(container.querySelector("#scene-switcher-literal-scene-1")?.closest("details")).toBeNull();
    await edit(container.querySelector<HTMLInputElement>("#scene-switcher-literal-scene-1")!, "Demo");
    await act(async () => action("Match anywhere").click());
    expect(toggle().disabled).toBe(false);
    expect(container.querySelector("details")?.open).toBe(false);
  });

  it("offers retry when loading fails and reports a rejected save without pretending it succeeded", async () => {
    invokeMock.mockRejectedValueOnce(new Error("offline"));
    await renderRule();
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Couldn’t load");
    await act(async () => action("Try again").click());
    invokeMock.mockResolvedValueOnce({ success: false, error: "Not saved" });
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(false);
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Not saved");
  });

  it("skips the Windows-only rule service on other platforms", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "darwin" } });
    await renderRule();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("loads the capture window title into the builder alongside the suggested pattern", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SceneSwitcherSettings scene={{ id: "scene-1", name: "Game" }} />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const addDefaultRegexButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Use current capture window"
    );
    expect(addDefaultRegexButton).toBeDefined();
    expect(container.querySelector<HTMLInputElement>("#scene-switcher-literal-scene-1")?.value)
      .toBe("Game (v2.0) - Chapter 1");
    expect(container.querySelector<HTMLInputElement>("#scene-switcher-pattern-scene-1")?.value).toBe("");

    await act(async () => {
      addDefaultRegexButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith("scene-switcher.suggestRule", "scene-1");
    expect(
      (container.querySelector("#scene-switcher-pattern-scene-1") as HTMLInputElement).value
    ).toBe(String.raw`.*Game \(v2\.0\).*`);
    expect(
      (container.querySelector("#scene-switcher-literal-scene-1") as HTMLInputElement).value
    ).toBe("Game (v2.0) - Chapter 1");
    expect(container.textContent).toContain("Switching rule saved.");
  });

  it.each([
    ["Match anywhere", "youtube"],
    ["Match exactly", "^youtube$"],
    ["Starts with", "^youtube"],
    ["Ends with", "youtube$"],
  ])("builds and saves a literal window title with %s", async (label, pattern) => {
    let savedPattern = "Game.*";
    invokeMock.mockImplementation(async (channel: string, payload) => {
      if (channel === "scene-switcher.getState") {
        return { rule: { titlePattern: savedPattern, enabled: true }, migrationReady: true };
      }
      if (channel === "scene-switcher.saveRule") savedPattern = payload.titlePattern;
      return { success: true };
    });
    await act(async () => {
      root.render(<I18nProvider><SceneSwitcherSettings scene={{ id: "scene-1", name: "Game" }} /></I18nProvider>);
    });
    const button = Array.from(container.querySelectorAll("button")).find((item) => item.textContent === label);
    expect(button?.disabled).toBe(true);
    const literal = container.querySelector<HTMLInputElement>("#scene-switcher-literal-scene-1")!;
    const regex = container.querySelector<HTMLInputElement>("#scene-switcher-pattern-scene-1")!;
    for (const [term, expected] of [
      ["youtube", pattern],
      ["Game (v2.0)+", pattern.replace("youtube", String.raw`Game \(v2\.0\)\+`)],
    ]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(literal, term);
        literal.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => button!.click());
      expect(regex.value).toBe(expected);
      expect(invokeMock).toHaveBeenCalledWith("scene-switcher.saveRule", {
        sceneUuid: "scene-1", sceneName: "Game", titlePattern: expected, enabled: true,
      });
    }
  });

  it("enables a GSM rule without a separate collection switch", async () => {
    let enabled = false;
    invokeMock.mockImplementation(async (channel: string, payload?: { enabled: boolean }) => {
      if (channel === "scene-switcher.getState") {
        return {
          supported: true,
          hookStatus: "running",
          obsConnected: true,
          collectionName: "Games",
          migrationReady: true,
          rule: { titlePattern: ".*Game Title.*", enabled },
          foreground: null
        };
      }
      if (channel === "scene-switcher.saveRule") {
        enabled = payload?.enabled === true;
        return { success: true };
      }
      throw new Error(`Unexpected channel: ${channel}`);
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <SceneSwitcherSettings scene={{ id: "scene-1", name: "Game" }} />
        </I18nProvider>
      );
    });

    const toggle = container.querySelector("#scene-switcher-rule-scene-1") as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    await act(async () => {
      toggle.click();
    });

    expect(invokeMock).toHaveBeenCalledWith("scene-switcher.saveRule", {
      sceneUuid: "scene-1",
      sceneName: "Game",
      titlePattern: ".*Game Title.*",
      enabled: true
    });
    expect(enabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(container.textContent).not.toContain("Failed to save");
  });
});
