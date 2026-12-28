import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

const requireModule = createRequire(import.meta.url);
const { JSDOM } = requireModule("jsdom") as {
  JSDOM: new (html: string, options: Record<string, unknown>) => any;
};

function loadVnGuideHud() {
  const htmlPath = path.resolve(process.cwd(), "GSM_Overlay/vn_guide_hud.html");
  const cssPath = path.resolve(process.cwd(), "GSM_Overlay/vn_guide_hud.css");
  const rendererPath = path.resolve(process.cwd(), "GSM_Overlay/vn_guide_hud_renderer.js");
  const css = fs.readFileSync(cssPath, "utf8");
  const html = fs
    .readFileSync(htmlPath, "utf8")
    .replace(/<link\b[^>]*rel="stylesheet"[^>]*>/g, `<style>${css}</style>`)
    .replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://127.0.0.1/vn_guide_hud.html", runScripts: "outside-only" });
  const commands: Array<{ action: string; value?: unknown }> = [];
  let stateHandler: ((state: Record<string, unknown>) => void) | null = null;
  let pointerHandler: ((point: Record<string, unknown>) => void) | null = null;

  Object.defineProperty(dom.window, "innerWidth", { value: 600, configurable: true });
  Object.defineProperty(dom.window, "innerHeight", { value: 300, configurable: true });

  dom.window.vnGuide = {
    onState: (cb: (state: Record<string, unknown>) => void) => {
      stateHandler = cb;
    },
    onPointer: (cb: (point: Record<string, unknown>) => void) => {
      pointerHandler = cb;
    },
    command: (action: string, value?: unknown) => {
      commands.push(value === undefined ? { action } : { action, value });
    },
  };

  const script = fs.readFileSync(rendererPath, "utf8");
  vm.runInContext(script, dom.getInternalVMContext());

  const card = dom.window.document.querySelector(".card") as HTMLElement;
  let cardRect = { left: 0, top: 0, right: 180, bottom: 48, width: 180, height: 48 };
  card.getBoundingClientRect = () => cardRect as DOMRect;

  return {
    dom,
    card,
    commands,
    setCardRect: (next: typeof cardRect) => {
      cardRect = next;
    },
    emitState: (state: Record<string, unknown>) => stateHandler?.(state),
    emitPointer: (point: Record<string, unknown>) => pointerHandler?.(point),
  };
}

function baseState(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    visible: true,
    loading: false,
    error: "",
    mode: "always",
    displayStyle: "text",
    hoverControls: true,
    hudScale: 1,
    routeTitle: "Route A",
    index: 2,
    startIndex: 2,
    total: 10,
    kind: "choice",
    text: "調べる",
    complete: false,
    detected: false,
    rememberedChoice: false,
    tentative: false,
    saveNotice: false,
    saveInstructions: [],
    nextHotkey: "Alt+D",
    ...overrides,
  };
}

describe("VN Guide plain-text hover controls", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stays inactive when hoverControls is false", () => {
    const hud = loadVnGuideHud();
    try {
      hud.emitState(baseState({ hoverControls: false }));
      expect(hud.card.dataset.hoverControls).toBe("false");
      hud.emitPointer({ x: 40, y: 20, buttons: 0 });
      expect(hud.card.dataset.hoverExpanded).toBe("false");
      expect(hud.commands).toEqual([]);
    } finally {
      hud.dom.window.close();
    }
  });

  it("expands on pointer hover over text, preserves height across steps, and collapses after leaving", () => {
    vi.useFakeTimers();
    const hud = loadVnGuideHud();
    try {
      hud.emitState(baseState({ hoverControls: true }));
      expect(hud.card.dataset.hoverControls).toBe("true");
      expect(hud.card.dataset.hoverExpanded).toBe("false");

      // Pointer outside card text does not expand.
      hud.emitPointer({ x: 400, y: 200, buttons: 0 });
      expect(hud.card.dataset.hoverExpanded).toBe("false");
      expect(hud.commands).toEqual([]);

      // Pointer dragging through card text does not hijack an in-progress press.
      hud.emitPointer({ x: 40, y: 20, buttons: 1 });
      expect(hud.card.dataset.hoverExpanded).toBe("false");
      expect(hud.commands).toEqual([]);

      // Hovering over the text expands the compact controls and locks height.
      const footer = hud.dom.window.document.querySelector("footer") as HTMLElement;
      const header = hud.dom.window.document.querySelector("header") as HTMLElement;
      const route = hud.dom.window.document.getElementById("route") as HTMLElement;
      const status = hud.dom.window.document.getElementById("status") as HTMLElement;
      expect(hud.dom.window.getComputedStyle(footer).display).toBe("none");
      expect(hud.dom.window.getComputedStyle(header).display).toBe("none");

      hud.setCardRect({ left: 0, top: 0, right: 260, bottom: 96, width: 260, height: 96 });
      hud.emitPointer({ x: 40, y: 20, buttons: 0 });
      expect(hud.card.dataset.hoverExpanded).toBe("true");
      expect(hud.dom.window.getComputedStyle(footer).display).toBe("flex");
      expect(hud.dom.window.getComputedStyle(header).display).toBe("flex");
      expect(hud.dom.window.getComputedStyle(route).display).toBe("none");
      expect(hud.dom.window.getComputedStyle(status).display).toBe("none");
      expect((hud.dom.window.document.getElementById("next") as HTMLButtonElement).title).toBe("");
      expect((hud.dom.window.document.getElementById("hide") as HTMLButtonElement).title).toBe("");
      expect(hud.commands).toEqual([{ action: "hover-controls", value: true }]);
      expect(hud.card.style.getPropertyValue("--hover-min-height")).toBe("96px");

      // Clicking Next keeps controls open and preserves locked min-height if next step is shorter.
      const nextBtn = hud.dom.window.document.getElementById("next") as HTMLButtonElement;
      nextBtn.click();
      expect(hud.commands.at(-1)).toEqual({ action: "next" });
      hud.setCardRect({ left: 0, top: 0, right: 260, bottom: 72, width: 260, height: 72 });
      hud.emitState(baseState({ index: 3, startIndex: 3, text: "はい" }));
      expect(hud.card.dataset.hoverExpanded).toBe("true");
      expect(hud.card.style.getPropertyValue("--hover-min-height")).toBe("96px");

      // Moving outside while holding a mouse button keeps controls open until release.
      hud.emitPointer({ x: 400, y: 200, buttons: 1 });
      vi.advanceTimersByTime(300);
      expect(hud.card.dataset.hoverExpanded).toBe("true");

      // Moving outside with buttons released collapses after the leave grace delay.
      hud.emitPointer({ x: 400, y: 200, buttons: 0 });
      vi.advanceTimersByTime(100);
      expect(hud.card.dataset.hoverExpanded).toBe("true");
      vi.advanceTimersByTime(60);
      expect(hud.card.dataset.hoverExpanded).toBe("false");
      expect(hud.card.style.getPropertyValue("--hover-min-height")).toBe("");
      expect(hud.commands.at(-1)).toEqual({ action: "hover-controls", value: false });
    } finally {
      hud.dom.window.close();
    }
  });

  it("collapses immediately when Hide is clicked or the HUD hides", () => {
    const hud = loadVnGuideHud();
    try {
      hud.emitState(baseState({ hoverControls: true }));
      hud.emitPointer({ x: 40, y: 20, buttons: 0 });
      expect(hud.card.dataset.hoverExpanded).toBe("true");

      const hideBtn = hud.dom.window.document.getElementById("hide") as HTMLButtonElement;
      hideBtn.click();
      expect(hud.card.dataset.hoverExpanded).toBe("false");
      expect(hud.commands.slice(-2)).toEqual([
        { action: "hover-controls", value: false },
        { action: "hide" },
      ]);

      // Re-open, hover again, then hide remotely via state update.
      hud.emitState(baseState({ hoverControls: true, visible: true }));
      hud.emitPointer({ x: 40, y: 20, buttons: 0 });
      expect(hud.card.dataset.hoverExpanded).toBe("true");
      hud.emitState(baseState({ hoverControls: true, visible: false }));
      expect(hud.card.dataset.hoverExpanded).toBe("false");
      expect(hud.commands.at(-1)).toEqual({ action: "hover-controls", value: false });
    } finally {
      hud.dom.window.close();
    }
  });

  it("enables Back at step 0 when a previous route is available and resets on choice confirmation", () => {
    const hud = loadVnGuideHud();
    try {
      const backBtn = hud.dom.window.document.getElementById("back") as HTMLButtonElement;

      // At step 0 with no previous route, Back is disabled.
      hud.emitState(baseState({ displayStyle: "card", index: 0, startIndex: 0, previousRoute: null }));
      expect(backBtn.disabled).toBe(true);
      expect(backBtn.textContent).toBe("Back");
      expect(backBtn.dataset.routeAction).toBe("false");
      expect(backBtn.title).toBe("");

      // At step 0 with a previous route, Back switches to the previous route.
      hud.emitState(baseState({
        displayStyle: "card",
        index: 0,
        startIndex: 0,
        previousRoute: { id: "one", title: "Route One" },
      }));
      expect(backBtn.disabled).toBe(false);
      expect(backBtn.textContent).toBe("Back to Route One");
      expect(backBtn.dataset.routeAction).toBe("true");
      expect(backBtn.title).toBe("Back to Route One");
      backBtn.click();
      expect(hud.commands.at(-1)).toEqual({ action: "back" });

      // In plain-text hover controls mode, Back stays enabled without setting a browser tooltip.
      hud.emitState(baseState({
        displayStyle: "text",
        hoverControls: true,
        index: 0,
        startIndex: 0,
        previousRoute: { id: "one", title: "Route One" },
      }));
      expect(backBtn.disabled).toBe(false);
      expect(backBtn.textContent).toBe("Back to Route One");
      expect(backBtn.dataset.routeAction).toBe("true");
      expect(backBtn.title).toBe("");

      // Pending catch-up undo keeps Back as a regular step-back action.
      hud.emitState(baseState({
        displayStyle: "card",
        index: 0,
        startIndex: 0,
        recoveredFrom: 0,
        previousRoute: { id: "one", title: "Route One" },
      }));
      expect(backBtn.disabled).toBe(false);
      expect(backBtn.textContent).toBe("Back");
      expect(backBtn.dataset.routeAction).toBe("false");
      expect(backBtn.title).toBe("");

      // Choice confirmation clears Back content so no route info leaks in hidden DOM.
      hud.emitState(baseState({ displayStyle: "card", loggedChoice: "調べる" }));
      expect(backBtn.disabled).toBe(true);
      expect(backBtn.textContent).toBe("");
      expect(backBtn.title).toBe("");
      expect(backBtn.dataset.routeAction).toBe("false");
    } finally {
      hud.dom.window.close();
    }
  });
});
