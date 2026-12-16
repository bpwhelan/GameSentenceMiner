// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SeasonalDecorations,
  SeasonalTabBarDecorations,
  SeasonalTitlebarDecorations,
} from "./SeasonalDecorations";

describe("SeasonalDecorations", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("keeps Christmas artwork out of the workspace overlay while preserving Halloween cobwebs", async () => {
    await act(async () => {
      root.render(<SeasonalDecorations />);
    });

    const cobwebs = container.querySelector(".seasonal-cobwebs");
    expect(cobwebs).not.toBeNull();
    expect(cobwebs?.getAttribute("aria-hidden")).toBe("true");
    expect(cobwebs?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector(".seasonal-christmas")).toBeNull();
    expect(container.querySelector(".seasonal-christmas-bough")).toBeNull();
    expect(container.querySelector(".seasonal-christmas-snow-corner")).toBeNull();
  });

  it("renders full-span inert Christmas string lights for the titlebar drag spacer", async () => {
    await act(async () => {
      root.render(<SeasonalTitlebarDecorations />);
    });

    const garland = container.querySelector(".seasonal-titlebar-garland");
    expect(garland).not.toBeNull();
    expect(garland?.getAttribute("aria-hidden")).toBe("true");
    expect(garland?.hasAttribute("inert")).toBe(true);
    expect(container.querySelectorAll(".seasonal-fairy-bulb").length).toBeGreaterThanOrEqual(40);
  });

  it("renders tiered inert Christmas winter scene for open tab-bar chrome", async () => {
    await act(async () => {
      root.render(<SeasonalTabBarDecorations />);
    });

    const decor = container.querySelector(".seasonal-tabbar-decor");
    expect(decor).not.toBeNull();
    expect(decor?.getAttribute("aria-hidden")).toBe("true");
    expect(decor?.hasAttribute("inert")).toBe(true);
    expect(container.querySelector(".seasonal-tabbar-scene__far")).not.toBeNull();
    expect(container.querySelector(".seasonal-tabbar-scene__mid")).not.toBeNull();
    expect(container.querySelector(".seasonal-tabbar-scene__core")).not.toBeNull();
    expect(container.querySelector(".seasonal-tree-star")).not.toBeNull();
  });
});
