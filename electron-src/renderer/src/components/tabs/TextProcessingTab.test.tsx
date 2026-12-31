// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { TextProcessingTab } from "./TextProcessingTab";

describe("TextProcessingTab workspace", () => {
  let container: HTMLDivElement;
  let root: Root;
  const invoke = vi.fn();
  const listeners = new Map<string, (...args: any[]) => void>();

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    listeners.clear();
    let storedConfig: any = {
      string_replacement: { enabled: true, rules: [
        { enabled: true, mode: "plain", find: "old", replace: "new", case_sensitive: false, whole_word: false },
      ] },
    };
    invoke.mockReset().mockImplementation(async (channel: string, payload: any) => {
      if (channel === "textprocess.load") return storedConfig;
      if (channel === "textprocess.exclusions.list") return { success: true, games: {} };
      if (channel === "obs.getScenes") return [{ name: "Game", id: "game" }];
      if (channel === "obs.getActiveScene") return { name: "Game", id: "game" };
      if (channel === "textprocess.save") storedConfig = payload;
      if (channel === "textprocess.latestText") return { text: "latest game text" };
      if (channel === "textprocess.preview") {
        let result = payload.text;
        if (payload.config.string_replacement.enabled) {
          for (const rule of payload.config.string_replacement.rules) {
            if (rule.enabled && rule.find) result = result.replace(rule.find, rule.replace);
          }
        }
        return { success: true, result };
      }
      return { success: true };
    });
    Object.defineProperty(window, "ipcRenderer", { configurable: true, value: {
      invoke,
      on: (channel: string, listener: (...args: any[]) => void) => {
        listeners.set(channel, listener);
        return () => listeners.delete(channel);
      },
    } });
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
    await act(async () => root.render(<I18nProvider><TextProcessingTab active={active} /></I18nProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(300));
  }

  async function edit(selector: string, value: string) {
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    await act(async () => {
      const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function saveCalls() {
    return invoke.mock.calls.filter(([channel]) => channel === "textprocess.save");
  }

  it("offers a retry after loading fails without saving defaults over the existing profile", async () => {
    invoke.mockRejectedValueOnce(Error('GSM service request timed out'));
    await render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Could not load');
    expect(container.querySelector('.processor-list')).toBeNull();
    expect(saveCalls()).toHaveLength(0);
    await act(async () => container.querySelector<HTMLButtonElement>('.text-processing-loading button')!.click());
    expect(container.querySelector('.processor-list')).not.toBeNull();
  });

  it("blocks stale profile controls after a failed refresh and offers a retry", async () => {
    await render();
    await render(false);
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((channel: string, input: any) => channel === "textprocess.load"
      ? Promise.reject(new Error("Read failed")) : original(channel, input));
    await render();
    expect(container.querySelector(".processor-list")).toBeNull();
    invoke.mockImplementation(original);
    await act(async () => container.querySelector<HTMLButtonElement>(".text-processing-loading button")!.click());
    expect(container.querySelector(".processor-list")).not.toBeNull();
    expect(saveCalls()).toEqual([]);
  });

  it("tests a capture from another tab without saving rules or replacing it with live input", async () => {
    await act(async () => root.render(<I18nProvider>
      <TextProcessingTab active requestedPage={{ page: "rules", sample: "old text" }} />
    </I18nProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(invoke).not.toHaveBeenCalledWith("textprocess.latestText");
    await act(async () => { listeners.get("textprocess-latest-text")?.({}, { text: "New capture" }); });
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-input")?.value).toBe("old text");
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")?.value).toBe("new text");
    expect(saveCalls()).toHaveLength(0);
  });

  it("does not let a late latest-text read replace a typed sample or a newer line", async () => {
    const original = invoke.getMockImplementation()!;
    let finish!: (value: unknown) => void;
    invoke.mockImplementation((channel: string, input: any) => channel === "textprocess.latestText"
      ? new Promise(resolve => { finish = resolve; }) : original(channel, input));
    await render();
    const input = container.querySelector<HTMLTextAreaElement>("#text-preview-input")!;
    await edit("#text-preview-input", "My own test");
    await act(async () => finish({ text: "stale" }));
    expect(input.value).toBe("My own test");
    await act(async () => container.querySelector<HTMLButtonElement>(".text-preview-follow")!.click());
    await act(async () => listeners.get("textprocess-latest-text")?.({}, { text: "New line" }));
    await act(async () => finish({ text: "Earlier line" }));
    expect(input.value).toBe("New line");
    expect(saveCalls()).toHaveLength(0);
  });

  it("allows a failed preview and an unsaved edit to be retried independently", async () => {
    await render();
    const original = invoke.getMockImplementation()!;
    let failure = true;
    invoke.mockImplementation((channel: string, input: any) => {
      if (failure && (channel === "textprocess.preview" || channel === "textprocess.save")) {
        return Promise.resolve({ success: false });
      }
      return original(channel, input);
    });
    await edit(".rule-replace-input", "unsaved");
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(container.querySelector(".text-processing-header [role='status']")?.textContent).toMatch(/Failed to save/);
    expect(container.querySelector(".text-preview-error")).not.toBeNull();
    failure = false;
    await act(async () => container.querySelector<HTMLButtonElement>(".text-preview-error button")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector(".text-preview-error")).toBeNull();
    expect(saveCalls()).toHaveLength(1);
    await act(async () => container.querySelector<HTMLButtonElement>(".text-processing-actions button")!.click());
    expect(saveCalls()).toHaveLength(2);
    expect(saveCalls()[1][1].string_replacement.rules[0].replace).toBe("unsaved");
    expect(container.querySelector(".text-processing-actions [role='status']")).toBeNull();
    expect(container.querySelector(".filter-undo")).not.toBeNull();
  });

  it("explains a filtered sample and lets the user enable the configured filter explicitly", async () => {
    await render();
    await edit("#text-preview-input", "old");
    await edit(".rule-replace-input", "");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector(".text-processing-preview [role='status']")?.textContent).toContain("removed all");
    await act(async () => container.querySelector<HTMLInputElement>(".processor-toggle input")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector(".processor-off")?.textContent).toContain("Find and replace");
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")!.value).toBe("old");
    await act(async () => container.querySelector<HTMLButtonElement>(".processor-off button")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector(".processor-off")).toBeNull();
    expect(saveCalls().at(-1)?.[1].string_replacement.enabled).toBe(true);
  });

  it("focuses new rules and restores a removed rule at its old position", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>(".string-replacement-config > button")!.click());
    const fields = () => Array.from(container.querySelectorAll<HTMLInputElement>(".rule-find-input"));
    expect(document.activeElement).toBe(fields()[1]);
    await edit(".replacement-rule:nth-child(2) .rule-find-input", "second");
    await act(async () => container.querySelector<HTMLButtonElement>(".replacement-rule .btn-danger")!.click());
    expect(fields().map(el => el.value)).toEqual(["second"]);
    expect(document.activeElement).toBe(container.querySelector(".rule-undo button"));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    await act(async () => container.querySelector<HTMLButtonElement>(".rule-undo button")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fields().map(el => el.value)).toEqual(["old", "second"]);
    expect(document.activeElement).toBe(fields()[0]);
    expect(saveCalls().at(-1)?.[1].string_replacement.rules[0].replace).toBe("new");
  });

  it("defaults control-character removal on and keeps an explicit opt-out", async () => {
    await render();
    const toggle = container.querySelectorAll<HTMLInputElement>(".processor-toggle input")[3];
    expect(toggle.checked).toBe(true);
    await act(async () => toggle.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls().at(-1)![1].remove_control_chars).toBe(false);
    await render(false);
    await render();
    expect(container.querySelectorAll<HTMLInputElement>(".processor-toggle input")[3].checked).toBe(false);
  });

  it("enables repeated-line removal for a legacy config and keeps a later opt-out saved", async () => {
    const implementation = invoke.getMockImplementation()!;
    invoke.mockImplementation((channel: string, payload: any) => {
      if (channel === "textprocess.load") return Promise.resolve({ remove_repeated_lines: false });
      return implementation(channel, payload);
    });
    await render();
    const toggle = container.querySelectorAll<HTMLInputElement>(".processor-toggle input")[2];
    expect(toggle.checked).toBe(true);

    await act(async () => toggle.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const savedConfig = saveCalls().slice(-1)[0][1];
    expect(savedConfig.remove_repeated_lines_v2).toBe(false);

    await render(false);
    invoke.mockImplementation((channel: string, payload: any) => {
      if (channel === "textprocess.load") return Promise.resolve(savedConfig);
      return implementation(channel, payload);
    });
    await render();
    expect(container.querySelectorAll<HTMLInputElement>(".processor-toggle input")[2].checked).toBe(false);
  });

  it("shows every processor, replacement rules, and both preview fields without switching views", async () => {
    await render();
    expect(container.querySelectorAll('[role="list"] > [role="listitem"]')).toHaveLength(14);
    expect(container.querySelector<HTMLInputElement>(".rule-find-input")?.value).toBe("old");
    expect(container.querySelectorAll("textarea")).toHaveLength(2);
    expect(container.querySelector('#filters-nav-rules')?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector(".processor-drag-handle")).toBeNull();
    expect(container.querySelector('button[aria-label="Move down"]')).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("textprocess.exclusions.list");
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")?.value).toBe("latest game text");
    expect(container.querySelector(".text-processing-header button")).toBeNull();
    expect(container.querySelector(".text-processing-header [role='status']")).toBeNull();
    expect(saveCalls()).toHaveLength(0);
  });

  it("opens per-game exclusions without subscribing to the live filter preview", async () => {
    await act(async () => root.render(<I18nProvider><TextProcessingTab active requestedPage={{ page: "excluded" }} /></I18nProvider>));
    expect(container.querySelector("#filters-nav-excluded")?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector<HTMLSelectElement>("#sentence-exclusions-game")?.value).toBe("Game");
    expect(invoke).not.toHaveBeenCalledWith("textprocess.latestText");
    expect(invoke).not.toHaveBeenCalledWith("textprocess.load");
    await act(async () => container.querySelector<HTMLButtonElement>("#filters-nav-rules")!.click());
    expect(container.querySelector(".sentence-exclusions")).toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-input")!.value).toBe("latest game text");
    expect(saveCalls()).toHaveLength(0);
  });

  it("can test a sample without a running game or changing any preferences", async () => {
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((channel, payload) => channel === "textprocess.latestText"
      ? Promise.resolve(null) : original(channel, payload));
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>(".text-preview-example")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")!.value).toBe("See you tomorrow!".repeat(3));
    expect(container.querySelector(".text-preview-follow")?.getAttribute("aria-pressed")).toBe("false");
    expect(saveCalls()).toHaveLength(0);
  });

  it("groups typing into one undo step and clears redo after a new edit", async () => {
    await render();
    const field = () => container.querySelector<HTMLInputElement>(".rule-replace-input")!;
    field().focus();
    await edit(".rule-replace-input", "r");
    await edit(".rule-replace-input", "replacement");
    const click = async (selector: string) => {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
      await act(async () => vi.advanceTimersByTimeAsync(300));
    };
    await click(".filter-undo");
    expect(field().value).toBe("new");
    expect(container.querySelector<HTMLButtonElement>(".filter-undo")!.disabled).toBe(true);
    await click(".filter-redo");
    expect(field().value).toBe("replacement");
    expect(saveCalls().at(-1)![1].string_replacement.rules[0].replace).toBe("replacement");
    await click(".filter-undo");
    await edit(".rule-replace-input", "other");
    expect(container.querySelector<HTMLButtonElement>(".filter-redo")!.disabled).toBe(true);
  });

  it("preserves undo after a save notification and clears it when changing profiles", async () => {
    vi.stubGlobal("gsmEnv", { shell: "tauri" });
    vi.stubGlobal("__TAURI__", { event: { listen: async () => () => {} } });
    vi.stubGlobal("__GSM_INVOKE__", async (_command: string, { request }: any) =>
      JSON.stringify(request.action === "latestText" ? null : { success: true, result: "" }));
    try {
      const original = invoke.getMockImplementation()!;
      let name = "Profile A";
      let config = await original("textprocess.load");
      invoke.mockImplementation(async (channel, payload) => {
        if (channel === "textprocess.loadProfile") return { name, config };
        if (channel === "textprocess.saveProfile") {
          config = payload.after;
          listeners.get("settings.mining.changed")?.({});
          return { success: true };
        }
        return original(channel, payload);
      });
      await render();
      await edit(".rule-replace-input", "changed");
      await act(async () => vi.advanceTimersByTimeAsync(300));
      expect(invoke).toHaveBeenCalledWith("textprocess.saveProfile", expect.objectContaining({ name: "Profile A" }));
      expect(container.querySelector(".filter-undo")).not.toBeNull();
      name = "Profile B";
      await act(async () => listeners.get("settings.mining.changed")?.({}));
      expect(container.textContent).toContain("Profile B");
      expect(container.querySelector(".filter-undo")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps an empty manual sample until live text is explicitly resumed", async () => {
    await render();
    const input = container.querySelector<HTMLTextAreaElement>("#text-preview-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => listeners.get("textprocess-latest-text")?.({}, { text: "incoming" }));
    expect(input.value).toBe("");
    const follow = container.querySelector<HTMLButtonElement>(".text-preview-follow")!;
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    await act(async () => follow.click());
    expect(input.value).toBe("latest game text");
    expect(follow.getAttribute("aria-pressed")).toBe("true");
  });

  it("saves all three language filter modes and previews the saved pipeline", async () => {
    await render();
    const row = Array.from(container.querySelectorAll<HTMLElement>(".processor-item"))
      .find((item) => item.querySelector(".processor-name")?.textContent === "Target Language Filter")!;
    expect(row).toBeDefined();
    await act(async () => row.querySelector<HTMLInputElement>(".processor-toggle input")!.click());
    const select = row.querySelector<HTMLSelectElement>("#language-filter-mode")!;
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["blocks", "trim", "strict"]);

    for (const mode of ["blocks", "trim", "strict"]) {
      await act(async () => {
        select.value = mode;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await vi.advanceTimersByTimeAsync(300);
      });
      await act(async () => vi.advanceTimersByTimeAsync(300));
      const saved = saveCalls().slice(-1)[0][1];
      expect(saved.language_filter).toBe(true);
      expect(saved.language_filter_config.mode).toBe(mode);
      const preview = invoke.mock.calls.filter(([channel]) => channel === "textprocess.preview").slice(-1)[0][1];
      expect(preview.config).toEqual(saved);
    }
    expect(row.textContent).toContain("including spaces, numbers, and punctuation");
    await render(false);
    await render();
    expect(container.querySelector<HTMLSelectElement>("#language-filter-mode")?.value).toBe("strict");
  });

  it("inserts the new filter before newline removal in legacy pipelines without changing the old filter", async () => {
    const implementation = invoke.getMockImplementation()!;
    invoke.mockImplementation((channel: string, payload: any) => {
      if (channel === "textprocess.load") return Promise.resolve({
        processor_order: ["string_replacement", "remove_newlines", "remove_non_japanese"],
        remove_non_japanese: true,
      });
      return implementation(channel, payload);
    });
    await render();
    const preview = invoke.mock.calls.filter(([channel]) => channel === "textprocess.preview").slice(-1)[0][1];
    expect(preview.config.processor_order.slice(0, 4)).toEqual([
      "string_replacement", "language_filter", "remove_newlines", "remove_non_japanese",
    ]);
    expect(preview.config.language_filter).toBe(false);
    expect(preview.config.language_filter_config.mode).toBe("blocks");
    expect(preview.config.remove_non_japanese).toBe(true);
    expect(container.textContent).toContain("Remove Non-Shift-JIS Characters");
    expect(saveCalls()).toHaveLength(0);
  });

  it("automatically saves the same reordered pipeline used by the preview", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>(".filter-reorder")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('.processor-item-actions button[aria-label="Move down"]')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const previewConfig = invoke.mock.calls.filter(([channel]) => channel === "textprocess.preview").slice(-1)[0][1].config;
    expect(previewConfig.processor_order.slice(0, 2)).toEqual(["remove_repeated_chars", "string_replacement"]);
    expect(invoke).toHaveBeenCalledWith("textprocess.save", previewConfig);
    await act(async () => container.querySelector<HTMLButtonElement>(".filter-undo")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls().at(-1)![1].processor_order.slice(0, 2)).toEqual(["string_replacement", "remove_repeated_chars"]);
  });

  it("saves only the final replacement edit after typing pauses and refreshes the output", async () => {
    await render();
    await edit("#text-preview-input", "old text");
    await edit(".rule-replace-input", "n");
    await act(async () => vi.advanceTimersByTimeAsync(100));
    await edit(".rule-replace-input", "newer");
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(saveCalls()).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0][1].string_replacement.rules[0].replace).toBe("newer");
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")?.value).toBe("newer text");
    expect(saveCalls()[0][1]).not.toHaveProperty("previewInput");
  });

  it("saves processor toggles and updates the preview without persisting sample text", async () => {
    await render();
    await edit("#text-preview-input", "old text");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(0);
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")?.value).toBe("new text");
    await act(async () => container.querySelector<HTMLInputElement>(".processor-toggle input")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0][1].string_replacement.enabled).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>("#text-preview-output")?.value).toBe("old text");
  });

  it("preserves pending edits when immediately switching away and back", async () => {
    await render();
    await edit(".rule-replace-input", "kept");
    await act(async () => root.render(<I18nProvider><TextProcessingTab active={false} /></I18nProvider>));
    await act(async () => root.render(<I18nProvider><TextProcessingTab active /></I18nProvider>));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls().slice(-1)[0]?.[1].string_replacement.rules[0].replace).toBe("kept");
    expect(container.querySelector<HTMLInputElement>(".rule-replace-input")?.value).toBe("kept");
  });

  it("keeps newer edits pending when an older save finishes", async () => {
    await render();
    const implementation = invoke.getMockImplementation()!;
    let finishSave!: (result: { success: boolean }) => void;
    invoke.mockImplementation((channel: string, payload: any) => {
      if (channel === "textprocess.save" && saveCalls().length === 1) {
        return new Promise((resolve) => { finishSave = resolve; });
      }
      return implementation(channel, payload);
    });
    await edit(".rule-replace-input", "first");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(1);
    await edit(".rule-replace-input", "latest");
    await act(async () => finishSave({ success: true }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(2);
    expect(saveCalls()[1][1].string_replacement.rules[0].replace).toBe("latest");
  });

  it("does not replace a newly saved edit with a stale configuration load", async () => {
    await render();
    await render(false);
    const implementation = invoke.getMockImplementation()!;
    let finishLoad!: (config: unknown) => void;
    invoke.mockImplementation((channel: string, payload: any) => {
      if (channel === "textprocess.load") {
        return new Promise((resolve) => { finishLoad = resolve; });
      }
      return implementation(channel, payload);
    });
    await render();
    await edit(".rule-replace-input", "kept");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(1);
    await act(async () => finishLoad({}));
    expect(container.querySelector<HTMLInputElement>(".rule-replace-input")?.value).toBe("kept");
  });

  it.each(["unmount", "beforeunload"])("flushes an edit before the debounce finishes on %s", async (event) => {
    await render();
    await edit(".rule-replace-input", "last edit");
    expect(saveCalls()).toHaveLength(0);
    await act(async () => {
      if (event === "unmount") root.render(<I18nProvider><div /></I18nProvider>);
      else window.dispatchEvent(new Event("beforeunload"));
    });
    expect(saveCalls()).toHaveLength(1);
    expect(saveCalls()[0][1].string_replacement.rules[0].replace).toBe("last edit");
  });

  it.each(["failure", "rejection"])("reports a save %s and saves again on the next edit", async (failure) => {
    await render();
    const implementation = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (channel: string, payload: any) => {
      if (channel === "textprocess.save" && saveCalls().length === 1) {
        if (failure === "rejection") throw new Error("Save unavailable");
        return { success: false, error: "Save unavailable" };
      }
      return implementation(channel, payload);
    });
    await edit(".rule-replace-input", "first");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector("[role='status']")?.textContent).toMatch(/Save unavailable|Failed to save configuration/);
    await edit(".rule-replace-input", "retry");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(saveCalls()).toHaveLength(2);
    expect(saveCalls()[1][1].string_replacement.rules[0].replace).toBe("retry");
  });

  it("exposes configuration panels for repeated filters, extract lines, and unicode normalize", async () => {
    await render();
    const rows = Array.from(container.querySelectorAll<HTMLElement>(".processor-item"));
    const findRow = (name: string) =>
      rows.find((item) => item.querySelector(".processor-name")?.textContent === name)!;

    for (const label of [
      "Remove Repeated Characters",
      "Remove Repeated Lines",
      "Extract/Limit Lines",
      "Unicode Normalization",
    ]) {
      const row = findRow(label);
      expect(row).toBeDefined();
      expect(row.querySelector<HTMLButtonElement>(".btn-config")).not.toBeNull();
    }

    const extractRow = findRow("Extract/Limit Lines");
    await act(async () => extractRow.querySelector<HTMLButtonElement>(".btn-config")!.click());
    const maxLinesInput = extractRow.querySelector<HTMLInputElement>('input[type="number"]')!;
    const fromEndInput = extractRow.querySelector<HTMLInputElement>('input[type="checkbox"]:not(.processor-toggle input)')!;
    expect(maxLinesInput).not.toBeNull();
    expect(maxLinesInput.value).toBe("3");
    expect(fromEndInput.checked).toBe(true);

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(maxLinesInput, "1");
      maxLinesInput.dispatchEvent(new Event("input", { bubbles: true }));
      fromEndInput.click();
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const saved = saveCalls().at(-1)?.[1];
    expect(saved.extract_lines_config).toEqual({ max_lines: 1, from_end: false });
  });

  it("toggles compact replacement match flags, updates active summary badge, and shows empty state", async () => {
    await render();
    const row = container.querySelector<HTMLElement>(".processor-item")!;
    expect(row.querySelector(".processor-badge")?.textContent).toBe("1/1 active");

    const modeSelect = container.querySelector<HTMLSelectElement>(".rule-mode-select")!;
    const caseToggle = container.querySelector<HTMLInputElement>('input[aria-label="Case sensitive"]')!;
    const wordToggle = container.querySelector<HTMLInputElement>('input[aria-label="Whole word"]')!;
    await act(async () => {
      modeSelect.value = "regex";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
      caseToggle.click();
      wordToggle.click();
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(container.querySelector(".replacement-rule")?.getAttribute("data-mode")).toBe("regex");
    expect(caseToggle.closest(".rule-flag")?.classList.contains("is-active")).toBe(true);
    expect(wordToggle.closest(".rule-flag")?.classList.contains("is-active")).toBe(true);
    expect(saveCalls().at(-1)?.[1].string_replacement.rules[0]).toMatchObject({
      mode: "regex",
      case_sensitive: true,
      whole_word: true,
    });

    await act(async () => container.querySelector<HTMLInputElement>(".rule-enabled-checkbox")!.click());
    expect(row.querySelector(".processor-badge")?.textContent).toBe("0/1 active");

    await act(async () => container.querySelector<HTMLButtonElement>(".replacement-rule .btn-danger")!.click());
    expect(row.querySelector(".processor-badge")).toBeNull();
    expect(container.querySelector(".replacement-rules-empty")?.textContent).toContain("No replacement rules yet");
  });

  it("collapses the live preview dock with an output snippet and expands it for an example", async () => {
    const original = invoke.getMockImplementation()!;
    await render();
    const collapseButton = container.querySelector<HTMLButtonElement>(".text-preview-collapse")!;
    const previewContent = container.querySelector<HTMLElement>("#text-preview-content")!;
    expect(collapseButton.getAttribute("aria-expanded")).toBe("true");
    expect(previewContent.hidden).toBe(false);

    await act(async () => collapseButton.click());
    expect(collapseButton.getAttribute("aria-expanded")).toBe("false");
    expect(previewContent.hidden).toBe(true);
    expect(container.querySelector(".text-preview-collapsed-snippet")?.textContent).toBe("latest game text");

    await act(async () => collapseButton.click());
    expect(previewContent.hidden).toBe(false);

    // Clicking "Try an example" while collapsed expands the preview so the sample is immediately visible.
    invoke.mockImplementation((channel, payload) => channel === "textprocess.latestText"
      ? Promise.resolve(null) : original(channel, payload));
    await edit("#text-preview-input", "");
    await act(async () => collapseButton.click());
    expect(previewContent.hidden).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>(".text-preview-example")!.click());
    expect(previewContent.hidden).toBe(false);
    expect(collapseButton.getAttribute("aria-expanded")).toBe("true");
  });
});
