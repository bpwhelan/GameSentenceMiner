// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu } from "./ContextMenu";
import { DesktopContextMenu } from "./DesktopContextMenu";

const actions = { find: vi.fn(), chooseGame: vi.fn(), addGame: vi.fn(), settings: vi.fn(), logs: vi.fn() };
const writeText = vi.fn();
const invoke = vi.fn();
const menu = () => document.querySelector<HTMLElement>(".gsm-context-menu");
const items = () => Array.from(menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));

async function rightClick(element: Element, x = 32, y = 24) {
  const event = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true, clientX: x, clientY: y });
  await act(async () => { element.dispatchEvent(event); });
  return event.defaultPrevented;
}

async function key(key: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

describe("desktop context menu", () => {
  let container: HTMLDivElement;
  let root: Root;
  let trigger: HTMLButtonElement;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("clipboard", { writeText, readText: vi.fn() });
    vi.stubGlobal("ipcRenderer", { invoke });
    container = document.body.appendChild(document.createElement("div"));
    trigger = document.body.appendChild(document.createElement("button"));
    root = createRoot(container);
    await act(async () => root.render(<DesktopContextMenu actions={actions} />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    trigger.remove();
    container.remove();
    window.getSelection()?.removeAllRanges();
    vi.unstubAllGlobals();
  });

  it("anchors near the pointer, fits the viewport, and restores focus on Escape", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this === trigger ? new DOMRect(50, 70, 50, 20) : new DOMRect(0, 0, 240, 200);
    });
    expect(await rightClick(trigger, window.innerWidth - 2, window.innerHeight - 2)).toBe(true);
    expect(parseInt(menu()!.style.left) + 240).toBeLessThan(window.innerWidth);
    expect(parseInt(menu()!.style.top) + 200).toBeLessThan(window.innerHeight);
    expect(document.activeElement).toBe(items()[0]);
    expect(actions.find).not.toHaveBeenCalled();
    await key("ArrowUp");
    expect(document.activeElement).toBe(items().at(-1));
    await key("Home");
    expect(document.activeElement).toBe(items()[0]);
    await key("Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await rightClick(trigger, 0, 0);
    expect(menu()!.style.left).toBe("50px");
    expect(menu()!.style.top).toBe("94px");
    await act(async () => items()[0].click());
    expect(actions.find).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });

  it("keeps editing, media, and existing right-click handlers intact", async () => {
    trigger.innerHTML = '<textarea></textarea><input type="search"><input type="password"><select></select>' +
      '<div contenteditable="true"><span></span></div><video></video><audio></audio>';
    for (const element of trigger.querySelectorAll("*")) expect(await rightClick(element)).toBe(false);
    trigger.addEventListener("contextmenu", event => event.preventDefault());
    expect(await rightClick(trigger)).toBe(true);
    expect(menu()).toBeNull();
    expect(window.clipboard.readText).not.toHaveBeenCalled();
  });

  it("uses only the selection at the click and captures it before moving focus", async () => {
    trigger.textContent = "日本語のゲーム";
    const range = document.createRange();
    range.setStart(trigger.firstChild!, 0);
    range.setEnd(trigger.firstChild!, 3);
    const select = () => {
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range.cloneRange());
    };
    select();
    await rightClick(container);
    expect(menu()!.textContent).not.toContain("Copy selection");
    await key("Escape");
    select();
    await rightClick(trigger);
    expect(items().map(item => item.textContent)).toEqual(["Copy selection", "Open dictionary and mine", "Find in GSM"]);
    window.getSelection()!.removeAllRanges();
    await act(async () => items()[0].click());
    expect(writeText).toHaveBeenCalledWith("日本語");
    select();
    await rightClick(trigger);
    await act(async () => items()[2].click());
    expect(actions.find).toHaveBeenCalledWith("日本語");
  });

  it("keeps link actions scoped to web URLs and inside the topmost dialog", async () => {
    const dialog = trigger.parentElement!.appendChild(document.createElement("dialog"));
    try {
      dialog.innerHTML = '<a href="https://example.org/help"><span>Help</span></a><a href="file:///private">Local</a>';
      dialog.showModal();
      await rightClick(dialog.querySelector("span")!);
      expect(dialog.contains(menu())).toBe(true);
      expect(items().map(item => item.textContent)).toEqual(["Copy link", "Open in browser"]);
      await act(async () => items()[0].click());
      expect(writeText).toHaveBeenCalledWith("https://example.org/help");
      await rightClick(dialog.querySelector("span")!);
      await act(async () => items()[1].click());
      expect(invoke).toHaveBeenCalledWith("open-external", "https://example.org/help");
      await rightClick(dialog.querySelectorAll("a")[1]);
      expect(menu()).toBeNull();
      await rightClick(dialog);
      expect(menu()).toBeNull();
    } finally { dialog.close(); dialog.remove(); }
  });

  it("does not expose desktop commands in auxiliary windows", async () => {
    await act(async () => root.render(<DesktopContextMenu />));
    trigger.textContent = "Details";
    await rightClick(trigger);
    expect(menu()).toBeNull();
    window.getSelection()!.selectAllChildren(trigger);
    await rightClick(trigger);
    expect(items().map(item => item.textContent)).toEqual(["Copy selection"]);
  });

  it("keeps a new menu usable if the previous command is still in flight", async () => {
    trigger.innerHTML = '<a href="https://example.org/">Link</a>';
    let finish!: () => void;
    invoke.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await rightClick(trigger.firstElementChild!);
    await act(async () => items()[1].click());
    expect(menu()?.getAttribute("aria-busy")).toBe("true");
    await act(async () => items()[1].click());
    expect(invoke).toHaveBeenCalledOnce();
    await rightClick(container);
    expect(menu()?.getAttribute("aria-busy")).toBe("false");
    await act(async () => finish());
    expect(items()[0].textContent).toContain("Find");
    await act(async () => items()[0].click());
    expect(actions.find).toHaveBeenCalledOnce();
  });

  it("reports failed actions in place and allows a retry", async () => {
    trigger.textContent = "A selection";
    window.getSelection()!.selectAllChildren(trigger);
    writeText.mockRejectedValueOnce(Error("Clipboard unavailable"));
    await rightClick(trigger);
    await act(async () => items()[0].click());
    expect(menu()!.querySelector('[role="alert"]')?.textContent).toContain("could not be completed");
    expect(document.activeElement).toBe(items()[0]);
    await act(async () => items()[0].click());
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(menu()).toBeNull();
  });

  it("skips disabled actions and contains keyboard and pointer events", async () => {
    const closed = vi.fn();
    const disabled = { label: "Unavailable", icon: "close", disabled: true, run: vi.fn() };
    await act(async () => root.render(<ContextMenu target={{ anchor: trigger }} onClose={closed}
      groups={[[false], [disabled, { label: "First", icon: "search", run: vi.fn() }],
        [], [null, { label: "Last", icon: "copy", run: vi.fn() }]]} />));
    expect(menu()!.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(document.activeElement).toBe(items()[1]);
    await key("ArrowUp");
    expect(document.activeElement).toBe(items()[2]);
    await key("ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    await act(async () => { menu()!.dispatchEvent(new Event("scroll")); });
    expect(await rightClick(items()[2])).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    await key("Tab");
    expect(closed).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(trigger);
  });

  it("ignores delayed or unrelated scrolling and dismisses when the trigger scrolls away", async () => {
    const bounds = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 40, 120, 32));
    await rightClick(trigger);
    await act(async () => { document.body.dispatchEvent(new Event("scroll")); });
    expect(menu()).not.toBeNull();
    bounds.mockReturnValue(new DOMRect(10, 20, 120, 32));
    await act(async () => { container.dispatchEvent(new Event("scroll")); });
    expect(menu()).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new Event("scroll")); });
    expect(menu()).toBeNull();
  });

  it.each(["pointerdown", "blur", "resize"])("dismisses on outside %s", async name => {
    await rightClick(trigger);
    const target = name === "pointerdown" ? container : window;
    await act(async () => { target.dispatchEvent(new Event(name, { bubbles: true })); });
    expect(menu()).toBeNull();
  });
});
