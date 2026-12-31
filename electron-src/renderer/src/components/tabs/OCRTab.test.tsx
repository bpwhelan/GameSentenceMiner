// @vitest-environment jsdom
import { choose, openMenu } from "../../../test/contextMenu";

import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../../i18n";
import { TooltipLayer } from "../Tooltip";
import { OCRTab } from "./OCRTab";
import { OCRQuickCaptureWindow } from "./OCRQuickCapture";
import type { IpcEventLike } from "../../types/global";

const invokeMock = vi.fn();
const sendMock = vi.fn();
const terminalMocks = vi.hoisted(() => ({ write: vi.fn(), create: vi.fn(), clear: vi.fn() }));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  }
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown> = {};
    constructor(options: Record<string, unknown>) { terminalMocks.create(options); }

    loadAddon() {}
    open() {}
    onData() {}
    attachCustomKeyEventHandler() {}
    hasSelection() {
      return false;
    }
    selectAll() {}
    getSelection() { return "OCR diagnostic output\r\n\r\n"; }
    clearSelection() {}
    clear() { terminalMocks.clear(); }
    writeln() {}
    write(data: string) { terminalMocks.write(data); }
    dispose() {}
  }
}));

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("OCRTab", () => {
  let container: HTMLDivElement;
  let root: Root;
  let ipcListeners: Map<string, Set<(...args: any[]) => void>>;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    invokeMock.mockReset();
    sendMock.mockReset();
    terminalMocks.write.mockReset();
    terminalMocks.create.mockReset();
    terminalMocks.clear.mockReset();
    ipcListeners = new Map();
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          manualOcrHotkey: "A",
          manualOcrGamepad: "0",
          areaSelectOcrHotkey: "Ctrl+Shift+A",
          areaSelectOcrGamepad: "",
          wholeWindowOcrHotkey: "Ctrl+Shift+W",
          wholeWindowOcrGamepad: "",
          globalPauseHotkey: "Shift+A",
          globalPauseGamepad: "9"
        };
      }
      return null;
    });

    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: sendMock,
        on: (channel: string, listener: (...args: any[]) => void) => {
          const callbacks = ipcListeners.get(channel) ?? new Set();
          callbacks.add(listener);
          ipcListeners.set(channel, callbacks);
          return () => callbacks.delete(listener);
        }
      }
    });
    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "win32" }
    });
    Object.defineProperty(window, "clipboard", {
      configurable: true,
      value: { readText: vi.fn(() => ""), writeText: vi.fn() }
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
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it.each([
    { advancedMode: false, saved: {}, checked: true },
    { advancedMode: true, saved: { obs_capture_preprocess: "none" }, checked: true },
    { advancedMode: true, saved: { preprocessImages: false, obs_capture_preprocess: "grayscale" }, checked: false }
  ])("loads and saves Preprocess Images with $saved (advanced: $advancedMode)", async ({ advancedMode, saved, checked }) => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode, useOnlineOcr: true, twoPassOCR: true, ocr1: "screenai", ocr2: "glens",
      ocr1_advanced: "screenai", ocr2_advanced: "glens", ...saved
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    const toggle = container.querySelector<HTMLInputElement>("#preprocess-images")!;
    expect(toggle.type).toBe("checkbox");
    expect(toggle.checked).toBe(checked);
    expect(container.querySelector("#obs-preprocess")).toBeNull();
    await act(async () => {
      toggle.click();
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });
    expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
      preprocessImages: !checked, ocr1: "screenai", ocr2: "glens"
    }));
    expect(sendMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("obs_capture_preprocess");
  });

  it.each([false, true])("offers only main OCR, Lens, and Bing for menu/area-select (advanced: %s)", async (advancedMode) => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode, ocr1: "screenai", ocr2: "screenai",
      ocr1_advanced: "screenai", ocr2_advanced: "screenai"
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    const select = container.querySelector<HTMLSelectElement>("#ocr-menu-area-engine")!;
    expect(select).not.toBeNull();
    expect(select.value).toBe("main");
    expect(Array.from(select.options, (option) => option.value)).toEqual(["main", "glens", "bing"]);
    for (const value of ["glens", "bing", "main"]) {
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await flushAsyncWork();
        vi.advanceTimersByTime(200);
        await flushAsyncWork();
      });
      expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
        menuAreaOcrEngine: value, ocr1: "screenai", ocr2: "screenai"
      }));
    }
  });

  it.each(["glens", "bing", "vitaocr"])("loads the menu/area-select engine safely (%s)", async (engine) => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      menuAreaOcrEngine: engine
    } : null);
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });
    expect(container.querySelector<HTMLSelectElement>("#ocr-menu-area-engine")?.value).toBe(
      engine === "vitaocr" ? "main" : engine
    );
  });

  it("replaces retired selections and documents Google Vision credentials", async () => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode: true, twoPassOCR: true,
      ocr1_advanced: "mlkitocr", ocr2_advanced: "gemini"
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active /><TooltipLayer /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector("#ocr-view-capture #ocr-main-engine")).not.toBeNull();
    const main = container.querySelector<HTMLSelectElement>("#ocr-main-engine")!;
    const stability = container.querySelector<HTMLSelectElement>("#ocr-stability-engine")!;
    const hover = (element: Element) => act(async () => {
      element.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    });
    const stabilityHelp = container.querySelector('button[aria-label="Stability OCR help"]')!;
    expect(stabilityHelp.textContent).toBe("?");
    await hover(stabilityHelp);
    const stabilityTip = document.querySelector('[role="tooltip"]')?.textContent;
    expect(stabilityTip).toContain("Engines vary in speed and CPU usage.");
    expect(stabilityTip).toContain("ScreenAI is the default.");
    await hover(stability);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Google Vision setup help"]')).toBeNull();
    expect(main.value).toBe("screenai");
    expect(stability.value).toBe("screenai");
    for (const engine of ["mlkitocr", "local_llm_ocr", "gemini", "azure", "ocrspace", "easyocr", "rapidocr"]) {
      expect(main.querySelector(`option[value="${engine}"]`)).toBeNull();
      expect(stability.querySelector(`option[value="${engine}"]`)).toBeNull();
    }
    expect(main.querySelector('option[value="gvision"]')?.textContent).toContain("key required");
    await act(async () => {
      main.value = "gvision";
      main.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });
    const visionHelp = container.querySelector<HTMLButtonElement>('button[aria-label="Google Vision setup help"]')!;
    expect(visionHelp.textContent).toBe("?");
    await hover(visionHelp);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("~/.config/google_vision.json");
    await hover(main);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => visionHelp.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("~/.config/google_vision.json");
    expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
      ocr1: "screenai", ocr1_advanced: "screenai", ocr2: "gvision", ocr2_advanced: "gvision"
    }));
  });

  it("offers MIDA + VOCR, omits standalone VOCR, and migrates saved VOCR selections", async () => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode: true, twoPassOCR: true,
      ocr1: "vitaocr", ocr2: "vitaocr",
      ocr1_advanced: "vitaocr", ocr2_advanced: "vitaocr"
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    const main = container.querySelector<HTMLSelectElement>("#ocr-main-engine")!;
    const stability = container.querySelector<HTMLSelectElement>("#ocr-stability-engine")!;
    expect(main.querySelector('option[value="vitaocr"]')).toBeNull();
    expect(stability.querySelector('option[value="vitaocr"]')).toBeNull();
    expect(main.querySelector('option[value="mida_vocr"]')?.textContent).toBe("MIDA + VOCR (Japanese, Fast)");
    expect(stability.querySelector('option[value="mida_vocr"]')?.textContent).toBe("MIDA + VOCR (Japanese, Fast)");
    expect(main.value).toBe("mida_vocr");
    expect(stability.value).toBe("mida_vocr");
    expect(container.querySelector("#ocr-vita-model")).toBeNull();
    expect(container.textContent).toContain("VOCR reads Japanese text locally");
    await act(async () => {
      main.value = "mida_vocr";
      main.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });
    expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
      ocr1: "mida_vocr", ocr1_advanced: "mida_vocr", ocr2: "mida_vocr", ocr2_advanced: "mida_vocr"
    }));
  });

  it("omits reading presets and keeps advanced engine defaults when toggling Advanced", async () => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode: false, ocr1: "screenai", ocr2: "screenai", useOnlineOcr: false,
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector("#ocr-preset")).toBeNull();
    await act(async () => {
      container.querySelector<HTMLInputElement>("#ocr-advanced-toggle")!.click();
      await flushAsyncWork();
    });
    expect(container.querySelector("#ocr-preset")).toBeNull();
    expect(container.querySelector<HTMLSelectElement>("#ocr-stability-engine")?.value).toBe("screenai");
    expect(container.querySelector<HTMLSelectElement>("#ocr-main-engine")?.value).toBe("glens");
  });

  it.each(["meikiocr", "meiki_text_detector"])("shows the Meiki model selector for %s stability OCR", async (engine) => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") return {
        advancedMode: true, twoPassOCR: true,
        ocr1: engine, ocr2: "glens", ocr1_advanced: engine, ocr2_advanced: "glens"
      };
      if (channel === "ocr.meiki-model") return { model: "large", available: true, busy: false };
      return null;
    });
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector<HTMLSelectElement>("#ocr-meiki-model")?.value).toBe("large");
    await act(async () => {
      const stability = container.querySelector<HTMLSelectElement>("#ocr-stability-engine")!;
      stability.value = "screenai";
      stability.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
    });
    expect(container.querySelector("#ocr-meiki-model")).toBeNull();
  });

  it("offers MIDA Line Detector before Lens and migrates saved VOCR Line Detector", async () => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode: true, twoPassOCR: true,
      ocr1: "vocr_detector", ocr2: "glens", ocr1_advanced: "vocr_detector", ocr2_advanced: "glens"
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    const stability = container.querySelector<HTMLSelectElement>("#ocr-stability-engine")!;
    expect(stability.querySelector('option[value="vocr_detector"]')).toBeNull();
    expect(stability.querySelector('option[value="mida_detector"]')?.textContent).toBe("MIDA Line Detector");
    expect(stability.value).toBe("mida_detector");
    expect(container.textContent).toContain("without recognizing");
    expect(container.querySelector("#ocr-vita-model")).toBeNull();
    await act(async () => {
      stability.value = "mida_detector";
      stability.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });
    expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
      ocr1: "mida_detector", ocr1_advanced: "mida_detector", ocr2: "glens"
    }));
  });

  it("switches workspace views and sub-tabs without losing configured controls", async () => {
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    const configuration = container.querySelector<HTMLElement>("#ocr-view-configuration")!;
    const comparison = container.querySelector<HTMLElement>("#ocr-view-comparison")!;
    const shortcuts = container.querySelector<HTMLElement>("#ocr-view-shortcuts")!;
    const binding = container.querySelector<HTMLInputElement>("#manual-hotkey")!;
    const initialBinding = binding.value;
    expect(container.querySelector<HTMLElement>("#ocr-view-capture")!.hidden).toBe(false);
    const capture = container.querySelector<HTMLElement>("#ocr-view-capture")!;
    expect(capture.querySelector("#ocr-basic-engine")).not.toBeNull();
    expect(capture.querySelector("#ocr-basic-speed")).not.toBeNull();
    expect(capture.querySelector("#ocr-language")).not.toBeNull();
    expect(capture.querySelector("#send-to-clipboard-auto")).toBeNull();
    expect(configuration.querySelector("#send-to-clipboard-auto")).not.toBeNull();
    expect(capture.querySelector("#ocr-menu-area-engine")).toBeNull();
    expect(configuration.querySelector("#ocr-menu-area-engine")).not.toBeNull();
    expect(configuration.querySelector("#ocr-base-scale")).not.toBeNull();
    expect(configuration.hidden).toBe(true);
    expect(comparison.hidden).toBe(true);
    expect(shortcuts.hidden).toBe(true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-nav-configuration")!.click();
    });
    expect(configuration.hidden).toBe(false);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-nav-comparison")!.click();
    });
    expect(configuration.hidden).toBe(true);
    expect(comparison.hidden).toBe(false);
    expect(container.querySelector<HTMLElement>("#ocr-comp-panel-primary")!.hidden).toBe(false);
    expect(container.querySelector<HTMLElement>("#ocr-comp-panel-truncation")!.hidden).toBe(true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-comp-tab-truncation")!.click();
    });
    expect(container.querySelector<HTMLElement>("#ocr-comp-panel-primary")!.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>("#ocr-comp-panel-truncation")!.hidden).toBe(false);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-nav-shortcuts")!.click();
    });
    expect(comparison.hidden).toBe(true);
    expect(shortcuts.hidden).toBe(false);
    expect(container.querySelector("#manual-hotkey")).toBe(binding);
    expect(binding.value).toBe(initialBinding);
    expect(container.querySelector("#ocr-nav-shortcuts")?.getAttribute("aria-selected")).toBe(
      "true"
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-nav-configuration")!.click();
    });
    expect(configuration.hidden).toBe(false);
    expect(shortcuts.hidden).toBe(true);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>("#ocr-nav-configuration")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(container.querySelector<HTMLElement>("#ocr-view-capture")!.hidden).toBe(false);
    expect(document.activeElement?.id).toBe("ocr-nav-capture");
  });

  it.each([
    { view: "comparison", prefix: "ocr-comp", tabs: ["primary", "truncation", "subset"] },
    { view: "tools", prefix: "ocr-tools", tabs: ["diagnostics", "packages", "files"] }
  ])("supports keyboard navigation within the $view sub-tabs", async ({ view, prefix, tabs }) => {
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-nav-" + view)!.click();
    });

    const tab = (index: number) =>
      container.querySelector<HTMLButtonElement>("#" + prefix + "-tab-" + tabs[index])!;
    const panel = (index: number) =>
      container.querySelector<HTMLElement>("#" + prefix + "-panel-" + tabs[index])!;
    tab(0).focus();
    const navigation = [
      ["ArrowRight", 1],
      ["End", 2],
      ["ArrowRight", 0],
      ["ArrowLeft", 2],
      ["Home", 0]
    ] as const;
    for (const [key, expected] of navigation) {
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
      expect(document.activeElement).toBe(tab(expected));
      expect(tab(expected).tabIndex).toBe(0);
      expect(tab(expected).getAttribute("aria-selected")).toBe("true");
      expect(panel(expected).hidden).toBe(false);
      for (let index = 0; index < tabs.length; index++) {
        if (index !== expected) {
          expect(tab(index).tabIndex).toBe(-1);
          expect(panel(index).hidden).toBe(true);
        }
      }
    }
  });

  it("copies OCR diagnostics without changing terminal history and can return to the workspace", async () => {
    await act(async () => root.render(<OCRTab active />));
    await act(async () => container.querySelector<HTMLButtonElement>("#ocr-console-toggle")!.click());
    const output = container.querySelector("#ocr-console-output")!;
    await openMenu(output);
    await choose("Copy displayed logs");
    expect(window.clipboard.writeText).toHaveBeenCalledWith("OCR diagnostic output");
    expect(terminalMocks.clear).not.toHaveBeenCalled();
    await openMenu(output);
    await choose("Back to workspace");
    expect(container.querySelector<HTMLElement>("#ocr-view-console")!.hidden).toBe(true);
  });

  it("opens and closes the console without losing its terminal or the current settings page", async () => {
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });
    const consolePanel = container.querySelector<HTMLElement>("#ocr-view-console")!;
    const terminal = container.querySelector("#ocr-console-output");
    const toggle = container.querySelector<HTMLButtonElement>("#ocr-console-toggle")!;
    expect(consolePanel.hidden).toBe(true);
    expect(terminal).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>("#ocr-nav-configuration")!.click();
    });
    for (const open of [true, false, true, false]) {
      await act(async () => {
        toggle.click();
      });
      expect(consolePanel.hidden).toBe(!open);
      expect(toggle.getAttribute("aria-expanded")).toBe(String(open));
      expect(container.querySelector<HTMLElement>("#ocr-view-configuration")!.hidden).toBe(open);
      expect(container.querySelector("#ocr-console-output")).toBe(terminal);
    }
    await act(async () => { toggle.click(); });
    await act(async () => {
      consolePanel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(consolePanel.hidden).toBe(true);
    expect(document.activeElement?.id).toBe("ocr-nav-configuration");
  });

  it("buffers only recent OCR console output while hidden and clears its pending history", async () => {
    await act(async () => {
      root.render(<OCRTab active />);
      await flushAsyncWork();
    });
    const emit = () => {
      for (const listener of ipcListeners.get("ocr-ipc-config-reloaded") ?? []) listener({});
    };
    await act(async () => { for (let i = 0; i < 65; i++) emit(); });
    expect(terminalMocks.write).not.toHaveBeenCalled();
    expect(terminalMocks.create).toHaveBeenCalledWith(expect.objectContaining({ scrollback: 50 }));
    const toggle = container.querySelector<HTMLButtonElement>("#ocr-console-toggle")!;
    await act(async () => { toggle.click(); });
    expect(terminalMocks.write.mock.calls.map(([data]) => data).join("").match(/Configuration reloaded/g)).toHaveLength(50);
    terminalMocks.write.mockClear();
    await act(async () => { toggle.click(); });
    await act(async () => { emit(); });
    const clear = container.querySelector<HTMLButtonElement>(".desk-console-toolbar button")!;
    await act(async () => { clear.click(); toggle.click(); });
    expect(terminalMocks.clear).toHaveBeenCalledOnce();
    expect(terminalMocks.write).not.toHaveBeenCalled();
  });

  it("handles origin-tagged OCR logs while still filtering native noise", async () => {
    await act(async () => {
      root.render(<OCRTab active />);
      await flushAsyncWork();
    });
    const toggle = container.querySelector<HTMLButtonElement>("#ocr-console-toggle")!;
    await act(async () => { toggle.click(); });
    terminalMocks.write.mockClear();

    const emitOcrLog = (line: string) => {
      for (const listener of ipcListeners.get("ocr-log") ?? []) listener({}, line);
    };
    await act(async () => {
      emitOcrLog("[py:ocr] I0000 12:30:01 group_rpn_detector_utils noise");
      emitOcrLog("[rust:ocr] Started native Rust OCR session (scene: Game).");
      emitOcrLog("[py:ocr] OCR Run 2: Text recognized in 0.120s using Google Lens: こんにちは");
    });

    const written = terminalMocks.write.mock.calls.map(([data]) => data).join("");
    expect(written).not.toContain("group_rpn_detector_utils");
    expect(written).toContain("\x1b[38;5;208m[rust:ocr]\x1b[0m");
    expect(written).toContain("Started native Rust OCR session");
    expect(written).toContain("\x1b[93m[py:ocr]\x1b[0m");
    expect(written).toContain("\x1b[92mOCR Run 2: Text recognized");
  });

  it("runs quick-capture actions through the existing OCR commands", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-running-state") return { isRunning: true, mode: "manual" };
      return null;
    });
    await act(async () => {
      root.render(<OCRTab active />);
      await flushAsyncWork();
    });
    const header = container.querySelector(".desk-session")!;
    expect(header.querySelector(".desk-transport-actions")).not.toBeNull();
    expect(container.querySelector(".desk-navigation")?.getAttribute("aria-orientation")).toBe("horizontal");
    await act(async () => container.querySelector<HTMLButtonElement>(".desk-popout")!.click());
    expect(invokeMock).toHaveBeenCalledWith("ocr.open-quick-capture", "Quick capture");
    const buttons = container.querySelectorAll<HTMLButtonElement>("#ocr-view-capture .desk-quick-actions button");
    const channels = [
      "ocr.manual-ocr",
      "ocr.menu-ocr",
      "ocr.area-select-ocr",
      "ocr.whole-window-ocr"
    ];
    expect(buttons).toHaveLength(channels.length);
    for (let index = 0; index < channels.length; index++) {
      expect(buttons[index].disabled).toBe(false);
      await act(async () => {
        buttons[index].click();
      });
      expect(sendMock).toHaveBeenLastCalledWith(channels[index]);
    }
  });

  it("keeps the pop-out controls in sync with OCR and shortcut changes", async () => {
    let isRunning = false;
    let bindings = { manualOcrHotkey: "M", menuOcrHotkey: "" };
    invokeMock.mockImplementation(async (channel: string) =>
      channel === "ocr.get-running-state" ? { isRunning } : bindings
    );
    await act(async () => { root.render(<OCRQuickCaptureWindow />); });
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons).toHaveLength(4);
    expect(buttons.every(button => button.disabled)).toBe(true);
    expect(buttons[1].textContent).toContain("No shortcut");

    const changed = () => act(async () => {
      for (const listener of ipcListeners.get("ocr.quick-capture-changed") ?? []) listener();
    });
    isRunning = true;
    bindings = { manualOcrHotkey: "F13", menuOcrHotkey: "F14" };
    await changed();
    expect(buttons.every(button => !button.disabled)).toBe(true);
    expect(buttons[0].textContent).toContain("F13");
    expect(buttons[1].textContent).toContain("F14");
    buttons[1].click();
    expect(sendMock).toHaveBeenCalledWith("ocr.menu-ocr");
    isRunning = false;
    await changed();
    expect(buttons.every(button => button.disabled)).toBe(true);
  });

  it("keeps captured text across workspace navigation and receives results while the tab is inactive", async () => {
    const listeners = new Map<string, Set<(event: IpcEventLike, ...args: unknown[]) => void>>();
    window.ipcRenderer.on = (channel, listener) => {
      const callbacks = listeners.get(channel) ?? new Set();
      callbacks.add(listener);
      listeners.set(channel, callbacks);
      return () => { callbacks.delete(listener); };
    };
    const capture = (text: string) => {
      for (const callback of listeners.get("ocr-ipc-message") ?? []) {
        callback({ sender: null }, { event: "ocr_result", data: { text } });
      }
    };
    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    await act(async () => {
      capture("First capture");
      container.querySelector<HTMLButtonElement>("#ocr-nav-configuration")!.click();
    });
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      capture("Captured in the background");
    });
    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      container.querySelector<HTMLButtonElement>("#ocr-nav-capture")!.click();
      await flushAsyncWork();
    });
    expect(container.querySelector<HTMLElement>("#ocr-view-capture")!.hidden).toBe(false);
    expect([...container.querySelectorAll(".desk-text-content")].map((entry) => entry.textContent))
      .toEqual(["Captured in the background", "First capture"]);
  });

  it.each([
    ["Start Auto OCR", "ocr.start-ocr"],
    ["Start Manual OCR", "ocr.start-ocr-ss-only"]
  ])("starts the requested session from %s", async (label, channel) => {
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    const start = [...container.querySelectorAll<HTMLButtonElement>(".desk-transport-actions button")]
      .find((button) => button.textContent === label)!;
    await act(async () => { start.click(); await flushAsyncWork(); });
    expect(sendMock).toHaveBeenLastCalledWith(channel);
    expect(container.querySelector(".desk-transport-actions")?.textContent).toContain("Stop OCR");
    expect(container.querySelector<HTMLElement>("#ocr-view-capture")!.hidden).toBe(false);
    expect(container.querySelector<HTMLElement>("#ocr-view-console")!.hidden).toBe(true);
  });

  it("offers the game picker in place of unavailable OCR commands without a game", async () => {
    const chooseGame = vi.fn();
    await act(async () => root.render(<I18nProvider><OCRTab active onChooseGame={chooseGame} /></I18nProvider>));
    expect(container.querySelector(".desk-map-canvas")).toBeNull();
    const button = container.querySelector<HTMLButtonElement>(".desk-transport-actions button")!;
    expect(button.textContent).toBe("Choose a game");
    await act(async () => button.click());
    expect(chooseGame).toHaveBeenCalledOnce();
  });

  it.each([false, true])("names the available area editor for a saved layout (%s)", async (saved) => {
    const game = { id: "scene-1", name: "Example Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return game;
      if (channel === "ocr.getActiveOCRConfig" && saved) return {
        coordinate_system: "percentage", rectangles: [{ coordinates: [0.1, 0.7, 0.8, 0.2] }]
      };
      if (channel === "ocr.get-preview") return {
        sceneId: game.id, sceneName: game.name, sourceName: game.name, width: 1600, height: 900, imageData: ""
      };
      return null;
    });
    await act(async () => root.render(<I18nProvider><OCRTab active /></I18nProvider>));
    const button = container.querySelector<HTMLButtonElement>(".desk-map-canvas")!;
    expect(button.disabled).toBe(false);
    const label = saved ? "Edit areas" : "Draw areas";
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(button.querySelector(".desk-map-edit")?.textContent).toBe(label);
  });

  it("uses the preview as the capture area editing entry point", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return { id: "scene-1", name: "Example Game" };
      if (channel === "ocr.getActiveOCRConfig") return { coordinate_system: "percentage", rectangles: [{ coordinates: [0.1, 0.7, 0.8, 0.2] }] };
      return null;
    });
    await act(async () => { root.render(<I18nProvider><OCRTab active /></I18nProvider>); await flushAsyncWork(); });
    expect(container.querySelectorAll(".desk-map-area")).toHaveLength(1);
    expect(container.textContent).not.toContain("Open Area Selector");
    const map = container.querySelector(".desk-map-canvas");
    expect(map?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>));
    await act(async () => root.render(<I18nProvider><OCRTab active /></I18nProvider>));
    expect(container.querySelector(".desk-map-canvas")).toBe(map);
  });

  it("saves each output-table checkbox to its own capture mode", async () => {
    await act(async () => {
      root.render(<OCRTab active />);
      await flushAsyncWork();
    });
    for (const [mode, clipboardKey, newlineKey] of [
      ["auto", "send_to_clipboard_auto", "keep_newline_auto"],
      ["menu", "send_to_clipboard_menu", "keep_newline_menu"],
      ["area-select", "send_to_clipboard_area_select", "keep_newline_area_select"]
    ]) {
      const clipboard = container.querySelector<HTMLInputElement>("#send-to-clipboard-" + mode)!;
      const newline = container.querySelector<HTMLInputElement>("#keep-newline-" + mode)!;
      const nextClipboard = !clipboard.checked;
      const nextNewline = !newline.checked;
      await act(async () => {
        clipboard.click();
        newline.click();
        await flushAsyncWork();
      });
      await act(async () => {
        vi.advanceTimersByTime(200);
        await flushAsyncWork();
      });
      expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
        [clipboardKey]: nextClipboard,
        [newlineKey]: nextNewline
      }));
    }
  });

  it("loads and saves each autostart mode while preserving the latest game automation settings", async () => {
    const scene = { id: "scene-1", name: "Example Game" };
    let profile = {
      sceneId: scene.id,
      sceneName: scene.name,
      textHookMode: "agent",
      ocrMode: "manual",
      launchOverlay: true,
      agentScriptPath: "game.js",
      launchDelaySeconds: 3
    };
    invokeMock.mockImplementation(async (channel: string, payload: any) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "settings.getSceneLaunchProfile") return profile;
      if (channel === "settings.saveSceneLaunchProfile") {
        profile = { ...profile, ...payload };
        return { success: true };
      }
      return null;
    });

    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });

    const autostart = container.querySelector<HTMLSelectElement>("#ocr-autostart-mode");
    expect(autostart).toBeInstanceOf(HTMLSelectElement);
    expect(autostart!.value).toBe("manual");
    expect(autostart!.disabled).toBe(false);

    profile = { ...profile, agentScriptPath: "updated-game.js", launchDelaySeconds: 5 };
    for (const mode of ["auto", "manual", "none"]) {
      await act(async () => {
        autostart!.value = mode;
        autostart!.dispatchEvent(new Event("change", { bubbles: true }));
        await flushAsyncWork();
      });

      expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
        scene, ocrMode: mode
      });
      expect(profile).toMatchObject({
        textHookMode: "agent", launchOverlay: true, agentScriptPath: "updated-game.js", launchDelaySeconds: 5
      });
      expect(autostart!.value).toBe(mode);
    }
  });

  it("refreshes autostart for the selected game and creates a profile when needed", async () => {
    const scenes = [
      { id: "scene-1", name: "First Game" },
      { id: "scene-2", name: "Second Game" }
    ];
    let activeScene = scenes[0];
    let secondMode = "none";
    invokeMock.mockImplementation(async (channel: string, payload: any) => {
      if (channel === "obs.getActiveScene") return activeScene;
      if (channel === "settings.getSceneLaunchProfile") {
        if (payload.id === scenes[0].id) return { ocrMode: "auto" };
        return secondMode === "none" ? null : { ocrMode: secondMode };
      }
      if (channel === "settings.saveSceneLaunchProfile") {
        secondMode = payload.ocrMode;
        return { success: true };
      }
      return null;
    });

    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    const autostart = container.querySelector<HTMLSelectElement>("#ocr-autostart-mode");
    expect(autostart?.value).toBe("auto");

    expect(container.querySelector("#ocr-scene-select")).toBeNull();
    await act(async () => {
      activeScene = scenes[1];
      ipcListeners.get("obs.sceneChanged")?.forEach(listener => listener({}, activeScene));
      await flushAsyncWork();
    });
    expect(autostart!.value).toBe("none");

    await act(async () => {
      autostart!.value = "manual";
      autostart!.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSceneLaunchProfile", {
      scene: scenes[1], ocrMode: "manual"
    });

    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    secondMode = "auto";
    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(autostart!.value).toBe("auto");
  });

  it("disables autostart without a game and keeps the saved mode after a failed save", async () => {
    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });
    const autostart = container.querySelector<HTMLSelectElement>("#ocr-autostart-mode");
    expect(autostart?.disabled).toBe(true);

    const scene = { id: "scene-1", name: "Example Game" };
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "obs.getActiveScene") return scene;
      if (channel === "settings.getSceneLaunchProfile") return { ocrMode: "manual" };
      if (channel === "settings.saveSceneLaunchProfile") return { success: false };
      return null;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await act(async () => {
      vi.advanceTimersByTime(5000);
      await flushAsyncWork();
    });
    expect(autostart!.value).toBe("manual");

    await act(async () => {
      autostart!.value = "auto";
      autostart!.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
    });
    expect(autostart!.value).toBe("manual");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Failed to save OCR autostart settings."
    );
  });

  it("loads legacy gamepad bindings as enabled and suppresses them without erasing mappings", async () => {
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    expect(container.querySelectorAll(".ocr-gamepad-hotkey")).toHaveLength(6);
    expect((container.querySelector("#manual-hotkey") as HTMLInputElement).value).toBe(
      "Ctrl+Shift+M"
    );
    expect((container.querySelector("#menu-hotkey") as HTMLInputElement).value).toBe(
      "A"
    );

    const toggle = container.querySelector(
      'button[aria-controls="ocr-gamepad-bindings"]'
    );
    expect(toggle).toBeInstanceOf(HTMLButtonElement);
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      (toggle as HTMLButtonElement).click();
      await flushAsyncWork();
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });

    expect(container.querySelectorAll(".ocr-gamepad-hotkey")).toHaveLength(0);
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(sendMock).toHaveBeenCalledWith(
      "ocr.save-ocr-config",
      expect.objectContaining({
        gamepadHotkeysEnabled: false,
        manualOcrGamepad: "",
        menuOcrGamepad: "0",
        areaSelectOcrGamepad: "",
        wholeWindowOcrGamepad: "",
        globalPauseGamepad: "9"
      })
    );
  });

  it("renders hotkeys as compact rows with shared binding columns", async () => {
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    const columns = container.querySelector(".ocr-hotkey-columns");
    expect(columns?.textContent).toContain("Action");
    expect(columns?.textContent).toContain("Keyboard");
    expect(columns?.textContent).toContain("Gamepad");
    expect(container.querySelectorAll(".ocr-hotkey-item")).toHaveLength(6);
    expect(
      container.querySelector(".ocr-hotkey-item > .ocr-hotkey-run")
    ).toBeInstanceOf(HTMLButtonElement);
  });

  it("starts disabled when no gamepad bindings are configured and reveals them when enabled", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          manualOcrGamepad: "",
          menuOcrGamepad: "",
          areaSelectOcrGamepad: "",
          wholeWindowOcrGamepad: "",
          globalPauseGamepad: ""
        };
      }
      return null;
    });

    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    const toggle = container.querySelector(
      'button[aria-controls="ocr-gamepad-bindings"]'
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll(".ocr-gamepad-hotkey")).toHaveLength(0);

    await act(async () => {
      (toggle as HTMLButtonElement).click();
      await flushAsyncWork();
    });

    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll(".ocr-gamepad-hotkey")).toHaveLength(6);
  });

  it("runs Add new area and saves or clears its keyboard binding", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-running-state") return { isRunning: true, isManual: false };
      return null;
    });
    await act(async () => {
      root.render(<OCRTab active />);
      await flushAsyncWork();
    });

    const binding = container.querySelector<HTMLInputElement>("#add-area-hotkey")!;
    const row = binding.closest(".ocr-hotkey-item")!;
    expect(binding.value).toBe("Alt+Shift+N");
    expect(row.textContent).toContain("Add new area");
    await act(async () => {
      row.querySelector<HTMLButtonElement>(".ocr-hotkey-run")!.click();
    });
    expect(sendMock).toHaveBeenCalledWith("ocr.add-area");

    for (const [key, altKey, expected] of [["n", true, "Alt+N"], ["Escape", false, ""]] as const) {
      await act(async () => {
        binding.dispatchEvent(new KeyboardEvent("keydown", { key, altKey, bubbles: true }));
        await flushAsyncWork();
      });
      await act(async () => {
        vi.advanceTimersByTime(200);
        await flushAsyncWork();
      });
      expect(sendMock).toHaveBeenCalledWith("ocr.save-ocr-config", expect.objectContaining({
        addAreaOcrHotkey: expected,
        addAreaOcrGamepad: ""
      }));
    }
  });

  it("loads a saved Add new area binding and gamepad mapping", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") return { addAreaOcrHotkey: "", addAreaOcrGamepad: "4" };
      return null;
    });
    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });
    expect(container.querySelector<HTMLInputElement>("#add-area-hotkey")!.value).toBe("");
    expect(container.querySelector<HTMLSelectElement>("#add-area-gamepad-hotkey")!.value).toBe("4");
  });

  it("records Space and Command shortcuts with explicit key names", async () => {
    await act(async () => { root.render(<OCRTab active />); await flushAsyncWork(); });
    const binding = container.querySelector<HTMLInputElement>("#manual-hotkey")!;
    for (const [key, metaKey, expected] of [[" ", false, "Space"], ["g", true, "Cmd+G"]] as const) {
      await act(async () => {
        binding.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true }));
        await flushAsyncWork();
      });
      expect(binding.value).toBe(expected);
    }
  });

  it("records every F13–F24 binding with and without modifiers", async () => {
    await act(async () => { root.render(<OCRTab active />); await flushAsyncWork(); });
    const binding = container.querySelector<HTMLInputElement>("#manual-hotkey")!;
    for (let number = 13; number <= 24; number++) {
      for (const modifiers of [{}, { shiftKey: true }, { ctrlKey: true }]) {
        await act(async () => {
          binding.dispatchEvent(new KeyboardEvent("keydown", { key: `F${number}`, code: `F${number}`, ...modifiers, bubbles: true }));
          await flushAsyncWork();
        });
        const prefix = "shiftKey" in modifiers ? "Shift+" : "ctrlKey" in modifiers ? "Ctrl+" : "";
        expect(binding.value).toBe(`${prefix}F${number}`);
      }
    }
  });

  it("loads and saves the manual green-area delay options", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          gamepadHotkeysEnabled: true,
          manualOcrGamepad: "0",
          menuOcrHotkey: "Ctrl+Shift+G",
          manualOcrDelayMs: 350,
          manualOcrDelayGamepadOnly: true
        };
      }
      return null;
    });

    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    const delayInput = container.querySelector(
      "#manual-ocr-delay-ms"
    ) as HTMLInputElement;
    const gamepadOnlyInput = container.querySelector(
      "#manual-ocr-delay-gamepad-only"
    ) as HTMLInputElement;
    expect(delayInput.value).toBe("350");
    expect(gamepadOnlyInput.checked).toBe(true);

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set;
      valueSetter?.call(delayInput, "500");
      delayInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });

    expect(sendMock).toHaveBeenCalledWith(
      "ocr.save-ocr-config",
      expect.objectContaining({
        manualOcrDelayMs: 500,
        manualOcrDelayGamepadOnly: true
      })
    );
  });

  it("only shows the gamepad-only delay option while gamepad hotkeys are enabled", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          gamepadHotkeysEnabled: false,
          menuOcrHotkey: "Ctrl+Shift+G",
          manualOcrDelayMs: 200,
          manualOcrDelayGamepadOnly: true
        };
      }
      return null;
    });

    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    expect(container.querySelector("#manual-ocr-delay-ms")).toBeInstanceOf(
      HTMLInputElement
    );
    expect(
      container.querySelector("#manual-ocr-delay-gamepad-only")
    ).toBeNull();

    const toggle = container.querySelector(
      'button[aria-controls="ocr-gamepad-bindings"]'
    ) as HTMLButtonElement;
    await act(async () => {
      toggle.click();
      await flushAsyncWork();
    });

    expect(
      container.querySelector("#manual-ocr-delay-gamepad-only")
    ).toBeInstanceOf(HTMLInputElement);
  });

  it("does not expose a separate WGC capture rate setting", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          advancedMode: true,
          scanRate: 0.2,
          scanRate_advanced: 0.2,
          wgcCaptureFps: 12
        };
      }
      return null;
    });

    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    expect(container.querySelector("#ocr-advanced-scan-rate")).toBeInstanceOf(
      HTMLInputElement
    );
    expect(container.querySelector("#ocr-wgc-capture-fps")).toBeNull();

    const scanRateInput = container.querySelector(
      "#ocr-advanced-scan-rate"
    ) as HTMLInputElement;
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )?.set;
      valueSetter?.call(scanRateInput, "0.3");
      scanRateInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });

    const saveCall = sendMock.mock.calls.find(
      ([channel]) => channel === "ocr.save-ocr-config"
    );
    expect(saveCall?.[1]).not.toHaveProperty("wgcCaptureFps");
  });

  it("lets Basic Mode switch between all 5 engines, pairs stability OCR, and preserves advanced choices", async () => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode: false, ocr1: "meiki_text_detector", ocr2: "glens",
      ocr1_advanced: "oneocr", ocr2_advanced: "bing"
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    const select = container.querySelector<HTMLSelectElement>("#ocr-basic-engine");
    expect(select).toBeInstanceOf(HTMLSelectElement);
    expect(select!.value).toBe("screenai");
    expect(Array.from(select!.options, (option) => option.value)).toEqual([
      "screenai",
      "glens",
      "oneocr",
      "meikiocr",
      "mida_vocr"
    ]);
    expect(Array.from(select!.options, (option) => option.textContent)).toEqual([
      "Screen AI (Default)",
      "Google Lens (Online, Accurate)",
      "OneOCR",
      "MeikiOCR",
      "MIDA + VOCR (Japanese, Fast)"
    ]);

    for (const [engine, expectedStability] of [
      ["glens", "screenai"],
      ["oneocr", "oneocr"],
      ["meikiocr", "meikiocr"],
      ["mida_vocr", "mida_vocr"],
      ["screenai", "screenai"]
    ] as const) {
      await act(async () => {
        select!.value = engine;
        select!.dispatchEvent(new Event("change", { bubbles: true }));
        await flushAsyncWork();
        vi.advanceTimersByTime(200);
        await flushAsyncWork();
      });
      expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
        basicOcrEngine: engine,
        useOnlineOcr: engine === "glens",
        ocr1: expectedStability,
        ocr2: engine,
        ocr1_advanced: "oneocr",
        ocr2_advanced: "bing",
      }));
    }

    await act(async () => {
      container.querySelector<HTMLInputElement>("#ocr-advanced-toggle")!.click();
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });
    expect(container.querySelector("#ocr-basic-engine")).toBeNull();
    expect(sendMock).toHaveBeenLastCalledWith("ocr.save-ocr-config", expect.objectContaining({
      advancedMode: true,
      basicOcrEngine: "screenai",
      ocr1: "oneocr",
      ocr2: "bing",
      useOnlineOcr: false,
    }));
  });

  it("migrates legacy useOnlineOcr to Google Lens in Basic Mode", async () => {
    invokeMock.mockImplementation(async (channel: string) => channel === "ocr.get-ocr-config" ? {
      advancedMode: false, useOnlineOcr: true
    } : null);
    await act(async () => {
      root.render(<I18nProvider><OCRTab active={false} /></I18nProvider>);
      await flushAsyncWork();
    });
    expect(container.querySelector<HTMLSelectElement>("#ocr-basic-engine")?.value).toBe("glens");
  });

  it("loads and persists advanced OCR debug logging", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          advanced_debug_logging: true
        };
      }
      return null;
    });

    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    const toggle = container.querySelector(
      "#advanced-debug-logging"
    ) as HTMLInputElement;
    expect(toggle).toBeInstanceOf(HTMLInputElement);
    expect(toggle.checked).toBe(true);

    await act(async () => {
      toggle.click();
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });

    expect(sendMock).toHaveBeenCalledWith(
      "ocr.save-ocr-config",
      expect.objectContaining({
        advanced_debug_logging: false
      })
    );
  });

  it("loads, validates, and persists shared CPU core parking and ONNX thread limits", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-ocr-config") {
        return {
          processPriority: "below_normal",
          cpuParkingMode: "background_cores",
          cpuParkingCores: "",
          onnxMaxThreads: 2
        };
      }
      if (channel === "ocr.get-cpu-info") {
        return {
          logicalCores: 16,
          efficiencyCoreCount: 8,
          hasEfficiencyCores: true,
          llcGroupCount: 1,
          hasMultipleCcds: false,
          backgroundCores: [8, 9, 10, 11, 12, 13, 14, 15],
          backgroundStrategy: "efficiency_cores"
        };
      }
      return null;
    });

    await act(async () => {
      root.render(<OCRTab active={false} />);
      await flushAsyncWork();
    });

    const parkingSelect = container.querySelector(
      "#cpu-parking-mode"
    ) as HTMLSelectElement;
    const threadsSelect = container.querySelector(
      "#onnx-max-threads"
    ) as HTMLSelectElement;
    expect(parkingSelect).toBeInstanceOf(HTMLSelectElement);
    expect(parkingSelect.value).toBe("background_cores");
    expect(threadsSelect.value).toBe("2");
    expect(container.querySelector("#cpu-parking-cores")).toBeNull();
    expect(container.textContent).toContain("16 logical CPUs detected (8 E-cores)");
    expect(container.textContent).toContain("8-15");

    await act(async () => {
      parkingSelect.value = "custom";
      parkingSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
    });

    const coresInput = container.querySelector(
      "#cpu-parking-cores"
    ) as HTMLInputElement;
    expect(coresInput).toBeInstanceOf(HTMLInputElement);

    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    )?.set;
    await act(async () => {
      valueSetter?.call(coresInput, "8-11, 14");
      coresInput.dispatchEvent(new Event("input", { bubbles: true }));
      threadsSelect.value = "4";
      threadsSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await flushAsyncWork();
      vi.advanceTimersByTime(200);
      await flushAsyncWork();
    });

    expect(container.textContent).toContain("Targeting 5 logical CPU(s): 8-11, 14");
    expect(sendMock).toHaveBeenLastCalledWith(
      "ocr.save-ocr-config",
      expect.objectContaining({
        processPriority: "below_normal",
        cpuParkingMode: "custom",
        cpuParkingCores: "8-11, 14",
        onnxMaxThreads: 4
      })
    );
  });

  it("hydrates recent OCR logs on mount and formats native duplicate skip logs", async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-recent-logs") {
        return [
          "[rust:ocr] Started native Rust OCR session (scene: Game, auto, ScreenAI OCR -> Google Lens, 0.5s).",
          "[rust:ocr] OCR Run 2: Text recognized in 0.140s using Google Lens (total 182ms, capture 2ms, pass1 40ms): こんにちは"
        ];
      }
      return null;
    });

    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });

    const toggle = container.querySelector<HTMLButtonElement>("#ocr-console-toggle")!;
    await act(async () => {
      toggle.click();
      await flushAsyncWork();
    });

    const emitOcrLog = (line: string) => {
      for (const listener of ipcListeners.get("ocr-log") ?? []) listener({}, line);
    };
    await act(async () => {
      emitOcrLog("[rust:ocr] Skipped duplicate OCR result in 0.035s using ScreenAI OCR (total 38ms): こんにちは");
      emitOcrLog("[rust:ocr] Skipped duplicate OCR result in 0.036s using ScreenAI OCR (total 39ms): こんにちは");
    });

    const written = terminalMocks.write.mock.calls.map(([data]) => data).join("");
    const plain = written.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    expect(plain).toContain("Started native Rust OCR session (scene: Game, auto, ScreenAI OCR -> Google Lens, 0.5s).");
    expect(written).toContain("\x1b[92mOCR Run 2: Text recognized in 0.140s using Google Lens");
    expect(written).toContain("\x1b[33mSkipped duplicate OCR result in 0.035s using ScreenAI OCR");
    expect(written).toContain("x2");
  });

  it("shows live scan speed and resource usage in the statusbar and Diagnostics panel", async () => {
    const mib = 2 ** 20;
    const telemetryPayload = {
      running: true,
      paused: false,
      mode: "auto",
      twoPass: true,
      autoActivity: "watching",
      intervalMs: 200,
      overBudget: true,
      firstEngine: "screenai",
      secondEngine: "glens",
      lastEngine: "glens",
      lastOutcome: "delivered",
      lastFrameSize: [1920, 1080],
      lastCropSize: [1200, 240],
      lastScanAtMs: Date.now(),
      sampleCount: 6,
      timings: {
        lastScanMs: 245,
        avgScanMs: 230,
        lastCaptureMs: 2.5,
        avgCaptureMs: 2.3,
        lastFirstPassMs: 42,
        avgFirstPassMs: 40,
        lastSecondPassMs: 198,
        avgSecondPassMs: 185,
        lastOcrMs: 240,
        avgOcrMs: 225
      },
      activity: {
        activeDutyPercent: 64.5,
        scansPerSec: 2.2,
        inferencesPerSec: 1.1,
        capturedFrames: 50,
        unchangedFrames: 25,
        unchangedSkipPercent: 50,
        inferenceCalls: 30,
        deliveredResults: 12,
        skippedDuplicates: 3,
        skippedBlackHole: 0
      },
      resources: {
        cpuPercent: 4.8,
        ocrWorkerCpuPercent: 3.9,
        hostCpuPercent: 1.1,
        screenaiCpuPercent: 3.7,
        hostRamBytes: 110 * mib,
        screenaiRamBytes: 142 * mib,
        totalRamBytes: 252 * mib,
        ocrModelsRamBytes: 142 * mib,
        ocrModelsFileBytes: 40 * mib,
        logicalCores: 16,
        models: [
          {
            id: "screenai_worker",
            category: "ocr",
            name: "ScreenAI",
            detail: "Rust · TFLite worker",
            instances: 1,
            fileBytes: 40 * mib,
            estimatedRamBytes: 142 * mib,
            idleSeconds: 2,
            unloadsOnIdle: true,
            storage: "ram"
          }
        ]
      }
    };

    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "ocr.get-running-state") return { isRunning: true, mode: "auto" };
      if (channel === "ocr.get-telemetry") return telemetryPayload;
      return null;
    });

    await act(async () => {
      root.render(<I18nProvider><OCRTab active /></I18nProvider>);
      await flushAsyncWork();
    });

    const strip = container.querySelector<HTMLButtonElement>("#ocr-telemetry-toggle");
    expect(strip).not.toBeNull();
    expect(strip!.classList.contains("is-warning")).toBe(true);
    expect(strip!.textContent).toContain("230 ms");
    expect(strip!.textContent).toContain("4.8%");
    expect(strip!.textContent).toContain("142 MiB");

    await act(async () => {
      strip!.click();
      await flushAsyncWork();
    });

    const diagnostics = container.querySelector<HTMLElement>("#ocr-tools-panel-diagnostics")!;
    expect(diagnostics.hidden).toBe(false);
    expect(diagnostics.textContent).toContain("Performance & resources");
    expect(diagnostics.textContent).toContain("Slower than interval");
    expect(diagnostics.textContent).toContain("64.5%");
    expect(diagnostics.textContent).toContain("ScreenAI worker 3.7%");
    expect(diagnostics.textContent).toContain("GSM + OCR 252 MiB");
    expect(diagnostics.textContent).toContain("Pass 1 (ScreenAI OCR): 40 ms");
    expect(diagnostics.textContent).toContain("Pass 2 (Google Lens): 185 ms");
    expect(diagnostics.textContent).toContain("Crop: 1,200×240");
    expect(diagnostics.textContent).toContain("Duplicates skipped: 3");
    expect(diagnostics.textContent).toContain("Rust · TFLite worker");

    await act(async () => {
      strip!.click();
      await flushAsyncWork();
    });
    expect(container.querySelector<HTMLElement>("#ocr-view-capture")!.hidden).toBe(false);
  });
});
