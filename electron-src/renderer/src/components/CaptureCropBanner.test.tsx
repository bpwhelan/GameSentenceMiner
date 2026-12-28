// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import {
  CaptureCropBanner, CropBannerLocationContext, DesktopCropBanner, PreviewCropBanner,
  type CaptureCrop, type CropBannerLocation,
} from "./CaptureCropBanner";

vi.mock("../lib/ipc", () => ({ invokeIpc: vi.fn() }));
const invoke = vi.mocked(invokeIpc);
const sides = { x: 320, y: 0, width: 1920, height: 1440, reference_width: 2560, reference_height: 1440 };
const game = "game-1";
const source = "window-1";
const suggestion = (crop: CaptureCrop, previousCrop: CaptureCrop | null = null) => ({
  game, source, name: "Demonbane", crop, previousCrop, running: true,
});
let crop: CaptureCrop | null;
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  host = document.createElement("div");
  root = createRoot(host);
  crop = sides;
  invoke.mockReset().mockImplementation(async channel => {
    if (channel === "obs.native.cropSuggestion") return crop && suggestion(crop);
    if (channel === "obs.native.setCrop") { crop = null; return null; }
    throw Error(channel);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const tick = (ms = 10_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label);
const mount = () => act(async () => root.render(<I18nProvider><CaptureCropBanner /></I18nProvider>));

it.each([
  [sides, "Black bars on both sides", "4:3"],
  [{ x: 0, y: 128, width: 2560, height: 1080, reference_width: 2560, reference_height: 1336 }, "Black bars above and below", "21:9"],
  [{ x: 128, y: 32, width: 1280, height: 1024, reference_width: 1536, reference_height: 1088 }, "Black borders around", "5:4"],
  [{ x: 656, y: 0, width: 608, height: 1080, reference_width: 1920, reference_height: 1080 }, "Black bars on both sides", "9:16"],
  [{ x: 97, y: 0, width: 1726, height: 1080, reference_width: 1920, reference_height: 1080 }, "Black bars on both sides", "16:10"],
  [{ x: 110, y: 0, width: 1700, height: 900, reference_width: 1920, reference_height: 900 }, "Black bars on both sides", "1700 × 900"],
] as const)("offers stable borders in source pixels, with the action labeled %s", async (candidate, title, aspect) => {
  crop = candidate;
  await mount();
  await tick(2500);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await tick(7499);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe("");
  await tick(1);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain(title);
  expect(host.textContent).toContain("Demonbane");
  expect(host.textContent).toContain(candidate.width + " × " + candidate.height + " px");
  expect(invoke.mock.calls.every(([channel]) => channel === "obs.native.cropSuggestion")).toBe(true);
  await act(async () => button("Crop to " + aspect)!.click());
  expect(invoke).toHaveBeenCalledWith("obs.native.setCrop", { game, source, crop: candidate, previousCrop: null, requireDetected: true });
  expect(host.textContent).toBe("");
});

it("remembers a dismissed geometry and waits for a new one to stabilize", async () => {
  await mount();
  await tick();
  await act(async () => button("Keep full frame")!.click());
  await act(async () => root.render(null));
  await mount();
  await tick();
  expect(host.textContent).toBe("");
  crop = { ...sides, x: 128, width: 2304 };
  await tick();
  expect(host.textContent).toBe("");
  await tick();
  expect(button("Crop to 16:10")).toBeDefined();
  crop = null;
  await tick();
  expect(host.textContent).toBe("");
  expect(invoke.mock.calls.some(([channel]) => channel === "obs.native.setCrop")).toBe(false);
});

it("displays a failed recheck and clears the suggestion when the borders disappear", async () => {
  await mount();
  await tick();
  invoke.mockRejectedValueOnce(Error("stale_crop"));
  await act(async () => button("Crop to 4:3")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t apply this crop");
  crop = null;
  await tick();
  expect(host.textContent).toBe("");
});

it("rechecks and offers the full 16:9 frame after applying a 4:3 crop", async () => {
  const full = { ...sides, x: 0, width: sides.reference_width };
  let savedCrop: CaptureCrop | null = null;
  invoke.mockImplementation(async (channel, request) => {
    if (channel === "obs.native.cropSuggestion") return crop && suggestion(crop, savedCrop);
    if (channel === "obs.native.setCrop") {
      const proposed = (request as { crop: CaptureCrop }).crop;
      savedCrop = proposed.width === full.width ? null : proposed;
      crop = null;
      return;
    }
    throw Error(channel);
  });
  await mount();
  await tick();
  await act(async () => button("Crop to 4:3")!.click());
  expect(savedCrop).toEqual(sides);
  await tick();
  expect(host.textContent).toBe("");
  crop = full;
  await tick();
  expect(host.textContent).toBe("");
  await tick();
  expect(button("Keep current crop")).toBeDefined();
  await act(async () => button("Restore full 16:9 frame")!.click());
  expect(invoke).toHaveBeenLastCalledWith("obs.native.setCrop", {
    game, source, previousCrop: sides, crop: full, requireDetected: true,
  });
  expect(savedCrop).toBeNull();
});

it("keeps a dismissed full-frame restore hidden even after the window resizes", async () => {
  crop = { x: 0, y: 0, width: 2560, height: 1440, reference_width: 2560, reference_height: 1440 };
  invoke.mockImplementation(async channel => {
    if (channel === "obs.native.cropSuggestion") return crop && suggestion(crop, sides);
    throw Error(channel);
  });
  await mount();
  await tick();
  expect(button("Restore full 16:9 frame")).toBeDefined();
  await act(async () => button("Keep current crop")!.click());
  expect(host.textContent).toBe("");
  crop = { x: 0, y: 0, width: 1280, height: 720, reference_width: 1280, reference_height: 720 };
  await act(async () => root.render(null));
  await mount();
  await tick();
  await tick();
  expect(host.textContent).toBe("");
});

it("moves the single desktop suggestion into the wizard while it is open", async () => {
  function Shell({ open }: { open: boolean }) {
    const [location, setLocation] = useState<CropBannerLocation | null>(null);
    return <CropBannerLocationContext.Provider value={setLocation}>
      <header><DesktopCropBanner location={location} /></header>
      {open && <section role="dialog"><PreviewCropBanner game={game} /></section>}
    </CropBannerLocationContext.Provider>;
  }
  const render = (open: boolean) => act(async () => root.render(<I18nProvider><Shell open={open} /></I18nProvider>));
  await render(false);
  await tick();
  expect(host.querySelector("header button")?.textContent).toBe("Crop to 4:3");
  await render(true);
  invoke.mockClear();
  await tick();
  expect(host.querySelector("header button")).toBeNull();
  expect(host.querySelector('[role="dialog"] button')?.textContent).toBe("Crop to 4:3");
  expect(invoke).toHaveBeenCalledExactlyOnceWith("obs.native.cropSuggestion", { game });
  await render(false);
  await tick();
  expect(host.querySelector("header button")?.textContent).toBe("Crop to 4:3");
});
