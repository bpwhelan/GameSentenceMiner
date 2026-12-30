import fs from "node:fs";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

const area = { coordinates: [0.1, 0.2, 0.3, 0.4], priority: 3 };
let close: () => void;
afterEach(() => close?.());

async function openSelector(overrides = {}, language = "en-US") {
  const labels = Object.fromEntries(["en", "ukr"].map(locale => {
    const { area } = JSON.parse(fs.readFileSync(`electron-src/renderer/src/i18n/locales/${locale}/nativeDialogs.json`, "utf8"));
    return [locale, {...area, normal: area.modes.normal}];
  }));
  const html = fs.readFileSync("resources/web/templates/select_areas.html", "utf8")
    .replace('{% include "ocr_priority_labels.json" %}', JSON.stringify(labels));
  const { window } = new JSDOM(html, {
    url: "http://localhost/select_areas", runScripts: "outside-only"
  });
  close = () => window.close();
  Object.defineProperty(window.navigator, "language", { value: language });
  const { document } = window;
  const config = { name: "Game.json", scene: "Game", rectangles: [area], ...overrides };
  const writes: unknown[] = [];
  window.ResizeObserver = class { observe() {} };
  // jsdom has no canvas layout. The list and controls still render normally.
  document.getElementById("areaCanvas").getContext = () => ({ setTransform() {} });
  window.fetch = vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith("/config") && options.method === "POST") {
      const saved = JSON.parse(String(options.body));
      writes.push(saved);
      return Response.json({ config: {...config, ...saved}, message: "Saved" });
    }
    if (url.endsWith("/current-config")) return Response.json(config);
    if (url.endsWith("/configs")) return Response.json({ configs: [config] });
    return Response.json({}, { status: 404 });
  });
  window.eval(fs.readFileSync("resources/web/static/js/ocr-area-selector.js", "utf8"));
  await vi.waitFor(() => expect(document.querySelector(".area-description strong")).toBeTruthy());
  const save = async () => {
    const index = writes.length;
    document.getElementById("saveButton").click();
    await vi.waitFor(() => expect(document.getElementById("dirtyIndicator").hidden).toBe(true));
    return writes[index];
  };
  return { document, save, toggle: document.getElementById("priorityEnabled") };
}

it("shows four drawing tools and preserves enabled priorities when adding web areas", async () => {
  const { document, save, toggle } = await openSelector({priority_enabled: true});
  expect(toggle.checked).toBe(true);
  expect(document.querySelector(".area-description strong").textContent).toBe("1. Normal · ↑3");
  const tools = Array.from(document.querySelectorAll(".mode-button") as NodeListOf<HTMLButtonElement>);
  expect(tools.map(button => button.dataset.mode)).toEqual(["normal", "exclusion", "secondary", "black_hole"]);
  document.getElementById("selectAllButton").click();
  const saved = await save();
  expect(saved).toMatchObject({priority_enabled: true, rectangles: [area, {coordinates: [0, 0, 1, 1]}]});
  expect(saved).not.toHaveProperty("rectangles.1.is_exclusive");
  expect(saved).not.toHaveProperty("rectangles.1.priority");
});

it("keeps priority inactive until checked, with reversible edits for green areas only", async () => {
  const special = [{is_excluded:true}, {is_secondary:true}, {is_black_hole:true}].map(flags => ({
    coordinates: [0,0,0.1,0.1], ...flags
  }));
  const { document, save, toggle } = await openSelector({rectangles:[area, ...special]});
  const level = () => document.querySelector(".area-priority output")?.textContent;
  expect(toggle.checked).toBe(false);
  expect(document.querySelector(".area-description strong").textContent).toBe("1. Normal");
  expect(document.getElementById("priorityHelp").hidden).toBe(true);
  expect(level()).toBeUndefined();
  toggle.click();
  expect(document.querySelectorAll(".area-priority")).toHaveLength(1);
  expect(level()).toBe("Priority 3");
  document.querySelector('[aria-label="Raise priority for area 1"]').click();
  expect(level()).toBe("Priority 4");
  expect(document.activeElement.getAttribute("aria-label")).toBe("Raise priority for area 1");
  document.getElementById("undoButton").click();
  expect(level()).toBe("Priority 3");
  document.getElementById("undoButton").click();
  expect(toggle.checked).toBe(false);
  document.getElementById("redoButton").click();
  document.getElementById("redoButton").click();
  expect(level()).toBe("Priority 4");
  toggle.click();
  const saved = await save();
  expect(saved).toMatchObject({priority_enabled:false, rectangles:[{...area, priority:4}, ...special]});
  expect(level()).toBeUndefined();
  toggle.click();
  expect(level()).toBe("Priority 4");
});

it("uses the translated controls and can reset a box to normal", async () => {
  const box = {coordinates: area.coordinates};
  const { document, toggle, save } = await openSelector({rectangles:[box]}, "uk-UA");
  expect(document.getElementById("priorityLabel").textContent).toBe("Використовувати пріоритети областей");
  toggle.click();
  const step = (n: number) => document.querySelector(`[data-step="${n}"]`);
  expect(step(-1).disabled).toBe(true);
  step(1).click();
  expect(document.querySelector("output").textContent).toBe("Пріоритет 1");
  step(-1).click();
  expect(document.querySelector("output").textContent).toBe("Звичайна");
  const saved = await save();
  expect(saved).toMatchObject({priority_enabled:true, rectangles:[box]});
  expect(saved).not.toHaveProperty("rectangles.0.priority");
});

it("blocks priority controls for overlay configs even if the file contains a flag", async () => {
  const { document, toggle } = await openSelector({is_overlay:true, priority_enabled:true});
  expect(document.getElementById("prioritySettings").hidden).toBe(true);
  expect(toggle.disabled).toBe(true);
  expect(toggle.checked).toBe(false);
  expect(document.querySelector(".area-priority")).toBeNull();
});
