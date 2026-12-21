// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipLayer } from "./Tooltip";

describe("shared tooltips", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<>
        <TooltipLayer />
        <div data-tip="Outer help">
          <button data-tip="Button help"><span>Action</span></button>
          <button data-tip="Full game name" data-tip-if-truncated="span"><span>Game name</span></button>
          <input id="disabled" type="checkbox" disabled data-tip="Why this is disabled" />
        </div>
        <label htmlFor="field" data-tip="Field help">Field</label>
        <input id="field" aria-describedby="existing-description" />
        <div data-tip="Dropdown group help">
          <label htmlFor="dropdown" data-tip="Dropdown label help"><span>Engine</span></label>
          <select id="dropdown" data-tip="Dropdown help"><option data-tip="Option help">ScreenAI</option></select>
        </div>
        <label data-tip="Wrapped dropdown help">Language<select><option>Japanese</option></select></label>
        <button aria-haspopup="listbox" data-tip="Custom dropdown help"><span>Preset</span></button>
        <p id="existing-description">Existing description</p>
        <iframe title="Document" />
      </>);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  });

  async function hover(element: Element) {
    await act(async () => element.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
  }

  it("shows one custom tooltip for the closest target outside scrolling containers", async () => {
    await hover(container.querySelector("button span")!);
    const tips = document.querySelectorAll('[role="tooltip"]');
    expect(tips).toHaveLength(1);
    expect(tips[0].textContent).toBe("Button help");
    expect(tips[0].parentElement).toBe(document.body);
  });

  it("shows explanations when hovering disabled controls", async () => {
    await hover(container.querySelector("#disabled")!);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Why this is disabled");
  });

  it("ignores tooltip text on dropdowns, options, and associated labels", async () => {
    for (const selector of ["#dropdown", "#dropdown option", 'label[for="dropdown"] span', "label:has(select)", '[aria-haspopup="listbox"] span']) {
      await hover(container.querySelector(selector)!);
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    }
    await act(async () => container.querySelector<HTMLSelectElement>("#dropdown")!.focus());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("only shows game-name tooltips when the label overflows, including multiline clipping and keyboard focus", async () => {
    const button = container.querySelector<HTMLButtonElement>("[data-tip-if-truncated]")!;
    const label = button.querySelector("span")!;
    const dimensions = { clientWidth: 120, scrollWidth: 120, clientHeight: 36, scrollHeight: 36 };
    for (const key of Object.keys(dimensions) as (keyof typeof dimensions)[]) {
      Object.defineProperty(label, key, { configurable: true, get: () => dimensions[key] });
    }

    await hover(label);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await act(async () => button.focus());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    dimensions.scrollHeight = 54;
    await hover(label);
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Full game name");

    await act(async () => button.blur());
    await act(async () => label.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
    dimensions.scrollHeight = 36;
    dimensions.scrollWidth = 150;
    await act(async () => button.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Full game name");

    await act(async () => button.blur());
    dimensions.scrollWidth = 120;
    await hover(label);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("supports keyboard focus through associated labels and restores existing descriptions on Escape", async () => {
    const field = container.querySelector<HTMLInputElement>("#field")!;
    await act(async () => field.focus());
    const tooltip = document.querySelector('[role="tooltip"]')!;
    expect(tooltip.textContent).toBe("Field help");
    expect(field.getAttribute("aria-describedby")?.split(" ")).toEqual(["existing-description", tooltip.id]);

    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(field.getAttribute("aria-describedby")).toBe("existing-description");
  });

  it("updates translated or changing tooltip text and closes when the target is removed", async () => {
    const button = container.querySelector("button")!;
    await hover(button);
    await act(async () => button.setAttribute("data-tip", "Updated help"));
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Updated help");
    await act(async () => button.remove());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("dismisses tooltips on pointer exit and scrolling without changing semantic iframe titles", async () => {
    const button = container.querySelector("button")!;
    await hover(button);
    await act(async () => button.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    await hover(button);
    await act(async () => container.dispatchEvent(new Event("scroll")));
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(container.querySelector("iframe")?.title).toBe("Document");
  });

  it("keeps the tooltip inside the viewport near the bottom-right edge", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.getAttribute("role") === "tooltip"
        ? { width: 300, height: 120, left: 0, top: 0, right: 300, bottom: 120 } as DOMRect
        : { width: 40, height: 30, left: window.innerWidth - 40, top: window.innerHeight - 30,
            right: window.innerWidth, bottom: window.innerHeight } as DOMRect;
    });
    await hover(container.querySelector("button")!);
    const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(parseFloat(tooltip.style.left) + 300).toBeLessThanOrEqual(window.innerWidth - 8);
    expect(parseFloat(tooltip.style.top) + 120).toBeLessThanOrEqual(window.innerHeight - 8);
  });

  it("never observes document.body with subtree:true and disconnects when idle", async () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnectSpy = vi.spyOn(MutationObserver.prototype, "disconnect");
    const wrapper = document.createElement("div");
    const inner = document.createElement("button");
    inner.dataset.tip = "Transient help";
    wrapper.appendChild(inner);
    container.appendChild(wrapper);

    expect(observeSpy).not.toHaveBeenCalled();

    await hover(inner);
    expect(observeSpy).toHaveBeenCalled();
    for (const [, options] of observeSpy.mock.calls) {
      expect(options?.subtree).not.toBe(true);
    }
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("Transient help");

    // Removing an ancestor still dismisses the active tooltip and disconnects.
    disconnectSpy.mockClear();
    await act(async () => wrapper.remove());
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(disconnectSpy).toHaveBeenCalled();
  });
});
