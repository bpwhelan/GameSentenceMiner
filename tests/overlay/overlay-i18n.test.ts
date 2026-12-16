import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const requireModule = createRequire(import.meta.url);
const { JSDOM } = requireModule("jsdom") as {
  JSDOM: new (html: string, options: Record<string, unknown>) => any;
};

function nextTick(delay = 0) {
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function loadOverlaySettingsWithLocale(initialLocale = "en") {
  const settingsPath = path.resolve(process.cwd(), "GSM_Overlay/settings.html");
  const html = fs
    .readFileSync(settingsPath, "utf8")
    .replace(/<link\b[^>]*rel="stylesheet"[^>]*>/g, "");
  const listeners = new Map<string, (event: unknown, payload: unknown) => void>();

  const ipcRenderer = {
    send: () => {},
    invoke: async (channel: string) => {
      if (channel === "get-effective-platform") return "win32";
      if (channel === "settings.getTheme") return "gsm-dark";
      if (channel === "settings.getLocale") return initialLocale;
      return null;
    },
    on: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
      const existing = listeners.get(channel);
      listeners.set(
        channel,
        existing
          ? (event, payload) => {
              existing(event, payload);
              handler(event, payload);
            }
          : handler,
      );
    },
  };

  class FakeWebSocket {
    readyState = 1;
    send() {}
    close() {}
  }

  const dom = new JSDOM(html, {
    url: pathToFileURL(settingsPath).href,
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    beforeParse(window: any) {
      window.require = (moduleName: string) => {
        if (moduleName === "electron") return { ipcRenderer };
        if (moduleName === "node:fs")
          return {
            readFileSync: () =>
              JSON.stringify({ theme: "gsm-dark", locale: initialLocale }),
          };
        if (moduleName === "node:path") return path;
        if (moduleName === "node:os") return { homedir: () => "C:/test-home" };
        throw new Error(`Unexpected require: ${moduleName}`);
      };
      window.gsmEnv = { platform: "win32", shell: "tauri", locale: initialLocale };
      window.process = {
        platform: "win32",
        env: { GSM_DATA_DIR: "C:/test-gsm", GSM_OVERLAY_IN_PROCESS: "1" },
      };
      window.WebSocket = FakeWebSocket;
      window.setInterval = () => 0;
      window.clearInterval = () => {};
      window.console = { ...window.console, log: () => {} };
    },
  });

  return { dom, listeners };
}

describe("GSM Overlay localization", () => {
  it("loads in a non-English locale and switches live across all 6 locales", async () => {
    const { dom, listeners } = loadOverlaySettingsWithLocale("ja");
    await new Promise<void>((resolve) => dom.window.addEventListener("load", () => resolve()));
    await nextTick(20);

    const doc = dom.window.document;
    expect(doc.documentElement.lang).toBe("ja");
    const jaTitle = doc.title;
    expect(jaTitle).not.toBe("Overlay Settings");

    const readingHeading = doc.querySelector('[data-page="reading-readings"] h4')?.textContent;
    expect(readingHeading).toBeTruthy();
    expect(readingHeading).not.toBe("Furigana & Pinyin Readings");

    // Live switch to Ukrainian via settings.localeChanged
    listeners.get("settings.localeChanged")?.({}, "ukr");
    await nextTick(10);
    expect(doc.documentElement.lang).toBe("uk");
    const ukrHeading = doc.querySelector('[data-page="reading-readings"] h4')?.textContent;
    expect(ukrHeading).not.toBe(readingHeading);
    expect(ukrHeading).not.toBe("Furigana & Pinyin Readings");

    // Live switch to Chinese, Korean, Spanish, and back to English
    for (const [code, expectedLang] of [
      ["zh", "zh"],
      ["ko", "ko"],
      ["es", "es"],
    ] as const) {
      listeners.get("settings.localeChanged")?.({}, code);
      await nextTick(10);
      expect(doc.documentElement.lang).toBe(expectedLang);
      expect(doc.title).not.toBe("Overlay Settings");
    }

    // Search works for both English keywords ("controller") and localized text
    const searchInput = doc.getElementById("settingsSearchInput") as HTMLInputElement;
    searchInput.value = "controller";
    searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    expect(doc.body.classList.contains("search-active")).toBe(true);
    expect(doc.getElementById("settingsSearchNoResults")?.hidden).toBe(true);

    // Switching back to English restores original English labels
    listeners.get("settings.localeChanged")?.({}, "en");
    await nextTick(10);
    expect(doc.documentElement.lang).toBe("en");
    expect(doc.title).toBe("Overlay Settings");
    expect(doc.querySelector('[data-page="reading-readings"] h4')?.textContent).toBe(
      "Furigana & Pinyin Readings",
    );

    dom.window.close();
  });
});
