// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { NativeReplayPanel, NativeReplaySetting } from "./NativeReplay";

it("switches the active recorder both ways on an explicit click", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const invoke = vi.fn(async (channel: string, enabled = false) => {
    if (channel !== "obs.native.preference" && channel !== "obs.native.setEnabled") throw Error(channel);
    return { active: enabled, enabled };
  });
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<I18nProvider><NativeReplaySetting active /></I18nProvider>));
    const toggle = host.querySelector("input")!;
    expect(invoke).toHaveBeenCalledExactlyOnceWith("obs.native.preference");
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.setEnabled", true);
    expect(toggle.checked).toBe(true);
    await act(async () => toggle.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.setEnabled", false);
    expect(toggle.checked).toBe(false);
    expect(host.querySelector('[role="status"]')).toBeNull();
    invoke.mockRejectedValueOnce(new Error("Recorder unavailable"));
    await act(async () => toggle.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Recorder unavailable");
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    if (original) Object.defineProperty(window, "ipcRenderer", original);
    else Reflect.deleteProperty(window, "ipcRenderer");
    vi.unstubAllGlobals();
  }
});

it("previews on demand and resizes the saved crop from each corner on a scaled preview", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  const crop = { x: 100, y: 0, width: 800, height: 500, reference_width: 1000, reference_height: 500 };
  const invoke = vi.fn(async (channel: string, args?: { fullSource?: boolean }) => {
    if (channel === "obs.native.state") return { running: true };
    if (channel === "obs.native.capturePreview") return {
      crop, source: "window", image: "data:image/png;base64,eA==",
      width: args?.fullSource ? 2000 : 1600, height: 1000,
    };
    if (channel === "obs.native.setCrop") return null;
    throw Error(channel);
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)!;
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayPanel active gameId="game" gameName="EVE" /></I18nProvider>));
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(["obs.native.state"]);
    await act(async () => button("Capture preview").click());
    expect(host.querySelector("dialog")?.textContent).toContain("1600 × 1000 px");
    await act(async () => button("Crop output").click());
    const trims = () => [...host.querySelectorAll("input")].map(input => input.valueAsNumber);
    expect(trims()).toEqual([200, 200, 0, 0]);
    const stage = host.querySelector<HTMLElement>(".native-crop-image")!;
    stage.getBoundingClientRect = () => new DOMRect(10, 10, 500, 250);
    const pointer = (target: HTMLElement, type: string, clientX: number, clientY: number) => act(async () => {
      target.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, clientX, clientY }));
    });
    await pointer(stage, "pointerdown", 100, 100);
    await pointer(stage, "pointerup", 200, 200);
    expect(trims()).toEqual([200, 200, 0, 0]);

    const grab = async (corner: string, x: number, y: number) => {
      const handle = stage.querySelector<HTMLElement>(`[data-corner="${corner}"]`)!;
      handle.setPointerCapture = vi.fn();
      await pointer(handle, "pointerdown", x, y);
      expect(handle.setPointerCapture).toHaveBeenCalledWith(1);
      return handle;
    };
    const topLeft = await grab("top-left", 64, 14);
    await pointer(topLeft, "pointermove", 89, 39);
    expect(trims()).toEqual([300, 200, 100, 0]);
    await pointer(topLeft, "pointerup", 89, 39);
    const topRight = await grab("top-right", 460, 35);
    await pointer(topRight, "pointerup", 435, 35);
    expect(trims()).toEqual([300, 300, 100, 0]);
    const bottomLeft = await grab("bottom-left", 85, 260);
    await pointer(bottomLeft, "pointerup", 85, 235);
    expect(trims()).toEqual([300, 300, 100, 100]);
    const bottomRight = await grab("bottom-right", 435, 235);
    await pointer(bottomRight, "pointermove", 0, 0);
    expect(trims()).toEqual([300, 1698, 100, 898]);
    await pointer(bottomRight, "pointerup", 600, 400);
    expect(trims()).toEqual([300, 0, 100, 0]);
    await act(async () => button("Apply crop").click());
    expect(invoke).toHaveBeenCalledWith("obs.native.setCrop", { game: "game", source: "window", previousCrop: crop,
      crop: { x: 300, y: 100, width: 1700, height: 900, reference_width: 2000, reference_height: 1000 } });
    expect(invoke).toHaveBeenLastCalledWith("obs.native.capturePreview", { game: "game", fullSource: false });
    await act(async () => button("Crop output").click());
    await act(async () => button("Use full frame").click());
    await act(async () => button("Apply crop").click());
    expect(invoke).toHaveBeenCalledWith("obs.native.setCrop", { game: "game", source: "window", previousCrop: crop, crop: null });
    await act(async () => button("Close").click());
    const reads = () => invoke.mock.calls.filter(([channel]) => channel === "obs.native.capturePreview").length;
    const count = reads();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(reads()).toBe(count);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    if (original) Object.defineProperty(window, "ipcRenderer", original);
    else Reflect.deleteProperty(window, "ipcRenderer");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("edits the selected game's window match priority while capture is stopped", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  const invoke = vi.fn(async (channel: string, args?: { game: string; priority: string }) => {
    if (channel !== "obs.native.state" && channel !== "obs.native.setMatchPriority") throw Error(channel);
    return { game: "trails", running: false, windowMatch: {
      kind: "window", title: "Trails", app: "sora_1st.exe", window_class: "FDKAppClass",
      priority: args?.priority ?? "executable",
    } };
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayPanel active gameId="trails" gameName="Trails" /></I18nProvider>));
    const select = host.querySelector("select")!;
    expect([...select.options].map(o => o.value)).toEqual(["title", "executable", "class"]);
    expect(select.value).toBe("executable");
    for (const priority of ["class", "title"]) {
      await act(async () => {
        select.value = priority;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(invoke).toHaveBeenLastCalledWith("obs.native.setMatchPriority", {game: "trails", priority});
      expect(select.value).toBe(priority);
    }
  } finally {
    await act(async () => root.unmount());
    if (original) Object.defineProperty(window, "ipcRenderer", original);
    else Reflect.deleteProperty(window, "ipcRenderer");
    vi.unstubAllGlobals();
  }
});
