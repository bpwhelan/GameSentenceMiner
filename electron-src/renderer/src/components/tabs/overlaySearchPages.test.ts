import { describe, expect, it } from "vitest";
import markup from "../../../../../GSM_Overlay/settings.html?raw";
import { nav as japanese } from "../../../../../GSM_Overlay/locales/ja.json";
import { overlayDestination, overlayPages } from "./overlaySearchPages";
import { SETTINGS_CATALOG } from "./settingsCatalog";

describe("overlay search destinations", () => {
  it("links to each available settings page exactly once", () => {
    const expected = Array.from(markup.matchAll(/data-page="([^"]+)"/g), match => match[1])
      .filter(page => page !== "overview-start" && page !== "system-dictionary");
    const targets = SETTINGS_CATALOG.filter(entry => entry.owner === "overlay")
      .flatMap(entry => overlayPages(entry.id, japanese.pages, "linux"));
    expect(targets.map(target => target.page).sort()).toEqual([...new Set(expected)].sort());
    for (const target of targets) expect(target.name).toBeTruthy();
  });

  it("matches translated labels and respects the platform-specific page list", () => {
    const stats = overlayPages("overlay-reading-stats", japanese.pages, "darwin");
    expect(overlayDestination(stats, "ポモドーロ")?.page).toBe("tools-pomodoro");
    const capture = overlayPages("overlay-ocr", japanese.pages, "win32");
    expect(capture.some(({ page }) => page === "capture-alignment")).toBe(false);
    expect(overlayDestination(capture, "ocr")?.page).toBe("capture-source");
  });
});
