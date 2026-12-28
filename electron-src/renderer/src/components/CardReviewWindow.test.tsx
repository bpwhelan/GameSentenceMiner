// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { CardReviewWindow } from "./CardReviewWindow";
import { keepRanges } from "./cardReviewAudio";
import * as reviewAudio from "./cardReviewAudio";

const invoke = vi.fn();
const listeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>();
function emit(channel: string, ...args: unknown[]) {
  for (const listener of [...(listeners.get(channel) ?? [])]) listener({ sender: null }, ...args);
}
const form = {
  expression: "読む", expressionLabel: "Expression", sentence: "本を読む", translation: "Read a book",
  picture: "", previousPicture: "", canTranslate: true, canScreenshot: false,
  audio: { id: 0, url: null, duration: 0, available: false, reused: false, voice: false },
  dialogue: { id: 0, visible: false, lines: [] },
  preferences: { autoplay: false, timer: 0, step: 0.25, gamepad: null },
};
const entries = [
  { id: "abc", expression: "読む", sentence: "本を読む", scene: "Game", created: "2026-11-19T15:30:00Z" },
  { id: "def", expression: "見る", sentence: "映画を見る", scene: "Game", created: "2026-11-19T15:31:00Z" },
];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React });
  window.history.replaceState(null, "", "/");
  listeners.clear();
  Object.defineProperty(window, "ipcRenderer", {
    configurable: true,
    value: {
      invoke,
      on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(listener);
        listeners.set(channel, set);
        return () => set.delete(listener);
      },
    },
  });
  invoke.mockReset();
  container = window.document.createElement("div");
  window.document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => { root.render(<I18nProvider><CardReviewWindow /></I18nProvider>); });
}

async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find(button => button.textContent === text);
  expect(button, text).toBeDefined();
  await act(async () => button?.click());
}

async function type(text: string) {
  const input = container.querySelector("textarea");
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, text);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("sends immediate edits with the selected audio choice", async () => {
  invoke.mockImplementation(async (channel: string) => channel === "cardDialog.form" ? form : null);
  await render();
  await type("小説を読む");
  await click("Confirm");
  expect(invoke).toHaveBeenCalledWith("cardDialog.save", expect.objectContaining({
    entry: "", edit: expect.objectContaining({ sentence: "小説を読む", voice: false }),
  }));
});

it("includes the watchlist choice when confirming an unvoiced card", async () => {
  invoke.mockImplementation(async channel => channel === "cardDialog.form" ? { ...form, canWatchEncounters: true } : null);
  await render();
  const label = [...container.querySelectorAll("label")].find(node => node.textContent === "Collect future encounters for this word");
  const checkbox = label?.querySelector("input");
  expect(checkbox).toBeDefined();
  await act(async () => checkbox!.click());
  await click("Confirm");
  expect(invoke).toHaveBeenCalledWith("cardDialog.save", expect.objectContaining({
    edit: expect.objectContaining({ watchEncounters: true, voice: false }),
  }));
});

it("can audition and keep the original recording after an automatic TTS fallback", async () => {
  const fetch = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetch);
  const recording = { ...form.audio, id: 1, url: "/recording.wav", duration: 11, available: true, vadRan: true };
  invoke.mockImplementation(async channel => channel === "cardDialog.form" ? {
    ...form, audio: { ...form.audio, url: "/tts.wav", duration: 2, available: true, tts: true, recording },
  } : null);
  await render();
  await click("Use recorded audio");
  expect(fetch).toHaveBeenCalledWith("/recording.wav", expect.anything());
  await click("Keep Audio");
  expect(invoke).toHaveBeenCalledWith("cardDialog.save", expect.objectContaining({
    edit: expect.objectContaining({ audio: 1, voice: true, start: 0, end: 11 }),
  }));
});

it("advances while saving and keeps both drafts if the first card fails to save", async () => {
  window.history.replaceState(null, "", "/?window=session-review");
  let fail: (error: Error) => void = () => {};
  invoke.mockImplementation(async (channel: string, options) => {
    if (channel === "cardDialog.list") return { entries, autoAdvance: true };
    if (channel === "cardDialog.form") return options.entry === "abc" ? form : {
      ...form, expression: "見る", sentence: "映画を見る",
    };
    if (channel === "cardDialog.save") return new Promise((_, reject) => { fail = reject; });
    return null;
  });
  await render();
  await type("小説を読む");
  await click("Save");
  expect(container.querySelector("h2")?.textContent).toBe("見る");
  await type("ドラマを見る");
  await act(async () => fail(new Error("Anki is offline")));
  expect(container.querySelector("textarea")?.value).toBe("ドラマを見る");
  await click("読む · Retry");
  expect(container.querySelector("textarea")?.value).toBe("小説を読む");
});

it("skips overlapping audio cuts without repeating or dropping adjacent samples", () => {
  expect(keepRanges([2, 10], [[4, 6], [3, 5], [8, 12]])).toEqual([[2, 3], [6, 8]]);
});

it("reveals both sides without restarting playback or changing the kept audio, then saves a drag", async () => {
  const start = vi.fn();
  const stop = vi.fn();
  vi.stubGlobal("fetch", async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }));
  vi.stubGlobal("AudioContext", class {
    currentTime = 0;
    async decodeAudioData() {
      return { duration: 10, numberOfChannels: 1, length: 640, getChannelData: () => new Float32Array(640) };
    }
    createBufferSource() { return { start, connect: vi.fn(), stop, disconnect: vi.fn() }; }
    async resume() {}
    async close() {}
  });
  const audio = { ...form.audio, sourceId: 0, url: "/recording.wav", duration: 10, offset: 106.08,
    available: true, voice: true, initialRange: [1.5, 6.55], canExpandStart: true, canExpandEnd: true };
  invoke.mockImplementation(async (channel, payload) => {
    if (channel === "cardDialog.form") return { ...form, audio, preferences: { ...form.preferences, autoplay: true } };
    if (channel === "cardDialog.expand") return { ...audio, id: payload.audio + 1, url: `/wider-${payload.audio}.wav`,
      duration: payload.left ? 10.25 : 10.5, offset: 105.83, initialRange: [1.75, 6.8], canExpandEnd: payload.left };
    return null;
  });
  await render();
  const graph = container.querySelector<HTMLDivElement>(".cr-wave-graph")!;
  const handle = (side: string) => graph.querySelector<HTMLElement>(`[aria-label="Trim ${side}"]`)!;
  expect(handle("start").style.left).toBe("15%");
  expect(handle("end").style.left).toBe("65.5%");
  expect(container.textContent).toContain("107.58s → 112.63s · 5.05s selected");
  expect(start).toHaveBeenCalledWith(0, 1.5, 5.05);

  await click("◀ +0.25s");
  expect(invoke).toHaveBeenCalledWith("cardDialog.expand", { entry: "", left: true, audio: 0 });
  expect(parseFloat(handle("start").style.left)).toBeCloseTo(100 * 1.75 / 10.25);
  expect(container.textContent).toContain("107.58s → 112.63s · 5.05s selected");
  await click("+0.25s ▶");
  expect(invoke).toHaveBeenCalledWith("cardDialog.expand", { entry: "", left: false, audio: 1 });
  expect(container.textContent).not.toContain("+0.25s ▶");
  expect(parseFloat(handle("end").style.left)).toBeCloseTo(100 * 6.8 / 10.5);
  expect(start).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  expect(container.textContent).toContain("107.58s → 112.63s · 5.05s selected");
  await click("Reset Edits");
  expect(container.textContent).toContain("107.58s → 112.63s · 5.05s selected");

  graph.getBoundingClientRect = () => new DOMRect(0, 0, 1050, 45);
  graph.setPointerCapture = vi.fn();
  await act(async () => handle("end").dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 680 })));
  await act(async () => graph.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 775 })));
  expect(parseFloat(handle("end").style.left)).toBeCloseTo(100 * 7.75 / 10.5);
  expect(parseFloat(graph.querySelector("rect:last-child")!.getAttribute("width")!)).toBeCloseTo(100 * 2.75 / 10.5);
  await act(async () => graph.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 775 })));
  await click("▶ Play");
  expect(start).toHaveBeenLastCalledWith(0, 1.75, expect.closeTo(6));
  await click("Keep Audio");
  expect(invoke).toHaveBeenCalledWith("cardDialog.save", expect.objectContaining({
    edit: expect.objectContaining({ audio: 2, start: 1.75, end: expect.closeTo(7.75), cuts: [] }),
  }));
});

it("keeps edits and undo history aligned when revealing earlier audio in review", async () => {
  window.history.replaceState(null, "", "/?window=session-review");
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const audio = { ...form.audio, sourceId: 0, url: "/clip.wav", duration: 8, offset: 10, available: true,
    voice: true, initialRange: [1, 7], initialCuts: [[2, 3]], canExpandStart: true };
  invoke.mockImplementation(async channel => {
    if (channel === "cardDialog.list") return { entries };
    if (channel === "cardDialog.form") return { ...form, audio };
    if (channel === "cardDialog.expand") return { ...audio, id: 1, url: "/earlier.wav", duration: 8.25,
      offset: 9.75, initialRange: [1.25, 7.25], initialCuts: [[2.25, 3.25]] };
    return null;
  });
  await render();
  const key = (label: string, key: string) => act(async () => {
    const handle = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    handle.focus();
    handle.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await key("Trim end", "ArrowLeft");
  await key("Cut 1 start", "ArrowRight");
  await click("◀ +0.25s");
  expect(container.textContent).toContain("11.00s → 16.75s · 5.00s selected");
  expect(container.textContent).toContain("Cut 1 · 12.25s–13.00s");
  const undo = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true })); });
  await undo();
  expect(container.textContent).toContain("11.00s → 16.75s · 4.75s selected");
  await undo();
  expect(container.textContent).toContain("11.00s → 17.00s · 5.00s selected");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(invoke).toHaveBeenCalledWith("cardDialog.close", { delete: false });
});

it("keeps a live queue open after saving and appends arrivals without replacing edits", async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/?window=session-review&live=1");
  let pending = entries.slice(0, 1);
  const playback = vi.spyOn(reviewAudio, "useReviewAudio");
  invoke.mockImplementation(async (channel: string, options) => {
    if (channel === "cardDialog.list") return { entries: pending, autoAdvance: true };
    if (channel === "cardDialog.form") return { ...form, preferences: { ...form.preferences, autoplay: true } };
    if (channel === "cardDialog.save") {
      pending = pending.filter(entry => entry.id !== options.entry);
      return "saved";
    }
  });
  try {
    await render();
    expect(invoke).toHaveBeenCalledWith("cardDialog.ready", expect.objectContaining({ live: true }));
    expect(document.activeElement).not.toBe(container.querySelector("input[type=search]"));
    expect(playback.mock.lastCall?.[3]).toBe(false);
    await type("My draft");
    pending = [...entries];
    await act(async () => { vi.advanceTimersByTime(2100); });
    expect(playback.mock.lastCall?.[3]).toBe(false);
    expect(container.querySelector("textarea")?.value).toBe("My draft");
    expect(container.querySelectorAll(".cr-queue button")).toHaveLength(2);
    await click("Save");
    expect(playback.mock.lastCall?.[3]).toBe(true);
    await click("Save");
    expect(invoke).not.toHaveBeenCalledWith("cardDialog.close", expect.anything());
    expect(container.querySelectorAll(".cr-queue button")).toHaveLength(0);
    pending = entries.slice(0, 1);
    await act(async () => { vi.advanceTimersByTime(2100); });
    expect(container.querySelector("textarea")?.value).toBe(form.sentence);
    expect(playback.mock.lastCall?.[3]).toBe(false);
  } finally {
    playback.mockRestore();
    vi.useRealTimers();
  }
});

it("edits and removes automatic cuts, restores them on reset, and saves the previewed filter", async () => {
  const fetch = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetch);
  invoke.mockImplementation(async (channel: string) => {
    if (channel === "cardDialog.form") return {
      ...form, audio: { ...form.audio, url: "/clip.wav", duration: 8, available: true, voice: true,
        initialRange: [1, 7], initialCuts: [[2, 3], [4, 5]] },
    };
    if (channel === "cardDialog.audioFilter") return "/filtered.wav";
    return null;
  });
  const press = (label: string, key: string) => act(async () => {
    const handle = container.querySelector(`button[aria-label="${label}"]`);
    expect(handle).not.toBeNull();
    handle?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await render();
  const graph = container.querySelector<HTMLDivElement>(".cr-wave-graph")!;
  graph.getBoundingClientRect = () => new DOMRect(0, 0, 800, 45);
  graph.setPointerCapture = vi.fn();
  const handle = graph.querySelector('[aria-label="Cut 1 start"]')!;
  await act(async () => handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 200 })));
  await act(async () => graph.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 250 })));
  expect(graph.querySelector<HTMLElement>(".cr-wave-cut")?.style.left).toBe("31.25%");
  await act(async () => graph.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 250 })));
  await press("Cut 2 end", "Delete");
  expect(container.querySelectorAll(".cr-wave-cut")).toHaveLength(1);
  await click("Reset Edits");
  expect(container.querySelectorAll(".cr-wave-cut")).toHaveLength(2);
  await press("Cut 1 start", "ArrowRight");
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="Audio filter"]')!;
  await act(async () => {
    select.value = "reduceRumble";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(invoke).toHaveBeenCalledWith("cardDialog.audioFilter", {
    entry: "", audio: 0, filter: "reduceRumble",
  });
  expect(fetch).toHaveBeenCalledWith("/filtered.wav", expect.anything());
  await click("Keep Audio");
  expect(invoke).toHaveBeenCalledWith("cardDialog.save", expect.objectContaining({
    edit: expect.objectContaining({ start: 1, end: 7, cuts: [[2.25, 3], [4, 5]], filter: "reduceRumble" }),
  }));
});

it("opens the latest card on background launch and switches quietly when new cards arrive unless edited", async () => {
  window.history.replaceState(null, "", "/?window=session-review&live=1");
  const third = { id: "ghi", expression: "書く", sentence: "手紙を書く", scene: "Game", created: "2026-11-19T15:32:00Z" };
  const fourth = { id: "jkl", expression: "聞く", sentence: "音楽を聞く", scene: "Game", created: "2026-11-19T15:33:00Z" };
  let pending = [...entries];
  const playback = vi.spyOn(reviewAudio, "useReviewAudio");
  invoke.mockImplementation(async (channel: string, options) => {
    if (channel === "cardDialog.list") return { entries: pending };
    if (channel === "cardDialog.form") {
      const entry = [...entries, third, fourth].find(item => item.id === options.entry)!;
      return {
        ...form,
        expression: entry.expression,
        sentence: entry.sentence,
        preferences: { ...form.preferences, autoplay: true },
      };
    }
    return null;
  });
  try {
    await render();
    expect(container.querySelector("h2")?.textContent).toBe("見る");
    expect(playback.mock.lastCall?.[3]).toBe(false);

    pending = [...entries, third];
    await act(async () => emit("cardDialog.queueChanged", { selectLatest: true }));
    expect(container.querySelector("h2")?.textContent).toBe("書く");
    expect(playback.mock.lastCall?.[3]).toBe(false);

    await type("編集した文");
    pending = [...entries, third, fourth];
    await act(async () => emit("cardDialog.queueChanged", { selectLatest: true }));
    expect(container.querySelector("h2")?.textContent).toBe("書く");
    expect(container.querySelector("textarea")?.value).toBe("編集した文");
    expect(container.querySelectorAll(".cr-queue button")).toHaveLength(4);
  } finally {
    playback.mockRestore();
  }
});

it("keeps the current card on new arrivals when background open on queue is disabled", async () => {
  window.history.replaceState(null, "", "/?window=session-review");
  let pending = entries.slice(0, 1);
  invoke.mockImplementation(async (channel: string, options) => {
    if (channel === "cardDialog.list") return { entries: pending };
    if (channel === "cardDialog.form") {
      const entry = entries.find(item => item.id === options.entry)!;
      return { ...form, expression: entry.expression, sentence: entry.sentence };
    }
    return null;
  });
  await render();
  expect(container.querySelector("h2")?.textContent).toBe("読む");

  pending = [...entries];
  await act(async () => emit("cardDialog.queueChanged", { selectLatest: false }));
  expect(container.querySelector("h2")?.textContent).toBe("読む");
  expect(container.querySelectorAll(".cr-queue button")).toHaveLength(2);
});

it("keeps scrollable editor fields separate from the pinned footer and clamps queue resizing", async () => {
  window.history.replaceState(null, "", "/?window=session-review");
  const originalWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });
  invoke.mockImplementation(async (channel: string) => {
    if (channel === "cardDialog.list") return { entries };
    if (channel === "cardDialog.form") return { ...form, overlayOnly: true };
    return null;
  });
  try {
    await render();
    const editor = container.querySelector(".cr-editor");
    const body = container.querySelector(".cr-editor-body");
    const footer = container.querySelector(".cr-editor-footer");
    expect(editor).not.toBeNull();
    expect(body?.querySelector("textarea")).not.toBeNull();
    expect(body?.querySelector(".cr-warning")).not.toBeNull();
    expect(footer?.querySelector(".cr-actions")).not.toBeNull();
    expect(body?.contains(footer!)).toBe(false);

    const sessionBody = container.querySelector<HTMLElement>(".cr-session-body")!;
    expect(sessionBody.style.getPropertyValue("--cr-sidebar")).toBe("255px");
    expect(sessionBody.style.gridTemplateColumns).toBe("");

    const resize = container.querySelector<HTMLElement>(".cr-resize")!;
    await act(async () => {
      resize.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    // Capped to 36% of 600px (216px) so the queue cannot crowd out the editor.
    expect(sessionBody.style.getPropertyValue("--cr-sidebar")).toBe("216px");
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  }
});
