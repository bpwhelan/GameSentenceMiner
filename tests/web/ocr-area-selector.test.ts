import fs from "node:fs";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";

const { JSDOM } = createRequire(import.meta.url)("jsdom");

it("shows four drawing tools and preserves configured priorities when adding web areas", async () => {
  const { window } = new JSDOM(fs.readFileSync("resources/web/templates/select_areas.html", "utf8"), {
    url: "http://localhost/select_areas", runScripts: "outside-only"
  });
  try {
    const { document } = window;
    const area = { coordinates: [0.1, 0.2, 0.3, 0.4], priority: 3 };
    const config = { name: "Game.json", scene: "Game", rectangles: [area] };
    let saved: unknown;
    window.ResizeObserver = class { observe() {} };
    // jsdom has no canvas layout. The list and controls still render normally.
    document.getElementById("areaCanvas").getContext = () => ({ setTransform() {} });
    window.fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith("/config") && options.method === "POST") {
        saved = JSON.parse(String(options.body));
        return Response.json({ config: saved, message: "Saved" });
      }
      if (url.endsWith("/current-config")) return Response.json(config);
      if (url.endsWith("/configs")) return Response.json({ configs: [config] });
      return Response.json({}, { status: 404 });
    });
    window.eval(fs.readFileSync("resources/web/static/js/ocr-area-selector.js", "utf8"));
    await vi.waitFor(() => expect(document.querySelector(".area-description strong")?.textContent)
      .toBe("1. Normal · ↑3"));
    const tools = Array.from(document.querySelectorAll(".mode-button") as NodeListOf<HTMLButtonElement>);
    expect(tools.map(button => button.dataset.mode)).toEqual(["normal", "exclusion", "secondary", "black_hole"]);
    document.getElementById("selectAllButton").click();
    document.getElementById("saveButton").click();
    await vi.waitFor(() => expect(saved).toMatchObject({
      rectangles: [area, {coordinates: [0, 0, 1, 1]}]
    }));
    expect(saved).not.toHaveProperty("rectangles.1.is_exclusive");
    expect(saved).not.toHaveProperty("rectangles.1.priority");
  } finally {
    window.close();
  }
});
