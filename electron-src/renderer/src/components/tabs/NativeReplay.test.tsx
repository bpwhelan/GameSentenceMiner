// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { NativeReplayStatus, NativeReplaySetting } from "./NativeReplay";

it.each(["win32", "linux", "darwin"])("switches recorders only on an explicit click on %s", async platform => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("gsmEnv", { platform });
  const nativeDefault = platform === "win32";
  const invoke = vi.fn(async (channel: string, enabled = nativeDefault) => {
    if (channel !== "obs.native.preference" && channel !== "obs.native.setEnabled") throw Error(channel);
    return { active: enabled, enabled };
  });
  const on = vi.fn(() => () => {});
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke, on } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<I18nProvider><NativeReplaySetting active /></I18nProvider>));
    const toggle = host.querySelector("input")!;
    expect(invoke).toHaveBeenCalledExactlyOnceWith("obs.native.preference");
    expect(host.querySelector("label")?.textContent).toContain(nativeDefault ? "OBS Studio" : "native replay");
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.setEnabled", !nativeDefault);
    expect(toggle.checked).toBe(true);
    await act(async () => toggle.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.setEnabled", nativeDefault);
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

it("waits for a Wayland share and lets the user retry after cancelling", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  let requestingShare = true;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === "obs.native.start") requestingShare = true;
    else if (channel !== "obs.native.state") throw Error(channel);
    return { running: false, needsShare: true, requestingShare };
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayStatus active game={{ id: "game", name: "EVE" }} /></I18nProvider>));
    expect(host.textContent).toContain("Waiting for screen sharing");
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Start capture"]')?.disabled).toBe(true);
    requestingShare = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(invoke.mock.calls.every(([channel]) => channel === "obs.native.state")).toBe(true);
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "Resume capture");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.start", { game: "game" });
    expect(host.textContent).toContain("Waiting for screen sharing");
    expect(host.textContent).not.toContain("Replay buffer stopped");
  } finally {
    await act(async () => root.unmount());
    if (original) Object.defineProperty(window, "ipcRenderer", original);
    else Reflect.deleteProperty(window, "ipcRenderer");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("switches a saved title trim to automatic even at the same size and can keep the decorated frame", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  const clientCrop = { x: 0, y: 28, width: 1280, height: 720, reference_width: 1280, reference_height: 748 };
  let crop: typeof clientCrop | null = clientCrop;
  const invoke = vi.fn(async (channel: string, args?: { crop: typeof crop }) => {
    if (channel === "obs.native.state") return { running: true };
    if (channel === "obs.native.capturePreview") return {
      crop, clientCrop, source: "portal:window:5", image: "data:image/png;base64,eA==", width: 1280, height: 748,
    };
    if (channel === "obs.native.setCrop") { crop = args!.crop; return null; }
    throw Error(channel);
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => (b.ariaLabel || b.textContent) === name)!;
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayStatus active game={{ id: "game", name: "VN" }} /></I18nProvider>));
    await act(async () => button("Capture preview").click());
    await act(async () => button("Crop output").click());
    expect(button("Apply crop").disabled).toBe(true);
    await act(async () => button("Auto-crop title bar").click());
    expect(host.textContent).toContain("1280 × 720 px");
    await act(async () => button("Apply crop").click());
    expect(crop).toBeNull();
    await act(async () => button("Crop output").click());
    expect(button("Auto-crop title bar").disabled).toBe(true);
    expect(host.textContent).toContain("1280 × 720 px");
    await act(async () => button("Use full frame").click());
    await act(async () => button("Apply crop").click());
    expect(crop).toEqual({ ...clientCrop, y: 0, height: 748 });
  } finally {
    await act(async () => root.unmount());
    host.remove();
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
  const suggestion = { x: 320, y: 0, width: 1360, height: 1000, reference_width: 2000, reference_height: 1000 };
  let suggestedCrop: typeof crop | null = suggestion;
  const invoke = vi.fn(async (channel: string, args?: { fullSource?: boolean; detectBlackBars?: boolean }) => {
    if (channel === "obs.native.state") return { running: true };
    if (channel === "obs.native.capturePreview") return {
      crop, source: "window", image: "data:image/png;base64,eA==",
      width: args?.fullSource ? 2000 : 1600, height: 1000,
      ...(args?.detectBlackBars && { suggestedCrop }),
    };
    if (channel === "obs.native.setCrop") return null;
    throw Error(channel);
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => (b.ariaLabel || b.textContent) === name)!;
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayStatus active game={{ id: "game", name: "EVE" }} /></I18nProvider>));
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(["obs.native.state"]);
    await act(async () => button("Capture preview").click());
    expect(host.querySelector("dialog")?.textContent).toContain("1600 × 1000 px");
    const trims = () => [...host.querySelectorAll("input")].map(input => input.valueAsNumber);
    await act(async () => button("Crop black bars").click());
    expect(trims()).toEqual([320, 320, 0, 0]);
    expect(invoke.mock.calls.some(([channel]) => channel === "obs.native.setCrop")).toBe(false);
    await act(async () => button("Apply crop").click());
    expect(invoke).toHaveBeenCalledWith("obs.native.setCrop", { game: "game", source: "window", previousCrop: crop, crop: suggestion, blackBars: true });
    // Modifying edges after detecting black bars saves a custom crop instead.
    await act(async () => button("Crop black bars").click());
    const topInput = host.querySelectorAll<HTMLInputElement>("input")[2]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(topInput, "30");
      topInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(trims()).toEqual([320, 320, 30, 0]);
    await act(async () => button("Apply crop").click());
    expect(invoke).toHaveBeenCalledWith("obs.native.setCrop", {
      game: "game", source: "window", previousCrop: crop,
      crop: { x: 320, y: 30, width: 1360, height: 970, reference_width: 2000, reference_height: 1000 },
    });
    suggestedCrop = null;
    await act(async () => button("Crop black bars").click());
    expect(host.querySelector('[role="status"]')?.textContent).toContain("No clear pair");
    expect(trims()).toEqual([200, 200, 0, 0]);
    expect(button("Apply crop").disabled).toBe(true);
    await act(async () => button("Cancel").click());
    await act(async () => button("Crop output").click());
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

it.each([
  ["win32", "Show in Explorer"],
  ["darwin", "Show in Finder"],
  ["linux", "Show in folder"],
])("offers open-video and reveal actions after manually saving a replay on %s", async (platform, revealLabel) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("gsmEnv", { platform });
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  const savedPath = "C:\\Videos\\Replay-2026.mp4";
  let running = true;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === "obs.native.state") return { running, seconds: 20 };
    if (channel === "obs.native.save") return { savedReplayPath: savedPath };
    if (channel === "obs.native.stop") { running = false; return { running, seconds: 0 }; }
    if (channel === "obs.native.openReplay" || channel === "obs.native.revealReplay") return null;
    throw Error(channel);
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find(b => (b.ariaLabel || b.textContent?.trim()) === label);
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayStatus active game={{ id: "game", name: "EVE" }} /></I18nProvider>));
    expect(button("Open video")).toBeUndefined();
    expect(button(revealLabel)).toBeUndefined();

    await act(async () => button("Save replay")!.click());
    expect(host.querySelector('[role="status"]')?.textContent).toContain(savedPath);

    const openBtn = button("Open video")!;
    const revealBtn = button(revealLabel)!;
    expect(openBtn).toBeDefined();
    expect(revealBtn).toBeDefined();
    expect(openBtn.hasAttribute("data-tip")).toBe(false);
    expect(revealBtn.hasAttribute("data-tip")).toBe(false);

    await act(async () => openBtn.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.openReplay", { path: savedPath });

    await act(async () => revealBtn.click());
    expect(invoke).toHaveBeenLastCalledWith("obs.native.revealReplay", { path: savedPath });

    // Stopping capture keeps the recently saved replay actions accessible.
    await act(async () => button("Stop capture")!.click());
    expect(button("Open video")).toBeDefined();
    expect(button(revealLabel)).toBeDefined();

    invoke.mockRejectedValueOnce(new Error("The saved replay file could not be found"));
    await act(async () => button("Open video")!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not be found");

    await act(async () => button("Dismiss")!.click());
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(button("Open video")).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    if (original) Object.defineProperty(window, "ipcRenderer", original);
    else Reflect.deleteProperty(window, "ipcRenderer");
    vi.unstubAllGlobals();
  }
});

it("auto-dismisses the saved replay notice after a delay unless hovered", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const original = Object.getOwnPropertyDescriptor(window, "ipcRenderer");
  const invoke = vi.fn(async (channel: string) => {
    if (channel === "obs.native.state") return { running: true, seconds: 20 };
    if (channel === "obs.native.save") return { savedReplayPath: "C:\\Videos\\Replay.mp4" };
    throw Error(channel);
  });
  Object.defineProperty(window, "ipcRenderer", { configurable: true, value: { invoke } });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find(b => (b.ariaLabel || b.textContent?.trim()) === label);
  try {
    await act(async () => root.render(<I18nProvider><NativeReplayStatus active game={{ id: "game", name: "EVE" }} /></I18nProvider>));
    await act(async () => button("Save replay")!.click());
    const toast = host.querySelector<HTMLElement>(".home-replay-saved")!;
    expect(toast).not.toBeNull();

    // Hovering pauses auto-dismiss.
    await act(async () => {
      toast.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(host.querySelector(".home-replay-saved")).not.toBeNull();

    // Leaving resumes auto-dismiss and removes the notice.
    await act(async () => {
      toast.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(host.querySelector(".home-replay-saved")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    if (original) Object.defineProperty(window, "ipcRenderer", original);
    else Reflect.deleteProperty(window, "ipcRenderer");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
