// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { OCRCaptureMap } from "./OCRCaptureMap";

const scene = {id:"id",name:"Game"};
const frame = {sceneId:"id",sceneName:"Game",sourceName:"Capture",width:800,height:400,
  imageData:"data:image/jpeg;base64,YQ==",capturedAt:1,boxes:[]};
const invoke = vi.fn(), saved = vi.fn();
let container: HTMLDivElement, root: Root;
const render = (active: boolean) => act(async () => root.render(<I18nProvider><OCRCaptureMap active={active} disabled={false}
  config={null} scene={scene} ocrRunning={false} onSaved={saved} /></I18nProvider>));
beforeEach(async () => {
  localStorage.clear();
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  saved.mockReset();
  invoke.mockReset().mockImplementation(async (channel, req) => {
    if (channel === "ocr.get-preview") return frame;
    if (channel === "ocr.preview-layout") return {rects:[],revision:"before",help:false};
    if (channel === "ocr.apply-preview-layout") return {revision:"after",config:{rectangles:req.rects}};
    throw Error(channel);
  });
  Object.defineProperty(window,"ipcRenderer",{configurable:true,value:{invoke}});
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await render(true);
  await act(async () => container.querySelector<HTMLButtonElement>(".desk-map-canvas")!.click());
});
afterEach(async () => {
  await act(async () => root.unmount()); container.remove();
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const click = async (label: string) => act(async () => {
  const button = [...container.querySelectorAll(".ocr-selector-workspace button")].find(b => b.textContent?.includes(label));
  expect(button, label).toBeDefined(); button!.click();
});
function selectorPointer() {
  const stage = container.querySelector<HTMLElement>(".ocr-selector-stage")!;
  stage.setPointerCapture = vi.fn();
  vi.spyOn(container.querySelector(".ocr-selector-image")!, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, frame.width, frame.height));
  return (name: string, options: PointerEventInit) => stage.dispatchEvent(
    new PointerEvent(name, { bubbles: true, pointerId: 1, ...options })
  );
}

it("opens the shared selector in the hub and keeps edits through live frames", async () => {
  expect(container.querySelector(".ocr-selector-workspace")).not.toBeNull();
  const modes = [...container.querySelectorAll(".ocr-selector-toolbar button[aria-pressed]:not(.live)")];
  expect(modes.map(button => button.textContent)).toEqual(["🟢 Normal", "🟠 Exclusion", "🟣 Secondary", "⬛ Black Hole"]);
  expect(modes.every(button => button.hasAttribute("title"))).toBe(true);
  await click("Auto-Refresh");
  await click("Auto-Send");
  await click("All");
  invoke.mockImplementationOnce(async () => ({...frame,imageData:"data:image/jpeg;base64,Yg=="}));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(container.querySelector(".ocr-selector-image img")?.getAttribute("src")).toContain("Yg==");
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(1);
  await click("Undo"); expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(0);
  await click("Redo");
  await click("Save areas");
  expect(invoke).toHaveBeenCalledWith("ocr.apply-preview-layout", expect.objectContaining({
    sceneId:"id",sceneName:"Game",revision:"before",rects:[expect.objectContaining({xywh:[0,0,1,1]})]
  }));
  expect(saved).toHaveBeenCalledOnce();
  expect(container.querySelector(".ocr-selector-workspace")).toBeNull();
});

it("offers four drawing modes and keeps Ctrl+Alt for black holes without an Alt-only mode", async () => {
  const pointer = selectorPointer();
  await act(async () => { pointer("pointerdown", {button: 2, clientX: 100, clientY: 50}); });
  const menu = container.querySelector(".ocr-selector-menu")!;
  expect(menu.textContent).not.toContain("Exclusive");
  expect([...menu.querySelectorAll("button")].filter(b => b.textContent?.includes("Draw "))).toHaveLength(4);
  await act(async () => {
    menu.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}));
  });
  for (const keys of [{altKey:true}, {ctrlKey:true, altKey:true}, {ctrlKey:true}, {shiftKey:true}]) {
    await act(async () => {
      pointer("pointerdown", {clientX: 0, clientY: 0, ...keys});
      pointer("pointerup", {clientX: 400, clientY: 200, ...keys});
    });
  }
  await click("Save areas");
  const areas = invoke.mock.calls.find(([channel]) => channel === "ocr.apply-preview-layout")![1].rects;
  expect(areas).toEqual([
    {xywh:[0,0,0.5,0.5], excluded:false, secondary:false},
    {xywh:[0,0,0.5,0.5], blackHole:true},
    {xywh:[0,0,0.5,0.5], excluded:false, secondary:true},
    {xywh:[0,0,0.5,0.5], excluded:true, secondary:false}
  ]);
});

it("requires opt-in, lets users adjust only green boxes, and keeps levels while disabled", async () => {
  await click("Close");
  const rects = [{xywh:[0,0.5,1,0.5]}, {xywh:[0,0,1,0.5], priority:2},
    ...[{excluded:true}, {secondary:true}, {blackHole:true}].map(flags => ({xywh:[0,0,0.1,0.1], ...flags}))];
  invoke.mockResolvedValueOnce({rects, revision:"layout", help:false});
  await act(async () => container.querySelector<HTMLButtonElement>(".desk-map-canvas")!.click());
  const toggle = container.querySelector<HTMLInputElement>(".ocr-selector-priority-toggle input")!;
  expect(toggle.checked).toBe(false);
  expect(container.querySelector(".ocr-selector-priority")).toBeNull();
  expect(container.querySelector(".ocr-selector-priorities")).toBeNull();
  await act(async () => toggle.click());
  const levels = () => [...container.querySelectorAll(".ocr-selector-priorities output")].map(el => el.textContent);
  expect(levels()).toEqual(["Normal", "Priority 2"]);
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  expect(button("Lower priority for area 1").disabled).toBe(true);
  const pointer = selectorPointer();
  await act(async () => {
    pointer("pointerdown", {clientX: 200, clientY: 350});
    pointer("pointerup", {clientX: 200, clientY: 350});
  });
  expect(document.activeElement).toBe(button("Raise priority for area 1"));
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(5);
  await act(async () => button("Raise priority for area 1").click());
  expect(levels()).toEqual(["Priority 1", "Priority 2"]);
  await click("Undo");
  expect(levels()).toEqual(["Normal", "Priority 2"]);
  await click("Redo");
  await act(async () => button("Lower priority for area 2").click());
  expect(levels()).toEqual(["Priority 1", "Priority 1"]);
  await act(async () => toggle.click());
  expect(container.querySelector(".ocr-selector-priority")).toBeNull();
  expect(levels()).toEqual([]);
  await click("Undo");
  expect(levels()).toEqual(["Priority 1", "Priority 1"]);
  await click("Redo");
  await click("Close");
  expect(invoke).toHaveBeenCalledWith("ocr.apply-preview-layout", expect.objectContaining({
    priorityEnabled:false, rects:[{...rects[0], priority:1}, {...rects[1], priority:1}, ...rects.slice(2)]
  }));
});

it("flushes a switch-only edit on close even after Auto-Send saved the opposite setting", async () => {
  const toggle = container.querySelector<HTMLInputElement>(".ocr-selector-priority-toggle input")!;
  await act(async () => toggle.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await act(async () => toggle.click());
  await click("Close");
  const writes = invoke.mock.calls.filter(([cmd]) => cmd === "ocr.apply-preview-layout");
  expect(writes.map(([,req]) => [req.revision, req.priorityEnabled])).toEqual([["before", true], ["after", false]]);
});

it("shows configured priorities on green areas and preserves them through Select All and save", async () => {
  await click("Close");
  const priorityArea = {xywh:[0.2,0.1,0.5,0.3], priority:2};
  invoke.mockResolvedValueOnce({rects:[priorityArea, {xywh:[0,0.5,1,0.5]}], priorityEnabled:true, revision:"layout", help:false});
  await act(async () => container.querySelector<HTMLButtonElement>(".desk-map-canvas")!.click());
  const badge = container.querySelector(".ocr-selector-priority");
  expect(badge?.textContent).toBe("Priority 2");
  expect(badge?.parentElement?.style.getPropertyValue("--area-color")).toBe("#0f0");
  await click("All");
  const pointer = selectorPointer();
  await act(async () => {
    pointer("pointerdown", {clientX:200, clientY:100});
    pointer("pointerup", {clientX:200, clientY:100});
  });
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Lower priority for area 1");
  expect(badge?.parentElement?.classList.contains("highlighted")).toBe(true);
  await act(async () => { pointer("pointerdown", {button:2, clientX:200, clientY:100}); });
  await click("Delete #1 (Priority 2)");
  expect(container.querySelector(".ocr-selector-priority")).toBeNull();
  await click("Undo");
  await click("Save areas");
  expect(invoke).toHaveBeenCalledWith("ocr.apply-preview-layout", expect.objectContaining({
    revision:"layout", priorityEnabled:true, rects:[priorityArea, expect.objectContaining({xywh:[0,0,1,1]})]
  }));
});

it("treats inactive levels like any other green area and restores them in one Undo", async () => {
  await click("Close");
  const rects = [{xywh:[0,0.5,1,0.5]}, {xywh:[0,0,1,0.5], priority:255}];
  invoke.mockResolvedValueOnce({rects, priorityEnabled:false, revision:"layout", help:false});
  await act(async () => container.querySelector<HTMLButtonElement>(".desk-map-canvas")!.click());
  await click("All");
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(1);
  await click("Undo");
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(2);
  await act(async () => container.querySelector<HTMLInputElement>(".ocr-selector-priority-toggle input")!.click());
  expect(container.querySelector(".ocr-selector-priority")?.textContent).toBe("Priority 255");
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Raise priority for area 2"]')?.disabled).toBe(true);
});

it("keeps drafts on a conflicting save and discards them on cancel", async () => {
  await click("Auto-Send");
  await click("All");
  invoke.mockResolvedValueOnce({error:"conflict", revision:"external"});
  await click("Save areas");
  expect(container.querySelector("[role=alert]")?.textContent).toContain("changed elsewhere");
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(1);
  await click("Cancel");
  expect(saved).not.toHaveBeenCalled();
  expect(container.querySelector(".ocr-selector-workspace")).toBeNull();
});
it("pauses Auto-Send on conflict and lets Escape discard the draft without retrying", async () => {
  await click("All");
  invoke.mockResolvedValueOnce({error:"conflict", revision:"external"});
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(container.querySelector("[role=alert]")?.textContent).toContain("changed elsewhere");
  expect(container.querySelector(".ocr-selector-toolbar .live")?.getAttribute("aria-pressed")).toBe("false");
  await click("Undo");
  await click("Redo");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
    container.querySelector(".ocr-selector-workspace")!.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}));
  });
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "ocr.apply-preview-layout")).toHaveLength(1);
  expect(saved).not.toHaveBeenCalled();
  expect(container.querySelector(".ocr-selector-workspace")).toBeNull();
});

it("stops a queued Save when the in-flight Auto-Send conflicts and keeps the latest draft", async () => {
  let resolve!: (value: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await click("All");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await click("Undo");
  await click("Save areas");
  await act(async () => { resolve({error:"conflict", revision:"external"}); });
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "ocr.apply-preview-layout")).toHaveLength(1);
  expect(saved).not.toHaveBeenCalled();
  await click("Overwrite saved areas");
  expect(invoke).toHaveBeenCalledWith("ocr.apply-preview-layout", expect.objectContaining({
    revision:"external", rects:[]
  }));
  expect(saved).toHaveBeenCalledOnce();
});

it("only overwrites the conflicting revision explicitly and checks for further changes", async () => {
  await click("All");
  invoke.mockResolvedValueOnce({error:"conflict", revision:"external"});
  await click("Close");
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(1);
  invoke.mockResolvedValueOnce({error:"conflict", revision:"newer"});
  await click("Overwrite saved areas");
  expect(saved).not.toHaveBeenCalled();
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(1);
  await click("Overwrite saved areas");
  const writes = invoke.mock.calls.filter(([cmd]) => cmd === "ocr.apply-preview-layout");
  expect(writes.map(([,req]) => req.revision)).toEqual(["before", "external", "newer"]);
  expect(writes[2][1].rects).toEqual(writes[0][1].rects);
  expect(saved).toHaveBeenCalledOnce();
  expect(container.querySelector(".ocr-selector-workspace")).toBeNull();
});

it("allows cancel after a scene change during Auto-Send without offering overwrite", async () => {
  await click("All");
  invoke.mockResolvedValueOnce({error:"sceneChanged"});
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(container.querySelector("[role=alert]")?.textContent).toContain("scene changed");
  expect(container.querySelector("[role=alert] button")).toBeNull();
  await click("Cancel");
  expect(saved).not.toHaveBeenCalled();
  expect(container.querySelector(".ocr-selector-workspace")).toBeNull();
});

it("serializes the final save after Auto-Send with the updated file revision", async () => {
  await click("All");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await click("Undo");
  await click("Save areas");
  const writes = invoke.mock.calls.filter(([channel]) => channel === "ocr.apply-preview-layout");
  expect(writes.map(([,req]) => req.revision)).toEqual(["before", "after"]);
  expect(writes[0][1].rects).toHaveLength(1);
  expect(writes[1][1].rects).toHaveLength(0);
});

it("opens frozen, refreshes every second when enabled even in the background, and restores compact timing", async () => {
  const count = () => invoke.mock.calls.filter(([channel]) => channel === "ocr.get-preview").length;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const initial = count();
  await advance(16000);
  expect(count()).toBe(initial);
  await click("⟳ Refresh");
  expect(count()).toBe(initial + 1);

  await click("Auto-Refresh");
  const enabled = count();
  await advance(900);
  vi.mocked(document.hasFocus).mockReturnValue(false);
  window.dispatchEvent(new Event("blur"));
  await advance(100);
  expect(count()).toBe(enabled + 1);
  await advance(2000);
  expect(count()).toBe(enabled + 3);
  await click("Auto-Refresh");
  await advance(15000);
  expect(count()).toBe(enabled + 3);
  await click("Auto-Refresh");

  await click("Close");
  expect(saved).not.toHaveBeenCalled();
  const closed = count();
  await advance(14999);
  expect(count()).toBe(closed);
  await advance(1);
  expect(count()).toBe(closed + 1);
  await act(async () => container.querySelector<HTMLButtonElement>(".desk-map-canvas")!.click());
  const reopened = count();
  await advance(1000);
  expect(count()).toBe(reopened + 1);
});

it("preserves drafts and undo across tabs, ignores hidden shortcuts, and restores the preference after remount", async () => {
  await click("Auto-Send");
  await click("All");
  await click("Auto-Refresh");
  await render(false);
  const count = invoke.mock.calls.length;
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"}));
    await vi.advanceTimersByTimeAsync(20000);
  });
  expect(invoke).toHaveBeenCalledTimes(count);
  await render(true);
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(1);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "ocr.preview-layout")).toHaveLength(1);
  await click("Undo");
  expect(container.querySelectorAll(".ocr-selector-box")).toHaveLength(0);
  await act(async () => root.render(null));
  await render(true);
  await act(async () => container.querySelector<HTMLButtonElement>(".desk-map-canvas")!.click());
  const toggle = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Auto-Refresh"));
  expect(toggle?.getAttribute("aria-pressed")).toBe("true");
});

it("keeps the manually refreshed image when returning to a frozen editor", async () => {
  const updated = {...frame, imageData: "data:image/jpeg;base64,Yg=="};
  invoke.mockResolvedValueOnce(updated);
  await click("⟳ Refresh");
  const requests = invoke.mock.calls.length;
  await render(false);
  await render(true);
  expect(container.querySelector(".ocr-selector-image img")?.getAttribute("src")).toBe(updated.imageData);
  expect(invoke.mock.calls).toHaveLength(requests);
});
