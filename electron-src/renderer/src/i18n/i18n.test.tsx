// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  I18nProvider,
  LOCALE_CODES,
  SUPPORTED_LOCALES,
  ensureLocaleLoaded,
  getLocaleCatalog,
  hasTranslation,
  intlLocale,
  normalizeLocale,
  t,
  useLocale,
  useNamespace,
  useTranslation,
} from "./index";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

function flatten(obj: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out[key] = v;
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flatten(v, key));
    }
  }
  return out;
}

function placeholders(str: string): string[] {
  return [...new Set([...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

function assertLocaleParity(
  suite: string,
  enMap: Record<string, string>,
  mapsByLocale: Record<string, Record<string, string>>,
) {
  const enKeys = Object.keys(enMap).sort();
  expect(enKeys.length, `${suite}: en has keys`).toBeGreaterThan(0);

  for (const [code, map] of Object.entries(mapsByLocale)) {
    const keys = Object.keys(map).sort();
    const missing = enKeys.filter((k) => !(k in map));
    const extra = keys.filter((k) => !(k in enMap));
    expect(missing, `${suite} (${code}) missing keys`).toEqual([]);
    expect(extra, `${suite} (${code}) extra keys`).toEqual([]);

    for (const key of enKeys) {
      expect(map[key]?.trim().length, `${suite} (${code}) empty value for ${key}`).toBeGreaterThan(0);
      expect(
        placeholders(map[key]),
        `${suite} (${code}) placeholder mismatch on ${key}`,
      ).toEqual(placeholders(enMap[key]));
    }
  }
}

describe("localization parity across all 6 supported locales", () => {
  beforeAll(async () => {
    await Promise.all(LOCALE_CODES.map((code) => ensureLocaleLoaded(code)));
  });

  it("keeps all 6 renderer locales aligned across every namespace", () => {
    const enCatalog = getLocaleCatalog("en");
    const enNamespaces = Object.keys(enCatalog).sort();
    const enFlat = flatten(enCatalog);
    const allMaps: Record<string, Record<string, string>> = {};

    for (const code of LOCALE_CODES) {
      const cat = getLocaleCatalog(code);
      expect(Object.keys(cat).sort(), `renderer namespaces for ${code}`).toEqual(enNamespaces);
      allMaps[code] = flatten(cat);
    }

    assertLocaleParity("renderer", enFlat, allMaps);
  });

  it("keeps all 6 resources/locales mining files aligned", () => {
    const files: Record<string, string> = {
      en: "en_us.json",
      ja: "ja_jp.json",
      ukr: "ukr_ua.json",
      zh: "zh_cn.json",
      ko: "ko_kr.json",
      es: "es_es.json",
    };
    const maps: Record<string, Record<string, string>> = {};
    for (const [code, file] of Object.entries(files)) {
      const fullPath = path.join(REPO_ROOT, "resources/locales", file);
      maps[code] = flatten(JSON.parse(fs.readFileSync(fullPath, "utf8")));
    }
    assertLocaleParity("resources/locales", maps.en, maps);
  });

  it("keeps all 6 src-tauri desktop tray/menu locale files aligned", () => {
    const maps: Record<string, Record<string, string>> = {};
    for (const code of LOCALE_CODES) {
      const fullPath = path.join(REPO_ROOT, "src-tauri/locales", `${code}.json`);
      maps[code] = flatten(JSON.parse(fs.readFileSync(fullPath, "utf8")));
    }
    assertLocaleParity("src-tauri/locales", maps.en, maps);
  });

  it("keeps all 6 GSM_Overlay locale files aligned and bundle.js in sync", () => {
    const overlayDir = path.join(REPO_ROOT, "GSM_Overlay/locales");
    const maps: Record<string, Record<string, string>> = {};
    const raw: Record<string, unknown> = {};
    for (const code of LOCALE_CODES) {
      const fullPath = path.join(overlayDir, `${code}.json`);
      const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
      raw[code] = parsed;
      maps[code] = flatten(parsed);
    }
    assertLocaleParity("GSM_Overlay/locales", maps.en, maps);

    const bundle = fs.readFileSync(path.join(overlayDir, "bundle.js"), "utf8");
    expect(bundle).toContain(`globalThis.__GSM_OVERLAY_LOCALES__ = ${JSON.stringify(raw)};`);
  });
});

describe("i18n runtime API", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("normalizes locale aliases and maps ukr to BCP-47 uk", () => {
    expect(SUPPORTED_LOCALES.map((l) => l.code)).toEqual(["en", "ja", "ukr", "zh", "ko", "es"]);
    expect(normalizeLocale("ja-JP")).toBe("ja");
    expect(normalizeLocale("uk")).toBe("ukr");
    expect(normalizeLocale("ukr_ua")).toBe("ukr");
    expect(normalizeLocale("zh_CN")).toBe("zh");
    expect(normalizeLocale("ko-KR")).toBe("ko");
    expect(normalizeLocale("es-ES")).toBe("es");
    expect(normalizeLocale("unknown")).toBe("en");

    expect(intlLocale("en")).toBe("en");
    expect(intlLocale("ukr")).toBe("uk");
    expect(intlLocale("ja")).toBe("ja");
  });

  it("resolves keys, interpolates variables, and reports key presence", () => {
    expect(hasTranslation("app.tabs.home")).toBe(true);
    expect(hasTranslation("app.tabs.home", "zh")).toBe(true);
    expect(hasTranslation("nonexistent.key")).toBe(false);
    expect(t("launcher.status.downloadCanceled", { tool: "Agent" })).toBe(
      "Download canceled for Agent.",
    );
  });

  it("updates <html lang>, useNamespace(), and responds to live settings.localeChanged IPC", async () => {
    let listener: ((event: unknown, locale: unknown) => void) | null = null;
    const previousIpc = window.ipcRenderer;
    (window as unknown as { ipcRenderer?: unknown }).ipcRenderer = {
      on(channel: string, cb: (event: unknown, locale: unknown) => void) {
        if (channel === "settings.localeChanged") listener = cb;
        return () => {
          if (listener === cb) listener = null;
        };
      },
    };

    function Probe() {
      const translate = useTranslation();
      const tCard = useNamespace("cardReview");
      const [locale] = useLocale();
      return (
        <div>
          <span data-testid="locale">{locale}</span>
          <span data-testid="home">{translate("app.tabs.home")}</span>
          <span data-testid="card">{tCard("confirmTitle")}</span>
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="en">
            <Probe />
          </I18nProvider>,
        );
      });

      expect(document.documentElement.lang).toBe("en");
      expect(container.querySelector('[data-testid="locale"]')?.textContent).toBe("en");
      const enHome = container.querySelector('[data-testid="home"]')?.textContent;
      const enCard = container.querySelector('[data-testid="card"]')?.textContent;
      expect(enHome).toBeTruthy();
      expect(enCard).toBeTruthy();

      await act(async () => {
        listener?.({}, "ukr");
      });
      expect(document.documentElement.lang).toBe("uk");
      expect(container.querySelector('[data-testid="locale"]')?.textContent).toBe("ukr");
      expect(container.querySelector('[data-testid="card"]')?.textContent).not.toBe(enCard);

      await act(async () => {
        listener?.({}, "zh");
      });
      expect(document.documentElement.lang).toBe("zh");
      expect(container.querySelector('[data-testid="card"]')?.textContent).not.toBe(enCard);
    } finally {
      (window as unknown as { ipcRenderer?: unknown }).ipcRenderer = previousIpc;
    }
  });
});
