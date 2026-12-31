import { act } from "react";
import { expect } from "vitest";

export async function openMenu(element: Element) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 45, clientY: 50 });
  await act(async () => { element.dispatchEvent(event); });
  expect(event.defaultPrevented).toBe(true);
  const menus = document.querySelectorAll<HTMLElement>(".gsm-context-menu");
  expect(menus).toHaveLength(1);
  return menus[0];
}

export async function choose(label: string) {
  const items = document.querySelectorAll<HTMLButtonElement>('.gsm-context-menu [role="menuitem"]');
  const button = Array.from(items).find(el => el.querySelector("span")?.textContent === label);
  expect(button, label).toBeDefined();
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
  expect(document.querySelector(".gsm-context-menu")).toBeNull();
}
