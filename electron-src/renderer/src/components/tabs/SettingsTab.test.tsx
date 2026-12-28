// @vitest-environment jsdom

import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../../i18n";
import { applyTheme, DEFAULT_THEME, getShowTitlebarThemeButton, setShowTitlebarThemeButton } from "../../lib/theme";
import { SettingsTab } from "./SettingsTab";
import { DesktopFind } from "../DesktopFind";
import type { SettingsViewRequest } from "../../types/settings";

const invokeMock = vi.fn();
const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

function SearchableSettings({ onNavigateTab = vi.fn(), onOpenSetup = vi.fn(), onReader = vi.fn(), onSectionChange }:
  Partial<React.ComponentProps<typeof DesktopFind>> & Pick<React.ComponentProps<typeof SettingsTab>, "onSectionChange">) {
  const [open, setOpen] = React.useState(false);
  const [request, setRequest] = React.useState<SettingsViewRequest>();
  return (
    <>
      <button type="button" id="open-find" onClick={() => setOpen(true)} />
      <SettingsTab active requestedView={request} onSectionChange={onSectionChange} />
      {open && <DesktopFind onClose={() => setOpen(false)} onNavigateTab={onNavigateTab} onReader={onReader}
        onOpenSetup={onOpenSetup} onSettings={setRequest} />}
    </>
  );
}

describe("SettingsTab and Find", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    listeners.clear();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") {
        return {};
      }
      if (channel === "settings.saveSettings") return { success: true };
      if (channel === "settings.getUpdateStatus") {
        return null;
      }
      if (channel === "data.getCurrentDir") {
        return "C:\\Data\\GameSentenceMiner";
      }
      if (channel === "data.getDefaultDir") {
        return "C:\\Users\\Tester\\AppData\\Roaming\\GameSentenceMiner";
      }
      if (channel === "data.getPointerPath") {
        return "C:\\Users\\Tester\\.config\\GameSentenceMiner\\data_dir.json";
      }
      if (channel === "data.relocate") {
        return { success: false, canceled: true };
      }
      if (channel === "data.restoreDefault") {
        return { success: false, canceled: true };
      }
      if (channel === "settings.selectDatabaseBackupDirectory") {
        return { canceled: false, directory: "D:\\GSM Backups" };
      }
      return {};
    });

    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke: invokeMock,
        send: vi.fn(),
        on: (channel: string, callback: (...args: unknown[]) => void) => {
          const callbacks = listeners.get(channel) ?? [];
          callbacks.push(callback);
          listeners.set(channel, callbacks);
          return () => {
            listeners.set(
              channel,
              (listeners.get(channel) ?? []).filter((entry) => entry !== callback)
            );
          };
        }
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
    vi.unstubAllGlobals();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = false;
  });

  const findSettings = async (term: string) => {
    if (!container.querySelector("#settings-hub-search")) {
      await act(async () => container.querySelector<HTMLButtonElement>("#open-find")!.click());
    }
    const input = container.querySelector<HTMLInputElement>("#settings-hub-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, term);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  };
  const pressSearchKey = (key: string, isComposing = false) => act(async () => {
    container.querySelector("#settings-hub-search")!.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing }),
    );
  });

  it("focuses a control on Enter, ignores composing text and dismisses without navigation", async () => {
    const navigate = vi.fn();
    await act(async () => root.render(<I18nProvider><SearchableSettings onNavigateTab={navigate} /></I18nProvider>));
    const input = await findSettings("app language");
    expect(document.activeElement).toBe(input);
    await pressSearchKey("Enter", true);
    expect(input.value).toBe("app language");
    await pressSearchKey("Enter");
    expect(document.activeElement?.id).toBe("locale-select");
    expect(container.querySelector("#settings-hub-search")).toBeNull();
    await findSettings("no-such-option-9876");
    expect(container.querySelector(".settings-hub-results-header")?.textContent).toContain("No matches");
    await pressSearchKey("Enter");
    await pressSearchKey("Escape");
    expect(container.querySelector("#settings-hub-search")).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("offers common reader actions and opens saved games by name without listing helper scenes", async () => {
    const onReader = vi.fn();
    const fallback = invokeMock.getMockImplementation()!;
    const game = { id: "a", name: "夜空の夢" };
    invokeMock.mockImplementation(async (channel, ...args) =>
      channel === "obs.getScenes" ? [game, { id: "b", name: "GSM HELPER" }] : fallback(channel, ...args));
    await act(async () => root.render(<I18nProvider><SearchableSettings onReader={onReader} /></I18nProvider>));
    await findSettings("");
    expect(container.querySelector(".settings-directory-item strong")?.textContent).toBe("Choose a game");
    await pressSearchKey("ArrowDown");
    await pressSearchKey("Enter");
    expect(onReader).toHaveBeenCalledWith({ kind: "add" });
    await findSettings("fix capture");
    await pressSearchKey("Enter");
    expect(onReader).toHaveBeenCalledWith({ kind: "capture" });
    await findSettings("GSM HELPER");
    expect(container.querySelector("#settings-directory-results")?.textContent).not.toContain("GSM HELPER");
    await findSettings("夜空");
    await pressSearchKey("Enter");
    expect(onReader).toHaveBeenLastCalledWith({ kind: "game", scene: game });
    expect(container.querySelector("#settings-hub-search")).toBeNull();
  });

  it("offers one overlay OCR result alongside the OCR workspace", async () => {
    const navigate = vi.fn();
    await act(async () => root.render(<I18nProvider><SearchableSettings onNavigateTab={navigate} /></I18nProvider>));
    await findSettings("ocr");
    const titles = () => Array.from(container.querySelectorAll(".settings-directory-item strong"), title => title.textContent);
    expect(titles()).toEqual(["OCR", "Overlay OCR and capture"]);
    await pressSearchKey("ArrowDown");
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("Overlay OCR");
    await pressSearchKey("ArrowUp");
    await pressSearchKey("Enter");
    expect(navigate).toHaveBeenCalledWith("ocr");
    await findSettings("logs");
    await pressSearchKey("Enter");
    expect(navigate).toHaveBeenCalledWith("console");
    await findSettings("text processing");
    await pressSearchKey("Enter");
    expect(navigate).toHaveBeenCalledWith("textprocessing");
  });

  it("respects platform gates and finds the setup guide by name", async () => {
    const open = vi.fn();
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "darwin", shell: "tauri", pythonBackend: false } });
    await act(async () => root.render(<I18nProvider><SearchableSettings onNavigateTab={vi.fn()} onOpenSetup={open} /></I18nProvider>));
    for (const term of ["speech", "texthook", "capture card", "python"]) {
      await findSettings(term);
      expect(container.querySelector("#settings-directory-results")?.textContent).not.toMatch(/Speech Recognition|Texthook \/ Agent|Python & debug/);
    }
    await findSettings("setup guide");
    await pressSearchKey("Enter");
    expect(open).toHaveBeenCalledOnce();
  });

  it("opens the Anki assistant by task or preset name and preserves search when the dialog closes", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri", pythonBackend: false } });
    const navigate = vi.fn();
    await act(async () => root.render(<I18nProvider>
      <SearchableSettings onNavigateTab={navigate} />
    </I18nProvider>));
    for (const query of ["Anki setup", "Lapis", "Kiku", "Senren"]) {
      const input = await findSettings(query);
      expect(container.querySelector(".settings-directory-item strong")?.textContent).toBe("Set up recommended Anki cards");
      await pressSearchKey("Enter");
      if (query === "Anki setup") expect(invokeMock).toHaveBeenCalledWith("settings.mining.recommendedAnki");
      else expect(invokeMock).toHaveBeenCalledWith("settings.mining.recommendedAnki", { preset: query.toLowerCase() });
      if (query === "Kiku") expect(container.querySelector("#settings-directory-results")?.textContent).toContain("Anki field grouping");
      expect(input.value).toBe(query);
    }
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "settings.mining.recommendedAnki")).toHaveLength(4);
    await pressSearchKey("Escape");
    expect(navigate).not.toHaveBeenCalled();
    expect(container.querySelector("#settings-hub-search")).toBeNull();
  });

  it("routes external input searches to Capture and keeps the two editors independent", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "linux", shell: "tauri", pythonBackend: false } });
    const onSectionChange = vi.fn();
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.mining.read") return {
        target: "Default", active: "Default", profiles: [{ name: "Default", parent: null, scenes: [] }],
        fields: Object.entries({
          "general.use_websocket": true, "general.use_clipboard": false,
          "general.use_both_clipboard_and_websocket": false, "general.single_port": 7275,
          "general.websocket_sources": [{ uri: "ws://private.example", name: "Private tool", enabled: true }],
          "general.native_language": "en", "anki.note_type": "Basic",
        }).map(([path, value]) => ({ path, value, options: [], pinned: false, range: null })),
      };
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<I18nProvider><SearchableSettings onSectionChange={onSectionChange} /></I18nProvider>));
    for (const query of ["external source", "clipboard", "WebSocket sources", "general.use_websocket", "GSM unified port"]) {
      await findSettings(query);
      const result = container.querySelector('[role="option"][aria-selected="true"]')!;
      expect(result.querySelector("strong")?.textContent, query).toBe("External sources");
      expect(result.querySelector(".settings-owner-pill")?.textContent).toBe("Capture");
      expect(container.querySelector("#settings-directory-results")?.textContent).not.toContain("Matching mining settings");
    }
    await pressSearchKey("Enter");
    expect(onSectionChange).toHaveBeenLastCalledWith("external-sources");
    const sources = container.querySelector(".external-source-fields")!;
    expect(sources.closest("[hidden]")).toBeNull();
    expect(sources.textContent).toContain("Private tool");
    expect(container.querySelector("#mining-search")).toBeNull();
    await findSettings("card mining");
    await pressSearchKey("Enter");
    expect(onSectionChange).toHaveBeenLastCalledWith("mining");
    expect(sources.closest("[hidden]")).toBeTruthy();
    expect(container.querySelector("#mining-target")?.closest("[hidden]")).toBeNull();
    expect(container.querySelectorAll('[id="mining-field-general.single_port"]')).toHaveLength(1);
    await findSettings("clipboard");
    await pressSearchKey("Enter");
    expect(sources.closest("[hidden]")).toBeNull();
    expect(container.querySelector("#mining-target")?.closest("[hidden]")).toBeTruthy();
  });

  it("finds mining fields using metadata only and opens the same filtered fields", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri", pythonBackend: false } });
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel === "settings.mining.read") return {
        target: "Default", active: "Default", profiles: [{ name: "Default", parent: null, scenes: [] }],
        fields: ["audio.beginning_offset", "audio.end_offset", "audio.enabled"].map(path => ({
          path, value: path === "audio.enabled" ? true : 0, baseValue: "unsearchable-private-value",
          options: [], pinned: false, range: null,
        })),
      };
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<I18nProvider><SearchableSettings /></I18nProvider>));
    expect(invokeMock).not.toHaveBeenCalledWith("settings.mining.read", expect.anything());
    await findSettings("unsearchable-private-value");
    expect(container.querySelector("#settings-directory-results")?.textContent).toBe("");
    await findSettings("audio offset");
    const selected = container.querySelector('[role="option"][aria-selected="true"]')!;
    expect(selected.textContent).toContain("Matching mining settings (2)");
    expect(selected.textContent).not.toContain("unsearchable-private-value");
    await pressSearchKey("Enter");
    expect(container.querySelector<HTMLInputElement>("#mining-search")?.value).toBe("audio offset");
    expect(document.activeElement?.id).toBe("mining-search");
    expect(document.getElementById("mining-field-audio.beginning_offset")).toBeTruthy();
    expect(document.getElementById("mining-field-audio.enabled")).toBeNull();
  });

  it.each([
    ["pomodoro", "tools-pomodoro"], ["overlay hotkeys", "interaction-hotkeys"],
    ["furigana", "reading-readings"], ["tokenizer", "system-tokenizer"],
    ["controller menu", "gamepad-quick-actions"], ["vn guide", "tools-guide"],
    ["overlay ocr", "capture-source"], ["overlay profiles", "system-profiles"],
  ])("opens the matching overlay section for %s", async (term, page) => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri", pythonBackend: false } });
    await act(async () => root.render(<I18nProvider><SearchableSettings /></I18nProvider>));
    await findSettings(term);
    const overlay = container.querySelector<HTMLButtonElement>('.settings-directory-item button:has(.settings-owner-pill--overlay)')!;
    expect(overlay, term).toBeTruthy();
    await act(async () => overlay.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.openOverlaySettings", { page });
  });

  it("opens the general overlay window for a broad search", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri", pythonBackend: false } });
    await act(async () => root.render(<I18nProvider><SearchableSettings /></I18nProvider>));
    const native = vi.fn().mockResolvedValue({ success: true });
    vi.stubGlobal("__GSM_INVOKE__", native);
    await findSettings("overlay");
    await pressSearchKey("Enter");
    expect(native).toHaveBeenCalledWith("overlay_lifecycle", { request: { action: "openSettings" } });
  });

  it("keeps a failed overlay search action available to retry", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri", pythonBackend: false } });
    let offline = true;
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (offline && channel === "settings.openOverlaySettings") throw new Error("window unavailable");
      return fallback(channel, ...args);
    });
    await act(async () => root.render(<I18nProvider><SearchableSettings /></I18nProvider>));
    const input = await findSettings("pomodoro");
    await pressSearchKey("Enter");
    expect(container.querySelector(".ws-notice")?.textContent).toContain("Couldn’t open Overlay Settings");
    expect(input.value).toBe("pomodoro");
    offline = false;
    await pressSearchKey("Enter");
    expect(container.querySelector(".ws-notice")).toBeNull();
  });

  it("uses the standalone Dictionary workspace when navigating from search", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri" } });
    const nativeInvoke = vi.fn().mockResolvedValue({ reader: "yomitan", browserImport: { supported: false } });
    Object.defineProperty(window, "__GSM_INVOKE__", { configurable: true, value: nativeInvoke });
    try {
      const section = vi.fn();
      await act(async () => root.render(<I18nProvider><SearchableSettings onSectionChange={section} /></I18nProvider>));
      expect(container.querySelector("#settings-nav-dictionary")).toBeNull();
      await findSettings("dictionary");
      const result = Array.from(container.querySelectorAll(".settings-directory-item"))
        .find(item => item.querySelector("strong")?.textContent === "Dictionary")!;
      await act(async () => result.querySelector<HTMLButtonElement>("button")!.click());
      expect(section).toHaveBeenLastCalledWith("dictionary");
      expect(container.querySelector(".settings-desk .ws-sidebar")).toBeNull();
      expect(document.activeElement?.id).toBe("settings-view-dictionary");
      expect(nativeInvoke).toHaveBeenCalledWith("dictionary_service", { request: { action: "settings" } });
    } finally {
      Reflect.deleteProperty(window, "__GSM_INVOKE__");
    }
  });

  it("switches Capture/OBS controls immediately and saves a native video preset together", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri" } });
    const fallback = invokeMock.getMockImplementation()!;
    let enabled = true;
    let finishInstall!: () => void;
    const installing = new Promise<void>(resolve => { finishInstall = resolve; });
    const values: Record<string, unknown> = {
      "native_capture.fps": 15, "native_capture.max_height": 0, "native_capture.crf": 23, "native_capture.audio": true,
      "obs.capture_magpie_output": false, "obs.host": "localhost", "obs.recording_fps": 24, "obs.replay_buffer_duration_seconds": 90,
      "obs.automatically_manage_replay_buffer": true, "obs.replay_buffer_enabled": true, "obs.disable_recording": false,
    };
    const snapshot = () => ({ active: "Default", target: null, profiles: [],
      fields: Object.entries(values).map(([path, value]) => ({ path, value, global: true, pinned: false })) });
    invokeMock.mockImplementation(async (channel, arg) => {
      if (channel === "obs.native.setEnabled") {
        if (!arg) await installing;
        enabled = arg;
      }
      if (channel === "obs.native.preference" || channel === "obs.native.setEnabled") return { active: enabled, enabled };
      if (channel === "settings.mining.read") return snapshot();
      if (channel === "settings.mining.apply") {
        for (const edit of arg.changes) values[edit.path] = edit.value;
        return snapshot();
      }
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const tab = container.querySelector<HTMLButtonElement>("#settings-nav-obs")!;
    expect(tab.textContent).toBe("Capture/OBS");
    await act(async () => tab.click());
    const page = container.querySelector("#settings-view-obs")!;
    const toggle = page.querySelector<HTMLInputElement>("#obs-capture-enabled")!;
    expect(toggle.checked).toBe(false);
    expect(page.textContent).toContain("GSM downloads OBS if needed");
    const preset = () => page.querySelector<HTMLSelectElement>(".native-capture-fields select")!;
    expect(preset().value).toBe("balanced");
    const magpie = Array.from(page.querySelectorAll("label")).find(label => label.textContent?.includes("Magpie"))!
      .querySelector("input")!;
    expect(magpie.checked).toBe(false);
    expect(page.querySelector('[id="mining-field-obs.host"]')).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("obs.runtime.status");
    await act(async () => {
      magpie.click();
      preset().value = "animated";
      preset().dispatchEvent(new Event("change", { bubbles: true }));
    });
    // Switching pages during the debounce must preserve the draft.
    await act(async () => toggle.click());
    expect(invokeMock).toHaveBeenCalledWith("obs.native.setEnabled", false);
    expect(toggle.disabled).toBe(true);
    await act(async () => {
      for (const listener of listeners.get("obs.runtime.progress") ?? []) {
        listener({}, { phase: "downloading", progress: 0.4 });
      }
    });
    expect(page.querySelector("progress")?.value).toBe(0.4);
    await act(async () => finishInstall());
    expect(page.querySelector("progress")).toBeNull();
    expect(toggle.checked).toBe(true);
    expect(preset()).toBeNull();
    expect(page.querySelector('[id="mining-field-obs.host"]')).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("obs.runtime.status");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 475)); });
    expect(invokeMock).toHaveBeenCalledWith("settings.mining.apply", {
      view: "capture", target: null, op: "edit", changes: [
        expect.objectContaining({ path: "obs.capture_magpie_output", value: true }),
        expect.objectContaining({ path: "native_capture.fps", value: 30 }),
        expect.objectContaining({ path: "native_capture.max_height", value: 1080 }),
        expect.objectContaining({ path: "native_capture.crf", value: 18 }),
      ],
    });
    expect(values["obs.recording_fps"]).toBe(24);
    expect(values["obs.replay_buffer_duration_seconds"]).toBe(90);
    await act(async () => toggle.click());
    expect(toggle.checked).toBe(false);
    expect(preset().value).toBe("animated");
    const resolution = page.querySelectorAll<HTMLSelectElement>(".native-capture-fields select")[1];
    await act(async () => {
      resolution.value = "720";
      resolution.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(preset().value).toBe("custom");
  });

  it("supports automatic and custom FPS modes in native capture settings", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri" } });
    const fallback = invokeMock.getMockImplementation()!;
    const values: Record<string, unknown> = {
      "native_capture.fps_mode": "auto", "native_capture.fps": 15, "native_capture.max_height": 0, "native_capture.crf": 23, "native_capture.audio": true,
      "obs.capture_magpie_output": false, "obs.replay_buffer_duration_seconds": 300,
      "obs.automatically_manage_replay_buffer": true, "obs.replay_buffer_enabled": true, "obs.disable_recording": false,
    };
    const snapshot = () => ({
      active: "Default", target: null, captureSettingsScope: "global",
      autoCaptureFps: 5, autoCaptureReason: "static", animatedLockFps: null,
      profiles: [{ name: "Default", parent: null, scenes: [] }],
      fields: Object.entries(values).map(([path, value]) => ({ path, value, global: true, pinned: false })),
    });
    invokeMock.mockImplementation(async (channel, arg) => {
      if (channel === "obs.native.preference") return { active: true, enabled: true };
      if (channel === "settings.mining.read") return snapshot();
      if (channel === "settings.mining.apply") {
        for (const edit of arg.changes ?? []) values[edit.path] = edit.value;
        return snapshot();
      }
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    await act(async () => container.querySelector<HTMLButtonElement>("#settings-nav-obs")!.click());
    const page = container.querySelector("#settings-view-obs")!;
    const modeSelect = page.querySelector<HTMLSelectElement>("#native-capture-fps-mode")!;
    const fpsInput = () => page.querySelector<HTMLInputElement>('.native-capture-fields input[type="number"]')!;
    expect(modeSelect.value).toBe("auto");
    expect(fpsInput().disabled).toBe(true);
    expect(page.textContent).toContain("recording at 5 FPS for static screenshots");

    await act(async () => {
      modeSelect.value = "custom";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(fpsInput().disabled).toBe(false);
  });

  it("preserves mining edits across direct sidebar requests", async () => {
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri" } });
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => channel === "settings.mining.read"
      ? { active: "Default", target: "Default", profiles: [{ name: "Default", parent: null, scenes: [] }],
          fields: [{ path: "audio.enabled", value: true, baseValue: true, pinned: false }] }
      : fallback(channel));
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    expect(invokeMock).not.toHaveBeenCalledWith("settings.mining.read", expect.anything());
    await act(async () => root.render(<I18nProvider><SettingsTab active requestedView={{ view: "mining" }} /></I18nProvider>));
    const input = container.querySelector<HTMLInputElement>('[id="mining-field-audio.enabled"]')!;
    expect(input.closest("[hidden]")).toBeNull();
    await act(async () => root.render(<I18nProvider><SettingsTab active requestedView={{ view: "settings" }} /></I18nProvider>));
    expect(input.closest("[hidden]")).toBeTruthy();
    await act(async () => root.render(<I18nProvider><SettingsTab active requestedView={{ view: "mining" }} /></I18nProvider>));
    expect(container.querySelector('[id="mining-field-audio.enabled"]')).toBe(input);

    const search = container.querySelector<HTMLInputElement>("#mining-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "audio");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active requestedView={{ view: "settings" }} /></I18nProvider>));
    await act(async () => root.render(<I18nProvider>
      <SettingsTab active requestedView={{ view: "mining", destination: { root: "", subtab: "" } }} />
    </I18nProvider>));
    expect(container.querySelector<HTMLInputElement>("#mining-search")?.value).toBe("audio");
    await act(async () => root.render(<I18nProvider>
      <SettingsTab active requestedView={{ view: "mining", destination: { root: "key_settings", subtab: "" } }} />
    </I18nProvider>));
    expect(container.querySelector<HTMLInputElement>("#mining-search")?.value).toBe("");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.openGSMSettings");
  });

  it("turns off active-game mode when startup is enabled from desktop settings", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") return { runOverlayWithActiveGame: true, runOverlayOnStartup: false };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const select = container.querySelector<HTMLSelectElement>("#settings-overlay-start-mode")!;
    expect(select.value).toBe("game");
    await act(async () => {
      select.value = "startup";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", expect.objectContaining({
      runOverlayOnStartup: true,
      runOverlayWithActiveGame: false,
    }));
  });

  it("turns off startup mode when active-game overlay mode is enabled from desktop settings", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") return { runOverlayWithActiveGame: false, runOverlayOnStartup: true };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const select = container.querySelector<HTMLSelectElement>("#settings-overlay-start-mode")!;
    expect(select.value).toBe("startup");
    await act(async () => {
      select.value = "game";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", expect.objectContaining({
      runOverlayWithActiveGame: true,
      runOverlayOnStartup: false,
    }));
  });

  it("saves and restores the blanket seasonal opt out while keeping the chosen theme", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "settings.getSettings") return { seasonalEffectsDisabled: true, theme: "solarized-light" };
      if (channel === "settings.saveSettings") return { success: true, settings: payload };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const toggle = container.querySelector<HTMLInputElement>("#disable-seasonal-effects")!;
    expect(toggle.checked).toBe(true);
    await act(async () => toggle.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", expect.objectContaining({
      seasonalEffectsDisabled: false,
    }));
    expect(container.querySelector<HTMLSelectElement>("#theme-select")!.value).toBe("solarized-light");
    expect(toggle.checked).toBe(false);
  });

  it("toggles titlebar quick theme button visibility and syncs theme changes from the titlebar", async () => {
    setShowTitlebarThemeButton(true);
    applyTheme(DEFAULT_THEME);
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "settings.getSettings") {
        return { showTitlebarThemeButton: true, theme: "gsm-dark" };
      }
      if (channel === "settings.saveSettings") return { success: true, settings: payload };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));

    const toggle = container.querySelector<HTMLInputElement>("#show-titlebar-theme-button")!;
    expect(toggle.checked).toBe(true);
    await act(async () => toggle.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", expect.objectContaining({
      showTitlebarThemeButton: false,
    }));
    expect(toggle.checked).toBe(false);
    expect(getShowTitlebarThemeButton()).toBe(false);

    const themeSelect = container.querySelector<HTMLSelectElement>("#theme-select")!;
    expect(themeSelect.value).toBe("gsm-dark");
    await act(async () => {
      applyTheme("dracula");
    });
    expect(themeSelect.value).toBe("dracula");
    setShowTitlebarThemeButton(true);
  });

  it("shows Metal Slime icon style options only in dev builds", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "settings.getSettings") return { iconStyle: "gsm", isDev: false };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const prodOptions = Array.from(
      container.querySelectorAll<HTMLOptionElement>("#icon-style option"),
    ).map((opt) => opt.value);
    expect(prodOptions).not.toContain("gsm_rare_metal_slime");
    expect(prodOptions).not.toContain("gsm_rare_metal_slime[tray]");

    invokeMock.mockImplementation(async (channel: string, payload?: unknown) => {
      if (channel === "settings.getSettings") return { iconStyle: "gsm", isDev: true };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active={false} /></I18nProvider>));
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const devOptions = Array.from(
      container.querySelectorAll<HTMLOptionElement>("#icon-style option"),
    ).map((opt) => opt.value);
    expect(devOptions).toContain("gsm_rare_metal_slime");
    expect(devOptions).toContain("gsm_rare_metal_slime[tray]");
  });

  it("opens GPU controls in their own settings section", async () => {
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    await act(async () => container.querySelector<HTMLButtonElement>("#settings-nav-gpu")!.click());
    expect(container.querySelector<HTMLElement>("#settings-view-gpu")!.hidden).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("settings.gpu", { refresh: true });
  });

  it("samples Windows resource usage on demand and totals the helper rows", async () => {
    const nativeInvoke = vi.fn().mockResolvedValue([
      { group: "desktop", cpuPercent: 1, privateWorkingSetBytes: 128 * 2 ** 20 },
      { group: "webview", cpuPercent: 2, privateWorkingSetBytes: 512 * 2 ** 20 },
    ]);
    Object.defineProperty(window, "gsmEnv", {
      configurable: true,
      value: { platform: "win32", shell: "tauri" },
    });
    Object.defineProperty(window, "__GSM_INVOKE__", {
      configurable: true,
      value: nativeInvoke,
    });
    try {
      await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
      expect(nativeInvoke).not.toHaveBeenCalled();
      await act(async () => container.querySelector<HTMLButtonElement>("#settings-nav-resources")!.click());
      expect(nativeInvoke).toHaveBeenCalledWith("desktop_resource_usage", {});
      const totals = container.querySelector(".settings-resource-table tfoot")!;
      expect(totals.textContent).toBe("GSM total3%640 MiB");
      await act(async () => container.querySelector<HTMLButtonElement>("#settings-nav-general")!.click());
      expect(container.querySelector(".settings-resource-table")).toBeNull();
    } finally {
      Reflect.deleteProperty(window, "__GSM_INVOKE__");
    }
  });

  it("shows memory attribution without adding it to the process totals", async () => {
    const mib = 2 ** 20;
    const nativeInvoke = vi.fn(async (command: string) => command === "desktop_hachidori_memory" ? {
      heapBytes: 200 * mib,
      useLessRamByDefault: false,
      dictionaries: [{ id: "example", title: "Example Dictionary", residentHashBytes: 48 * mib, hashIndexStorage: "resident" }],
    } : {
      groups: [
        { group: "desktop", cpuPercent: 1, privateWorkingSetBytes: 128 * mib, privateCommitBytes: 192 * mib },
        { group: "webview", cpuPercent: 2, privateWorkingSetBytes: 512 * mib, privateCommitBytes: 640 * mib,
          processes: [{ pid: 42, kind: "extension", windowLabels: [], cpuPercent: 2, privateWorkingSetBytes: 512 * mib, privateCommitBytes: 640 * mib }] },
      ],
      models: [{ id: "sudachi", name: "Sudachi", category: "dictionary", detail: "core", instances: 1, fileBytes: 192 * mib,
        estimatedRamBytes: null, idleSeconds: 3, unloadsOnIdle: true, storage: "mmap" }],
      extensions: [{ id: "example", name: "Hachidori", enabled: true, kind: "hachidori" }],
    });
    Object.defineProperty(window, "gsmEnv", { configurable: true, value: { platform: "win32", shell: "tauri" } });
    Object.defineProperty(window, "__GSM_INVOKE__", { configurable: true, value: nativeInvoke });
    try {
      await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
      await act(async () => container.querySelector<HTMLButtonElement>("#settings-nav-resources")!.click());
      expect(container.querySelector(".settings-resource-table tfoot")?.textContent).toBe("GSM total3%640 MiB832 MiB");
      expect(container.textContent).toContain("Extension renderer");
      expect(container.textContent).toContain("Sudachi");
      expect(nativeInvoke).not.toHaveBeenCalledWith("desktop_hachidori_memory", {});
      const inspect = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Inspect dictionary memory")!;
      await act(async () => inspect.click());
      expect(nativeInvoke).toHaveBeenCalledWith("desktop_hachidori_memory", {});
      expect(container.textContent).toContain("200 MiB");
      expect(container.textContent).toContain("Example Dictionary");
      expect(container.textContent).toContain("48 MiB");
    } finally {
      Reflect.deleteProperty(window, "__GSM_INVOKE__");
    }
  });

  it("moves Python tools into Settings without probing Python before the section opens", async () => {
    const openLogs = vi.fn();
    await act(async () => root.render(<I18nProvider><SettingsTab active onRequestConsole={openLogs} /></I18nProvider>));
    expect(invokeMock).not.toHaveBeenCalledWith("python.getPythonInfo");
    await act(async () => container.querySelector<HTMLButtonElement>("#settings-nav-python")!.click());
    expect(container.querySelector<HTMLElement>("#settings-view-python")!.hidden).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("python.getPythonInfo");
    await act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Open logs")!.click());
    expect(openLogs).toHaveBeenCalledOnce();
    expect(container.querySelector("#visible-tabs-selector")).toBeNull();
  });

  it("finds dependency recovery in search and ignores the retired Python tab preference", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === "settings.getSettings") return { visibleTabs: ["python", "speech", "console"] };
      return fallback(channel);
    });
    await act(async () => root.render(<I18nProvider><SearchableSettings /></I18nProvider>));
    await act(async () => container.querySelector<HTMLInputElement>("#start-console-minimized")!.click());
    expect(invokeMock).toHaveBeenCalledWith("settings.saveSettings", { startConsoleMinimized: true });
    expect(container.querySelector("#visible-tabs-selector")).toBeNull();
    await findSettings("reset dependencies");
    const result = Array.from(container.querySelectorAll(".settings-directory-item")).find(item => item.querySelector("strong")?.textContent === "Python & debug")!;
    await act(async () => result.querySelector<HTMLButtonElement>("button")!.click());
    expect(container.querySelector("#settings-hub-search")).toBeNull();
    expect(container.querySelector<HTMLElement>("#settings-view-python")!.hidden).toBe(false);
    expect(document.activeElement?.id).toBe("settings-view-python");
  });

  it("serializes edits and ignores stale fields returned from earlier saves", async () => {
    const fallback = invokeMock.getMockImplementation()!;
    let finish: (result: unknown) => void;
    const first = new Promise(resolve => { finish = resolve; });
    const writes: unknown[] = [];
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel !== "settings.saveSettings") return fallback(channel, ...args);
      writes.push(args[0]);
      return writes.length === 1 ? first : { success: true };
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const startup = container.querySelector<HTMLInputElement>("#start-console-minimized")!;
    const seasonal = container.querySelector<HTMLInputElement>("#disable-seasonal-effects")!;
    await act(async () => { startup.click(); });
    await act(async () => { startup.click(); seasonal.click(); });
    expect(writes).toEqual([{ startConsoleMinimized: true }]);
    expect(startup.checked).toBe(false);
    expect(seasonal.checked).toBe(true);
    await act(async () => finish({ success: true, settings: { startConsoleMinimized: true, seasonalEffectsDisabled: false } }));
    expect(writes[1]).toEqual({ startConsoleMinimized: false, seasonalEffectsDisabled: true });
    expect(startup.checked).toBe(false);
    expect(seasonal.checked).toBe(true);
  });

  it.each(["error", "rejected"])("keeps unsaved preferences visible and retries after a %s save", async failure => {
    let fail = true;
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel !== "settings.saveSettings") return fallback(channel, ...args);
      if (fail && failure === "error") throw new Error("write failed");
      return { success: !fail };
    });
    const render = (active: boolean) => act(async () => root.render(<I18nProvider><SettingsTab active={active} /></I18nProvider>));
    await render(true);
    const toggle = container.querySelector<HTMLInputElement>("#start-console-minimized")!;
    await act(async () => toggle.click());
    await render(false);
    await render(true);
    expect(toggle.checked).toBe(true);
    const alert = container.querySelector<HTMLElement>(".settings-preference-error")!;
    expect(alert.textContent).toContain("unsaved");
    fail = false;
    await act(async () => alert.querySelector("button")!.click());
    expect(container.querySelector(".settings-preference-error")).toBeNull();
    expect(invokeMock.mock.calls.filter(([channel]) => channel === "settings.saveSettings").map(([, payload]) => payload))
      .toEqual([{ startConsoleMinimized: true }, { startConsoleMinimized: true }]);
  });

  it("protects preferences after a failed load and lets users retry without saving defaults", async () => {
    let fail = true;
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel, ...args) => {
      if (channel !== "settings.getSettings") return fallback(channel, ...args);
      if (fail) throw new Error("read failed");
      return { startConsoleMinimized: true };
    });
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    expect(container.querySelector("#settings-view-general")?.hasAttribute("inert")).toBe(true);
    fail = false;
    await act(async () => container.querySelector<HTMLButtonElement>(".settings-preference-error button")!.click());
    expect(container.querySelector("#settings-view-general")?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector<HTMLInputElement>("#start-console-minimized")!.checked).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith("settings.saveSettings", expect.anything());
  });

  it("does not advertise retired pinning controls and still finds Stats preferences", async () => {
    const navigate = vi.fn();
    await act(async () => root.render(<I18nProvider><SearchableSettings onNavigateTab={navigate} /></I18nProvider>));
    await findSettings("pin tabs");
    expect(container.querySelector(".settings-directory-item")).toBeNull();
    await findSettings("stats target");
    await pressSearchKey("Enter");
    expect(navigate).toHaveBeenCalledWith("stats", "stats-target");
    expect(container.querySelector("#settings-view-layout")).toBeNull();
    await findSettings("stats view");
    await pressSearchKey("Enter");
    expect(navigate).toHaveBeenCalledWith("stats", "stats-view");
  });

  it("opens and focuses a local settings section from search results", async () => {
    await act(async () => root.render(<I18nProvider><SearchableSettings /></I18nProvider>));
    await findSettings("beta");
    const result = Array.from(container.querySelectorAll(".settings-directory-item")).find(
      (item) => item.querySelector("strong")?.textContent === "Updates and beta releases"
    )!;
    const open = result.querySelector<HTMLButtonElement>("button")!;
    expect(open.disabled).toBe(false);
    await act(async () => open.click());
    expect(container.querySelector("#settings-hub-search")).toBeNull();
    expect(container.querySelector<HTMLElement>("#settings-view-updates")!.hidden).toBe(false);
    expect(document.activeElement?.id).toBe("auto-update-gsm");
  });

  it("supports keyboard navigation without discarding fields on other settings pages", async () => {
    await act(async () => root.render(<I18nProvider><SettingsTab active /></I18nProvider>));
    const startup = container.querySelector<HTMLInputElement>("#start-console-minimized")!;
    await act(async () => {
      container.querySelector<HTMLButtonElement>("#settings-nav-general")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true })
      );
    });
    expect(container.querySelector<HTMLElement>("#settings-view-storage")!.hidden).toBe(false);
    expect(document.activeElement?.id).toBe("settings-nav-storage");
    const location = container.querySelector<HTMLElement>(".settings-data-folder-location")!;
    expect(location.closest("details, [hidden]")).toBeNull();
    expect(location.textContent).toContain("C:\\Users\\Tester\\.config\\GameSentenceMiner\\data_dir.json");
    await act(async () => {
      container.querySelector<HTMLButtonElement>("#settings-nav-storage")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true })
      );
    });
    expect(container.querySelector<HTMLElement>("#settings-view-general")!.hidden).toBe(false);
    expect(container.querySelector("#start-console-minimized")).toBe(startup);
  });

  it("shows and starts data relocation from the Settings tab", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SettingsTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Data Folder");
    expect(container.textContent).toContain("Database: C:\\Data\\GameSentenceMiner\\gsm.db");
    expect(container.textContent).toContain("C:\\Users\\Tester\\.config\\GameSentenceMiner\\data_dir.json");
    expect(container.textContent).toContain(
      "Current folder: C:\\Data\\GameSentenceMiner"
    );
    expect(container.textContent).toContain("desktop app settings, overlay settings");
    expect(container.textContent).toContain(
      "Chromium session/storage and Yomitan data are not copied"
    );
    expect(container.textContent).toContain(
      "Original AppData folder: C:\\Users\\Tester\\AppData\\Roaming\\GameSentenceMiner"
    );

    const relocateButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Change Data Folder..."
    );
    expect(relocateButton).toBeDefined();

    await act(async () => {
      relocateButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith("data.relocate");
    expect(container.textContent).toContain("Data folder change cancelled.");
  });

  it("offers a one-click return to the original AppData folder", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SettingsTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const restoreButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Use Original AppData Folder"
    );
    expect(restoreButton).toBeDefined();

    await act(async () => {
      restoreButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith("data.restoreDefault");
    expect(container.textContent).toContain(
      "Return to the original AppData folder cancelled."
    );
  });

  it("uses the checkbox tree selection for backup and restore", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SettingsTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Python Settings");
    expect(container.textContent).toContain("OBS Scenes and Config");
    expect(container.textContent).toContain("Yomitan Data");

    const checkboxFor = (label: string): HTMLInputElement | undefined =>
      Array.from(container.querySelectorAll("label")).find((entry) =>
        entry.textContent?.includes(label)
      )?.querySelector("input[type=checkbox]") as HTMLInputElement | undefined;

    await act(async () => {
      checkboxFor("All")?.click();
      checkboxFor("Database")?.click();
    });

    expect(checkboxFor("Database")?.checked).toBe(true);
    expect(checkboxFor("Python Settings")?.checked).toBe(false);

    const createButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Create Backup..."
    );
    await act(async () => {
      createButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith("settings.createBackup", {
      categories: ["database"]
    });
  });

  it("keeps automatic database backups opt-in and saves a custom policy", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <SettingsTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const enabled = Array.from(container.querySelectorAll("label")).find((label) =>
      label.textContent?.includes("Enable automatic database backups")
    )?.querySelector("input") as HTMLInputElement | undefined;
    const retention = container.querySelector(
      "#database-backup-count"
    ) as HTMLInputElement;

    expect(enabled?.checked).toBe(false);
    expect(retention.value).toBe("2");
    expect(retention.disabled).toBe(true);

    await act(async () => {
      enabled?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(retention.disabled).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith(
      "settings.saveSettings",
      expect.objectContaining({
        databaseBackupEnabled: true
      })
    );

    const chooseButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Choose Folder..."
    );
    await act(async () => {
      chooseButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith(
      "settings.selectDatabaseBackupDirectory"
    );
    expect(container.textContent).toContain("D:\\GSM Backups");
  });

  it("drives the two-step Download Update then Restart to Update flow in Settings", async () => {
    const baseAppStatus = {
      currentVersion: "2026.11.0",
      latestVersion: "2026.12.0",
      updateAvailable: true,
      checkedAt: "2026-12-13T12:00:00Z",
      error: null,
      checking: false,
      downloading: false,
      downloaded: false,
      downloadedVersion: null,
      downloadProgress: null,
      downloadedBytes: null,
      totalBytes: null,
      installing: false,
      channel: "latest" as const,
    };
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === "settings.getUpdateStatus") {
        return {
          backend: {
            currentVersion: "2026.11.0",
            latestVersion: "2026.11.0",
            updateAvailable: false,
            checkedAt: null,
            error: null,
            checking: false,
          },
          app: baseAppStatus,
          anyUpdateInProgress: false,
        };
      }
      if (channel === "settings.downloadAppUpdate") {
        return { ...baseAppStatus, downloading: true, downloadProgress: 0 };
      }
      if (channel === "settings.installAppUpdate") {
        return {
          ...baseAppStatus,
          downloaded: true,
          downloadedVersion: "2026.12.0",
          downloadProgress: 100,
          installing: true,
        };
      }
      return fallback(channel, ...args);
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <SettingsTab active />
        </I18nProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const downloadBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Download Update"
    ) as HTMLButtonElement | undefined;
    expect(downloadBtn).toBeDefined();
    expect(downloadBtn!.disabled).toBe(false);

    await act(async () => {
      downloadBtn!.click();
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith("settings.downloadAppUpdate", "2026.12.0");
    expect(invokeMock).not.toHaveBeenCalledWith("settings.installAppUpdate", expect.anything());

    await act(async () => {
      for (const cb of listeners.get("settings-app-update-status") ?? []) {
        cb({}, {
          ...baseAppStatus,
          downloading: true,
          downloadProgress: 65,
          downloadedBytes: 65 * 1024 * 1024,
          totalBytes: 100 * 1024 * 1024,
        });
      }
    });
    expect(container.textContent).toContain("Downloading… 65%");
    expect(container.textContent).toContain("65.0 MB / 100.0 MB");

    await act(async () => {
      for (const cb of listeners.get("settings-app-update-status") ?? []) {
        cb({}, {
          ...baseAppStatus,
          downloading: false,
          downloaded: true,
          downloadedVersion: "2026.12.0",
          downloadProgress: 100,
          downloadedBytes: 100 * 1024 * 1024,
          totalBytes: 100 * 1024 * 1024,
        });
      }
    });

    const restartBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Restart to Update"
    ) as HTMLButtonElement | undefined;
    expect(restartBtn).toBeDefined();
    expect(restartBtn!.disabled).toBe(false);
    expect(container.textContent).toContain("Ready to install");

    await act(async () => {
      restartBtn!.click();
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("settings.installAppUpdate", "2026.12.0");
  });
});
