// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { Frontend } from "../../GSM_Overlay/yomitan/js/app/frontend.js";
import { Popup } from "../../GSM_Overlay/yomitan/js/app/popup.js";
import { DisplayAnki } from "../../GSM_Overlay/yomitan/js/display/display-anki.js";

describe("Yomitan popup hotkey forwarding", () => {
  it("forwards macOS Option+E (including Dead key) from host frame to visible popup", () => {
    const forwardGsmHotkey = vi.fn(() => true);
    const fakeFrontend = Object.create(Frontend.prototype);
    fakeFrontend._popup = {
      isVisibleSync: () => true,
      forwardGsmHotkey,
    };
    fakeFrontend._options = {
      inputs: {
        hotkeys: [
          {
            action: "addNote",
            argument: "0",
            key: "KeyE",
            modifiers: ["alt"],
            scopes: ["popup", "search"],
            enabled: true,
          },
          {
            action: "close",
            argument: "",
            key: "Escape",
            modifiers: [],
            scopes: ["popup"],
            enabled: true,
          },
        ],
      },
    };

    const preventDefault = vi.fn();
    fakeFrontend._onGsmKeyDownNonHotkey({
      code: "KeyE",
      key: "Dead",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      preventDefault,
    });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(forwardGsmHotkey).toHaveBeenCalledWith("KeyE", ["alt"]);

    // Unbound key combination should not be intercepted.
    const unboundPrevent = vi.fn();
    fakeFrontend._onGsmKeyDownNonHotkey({
      code: "KeyZ",
      key: "z",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      preventDefault: unboundPrevent,
    });
    expect(unboundPrevent).not.toHaveBeenCalled();
    expect(forwardGsmHotkey).toHaveBeenCalledTimes(1);
  });

  it("does not forward hotkeys when popup is hidden", () => {
    const forwardGsmHotkey = vi.fn(() => true);
    const fakeFrontend = Object.create(Frontend.prototype);
    fakeFrontend._popup = {
      isVisibleSync: () => false,
      forwardGsmHotkey,
    };
    fakeFrontend._options = {
      inputs: {
        hotkeys: [
          {
            action: "addNote",
            argument: "0",
            key: "KeyE",
            modifiers: ["alt"],
            scopes: ["popup"],
            enabled: true,
          },
        ],
      },
    };

    const preventDefault = vi.fn();
    fakeFrontend._onGsmKeyDownNonHotkey({
      code: "KeyE",
      key: "Dead",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      preventDefault,
    });

    expect(preventDefault).not.toHaveBeenCalled();
    expect(forwardGsmHotkey).not.toHaveBeenCalled();
  });

  it("targets the deepest visible nested popup iframe when forwarding hotkeys", () => {
    const parentPost = vi.fn();
    const childPost = vi.fn();
    const childPopup = {
      _child: null,
      _targetOrigin: "gsm-yomitan://localhost",
      _frame: { contentWindow: { postMessage: childPost } },
      isVisibleSync: () => true,
    };
    const rootPopup = Object.create(Popup.prototype);
    rootPopup._child = childPopup;
    rootPopup._targetOrigin = "gsm-yomitan://localhost";
    rootPopup._frame = { contentWindow: { postMessage: parentPost } };

    expect(rootPopup.forwardGsmHotkey("KeyE", ["alt"])).toBe(true);
    expect(parentPost).not.toHaveBeenCalled();
    expect(childPost).toHaveBeenCalledWith(
      { type: "gsm-yomitan-hotkey", key: "KeyE", modifiers: ["alt"] },
      "gsm-yomitan://localhost",
    );
  });

  it("simulates forwarded hotkeys inside DisplayAnki including modifier-only bindings", () => {
    const simulate = vi.fn(() => true);
    const invokeHandlers = vi.fn(() => true);
    const fakeDisplayAnki = Object.create(DisplayAnki.prototype);
    fakeDisplayAnki._display = {
      hotkeyHandler: {
        simulate,
        _hotkeys: new Map([[null, { handlers: [{ modifiers: new Set(["alt"]), action: "close" }] }]]),
        _invokeHandlers: invokeHandlers,
      },
    };

    fakeDisplayAnki._onGsmPostMessage({
      data: { type: "gsm-yomitan-hotkey", key: "KeyE", modifiers: ["alt"] },
    });
    expect(simulate).toHaveBeenCalledWith("KeyE", ["alt"]);

    fakeDisplayAnki._onGsmPostMessage({
      data: { type: "gsm-yomitan-hotkey", key: null, modifiers: ["alt"] },
    });
    expect(invokeHandlers).toHaveBeenCalledWith(
      ["alt"],
      { handlers: [{ modifiers: new Set(["alt"]), action: "close" }] },
      "",
    );
  });
});

describe("portable dictionary preload multi-origin popup bridge", () => {
  const preloadTemplate = fs.readFileSync(
    path.resolve(process.cwd(), "src-tauri/preloads/dictionary_preload.js"),
    "utf8",
  );

  function loadPreload(config: Record<string, unknown>, env: Record<string, unknown>) {
    const source = preloadTemplate.replace("__GSM_DICTIONARY_CONFIG__", JSON.stringify(config));
    const context = vm.createContext({
      Map,
      Set,
      Promise,
      URL,
      Request,
      Response,
      MessageChannel,
      Uint8Array,
      Uint32Array,
      crypto: globalThis.crypto,
      setTimeout,
      clearTimeout,
      console,
      fetch: vi.fn(),
      ...env,
    });
    context.globalThis = context;
    context.window = env.window ?? context;
    vm.runInContext(source, context);
    return context;
  }

  it("reports macOS platform in popup frames without window.gsmEnv and uses TextFeed ancestorOrigin", async () => {
    const parentPostMessage = vi.fn();
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const popupWindow = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener: vi.fn(),
      parent: { postMessage: parentPostMessage },
      top: {},
      frames: [],
    };
    const config = {
      id: "yomitan-id",
      base: "gsm-yomitan://localhost",
      hostOrigin: "gsm://localhost",
      hostOrigins: ["gsm://localhost", "http://localhost:7275"],
      platform: "darwin",
      manifest: { name: "Yomitan" },
      extensions: [
        {
          id: "yomitan-id",
          base: "gsm-yomitan://localhost",
          manifest: { name: "Yomitan" },
        },
      ],
    };

    const ctx = loadPreload(config, {
      window: popupWindow,
      location: {
        href: "gsm-yomitan://localhost/popup.html",
        origin: "gsm-yomitan://localhost",
        ancestorOrigins: ["http://localhost:7275"],
      },
      document: { readyState: "complete", referrer: "" },
      navigator: { language: "en-US" },
    });

    expect(parentPostMessage).toHaveBeenCalledTimes(1);
    expect(parentPostMessage.mock.calls[0][1]).toBe("http://localhost:7275");
    const info = await ctx.chrome.runtime.getPlatformInfo();
    expect(info.os).toBe("mac");
  });

  it("probes allowed hostOrigins when ancestorOrigins and referrer are unavailable", () => {
    const parentListeners: Array<(event: unknown) => void> = [];
    const popupListeners: Array<(event: unknown) => void> = [];
    const childWindow: Record<string, unknown> = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "message") popupListeners.push(fn);
      },
      removeEventListener: vi.fn(),
      frames: [],
      top: {},
    };
    const hostWindow: Record<string, unknown> = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        if (type === "message") parentListeners.push(fn);
      },
      frames: [childWindow],
      __GSM_INVOKE__: vi.fn(async () => ({ ok: true })),
    };
    hostWindow.top = hostWindow;
    childWindow.postMessage = (data: unknown, targetOrigin: string) => {
      if (targetOrigin === "gsm-yomitan://localhost") {
        for (const fn of [...popupListeners]) {
          fn({ data, origin: "http://localhost:7275", source: hostWindow });
        }
      }
    };
    const postedToHost: Array<{ data: unknown; origin: string; ports: unknown[] }> = [];
    hostWindow.postMessage = (data: unknown, targetOrigin: string, transfer?: unknown[]) => {
      postedToHost.push({ data, origin: targetOrigin, ports: transfer ?? [] });
      if (targetOrigin === "http://localhost:7275") {
        for (const fn of [...parentListeners]) {
          fn({ data, origin: "gsm-yomitan://localhost", source: childWindow, ports: transfer ?? [] });
        }
      }
    };
    childWindow.parent = hostWindow;

    const config = {
      id: "yomitan-id",
      base: "gsm-yomitan://localhost",
      hostOrigin: "gsm://localhost",
      hostOrigins: ["gsm://localhost", "http://localhost:7275"],
      platform: "darwin",
      manifest: { name: "Yomitan" },
      extensions: [
        {
          id: "yomitan-id",
          base: "gsm-yomitan://localhost",
          manifest: { name: "Yomitan" },
        },
      ],
    };

    // Load parent host on http://localhost:7275
    loadPreload(config, {
      window: hostWindow,
      __GSM_INVOKE__: hostWindow.__GSM_INVOKE__,
      location: {
        href: "http://localhost:7275/textfeed",
        origin: "http://localhost:7275",
      },
      document: { readyState: "complete", referrer: "" },
      navigator: { language: "en-US" },
    });

    // Load popup iframe without ancestorOrigins or referrer
    loadPreload(config, {
      window: childWindow,
      location: {
        href: "gsm-yomitan://localhost/popup.html",
        origin: "gsm-yomitan://localhost",
      },
      document: { readyState: "complete", referrer: "" },
      navigator: { language: "en-US" },
    });

    const channelHandshake = postedToHost.find(
      (call) => (call.data as { channel?: string })?.channel === "gsm.dictionary.popup",
    );
    expect(channelHandshake).toBeDefined();
    expect(channelHandshake?.origin).toBe("http://localhost:7275");
    expect(channelHandshake?.ports).toHaveLength(1);
  });
});
