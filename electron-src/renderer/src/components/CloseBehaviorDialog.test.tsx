// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { CloseBehaviorDialog } from "./CloseBehaviorDialog";

describe("CloseBehaviorDialog", () => {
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

  it("defaults Remember my choice to checked, focuses Minimize to Tray, and submits tray choice", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <CloseBehaviorDialog onSelect={onSelect} onCancel={onCancel} />
        </I18nProvider>
      );
    });

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(true);

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    const trayButton = buttons.find((button) => button.textContent === "Minimize to Tray")!;
    expect(document.activeElement).toBe(trayButton);

    await act(async () => {
      trayButton.click();
    });

    expect(onSelect).toHaveBeenCalledWith("tray", true);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("passes remember=false when unchecked and submits Exit GSM", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <CloseBehaviorDialog onSelect={onSelect} onCancel={onCancel} />
        </I18nProvider>
      );
    });

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(false);

    const exitButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Exit GSM"
    )!;
    await act(async () => {
      exitButton.click();
    });

    expect(onSelect).toHaveBeenCalledWith("quit", false);
  });

  it("cancels on Escape, Cancel button, and backdrop click", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider>
          <CloseBehaviorDialog onSelect={onSelect} onCancel={onCancel} />
        </I18nProvider>
      );
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    const cancelButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Cancel"
    )!;
    await act(async () => {
      cancelButton.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(2);

    const overlay = container.querySelector<HTMLElement>(".close-behavior-overlay")!;
    await act(async () => {
      overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
