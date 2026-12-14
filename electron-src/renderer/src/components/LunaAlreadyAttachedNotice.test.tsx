// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n";
import { LunaAlreadyAttachedNotice } from "./LunaAlreadyAttachedNotice";

describe("LunaAlreadyAttachedNotice", () => {
  let container: HTMLDivElement;
  let root: Root;
  let invoke: ReturnType<typeof vi.fn>;
  const listeners = new Map<string, (...args: unknown[]) => void>();

  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((el) => el.textContent === label);
  const emitStatus = async (value: unknown) =>
    act(async () => {
      listeners.get("texthook.status")?.({}, value);
    });

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    listeners.clear();
    invoke = vi.fn(async () => ({ running: false }));
    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke,
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          listeners.set(channel, listener);
          return () => listeners.delete(channel);
        },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("shows a warning banner when LunaHook reports it was already injected and supports navigation", async () => {
    const onOpenTextHook = vi.fn();
    invoke.mockResolvedValueOnce({
      running: true,
      engine: "luna",
      pid: 4242,
      exeName: "EVE_R.exe",
      sessionId: "1",
      lunaAlreadyInjected: true,
    });

    await act(async () => {
      root.render(
        <I18nProvider>
          <LunaAlreadyAttachedNotice showOpenTextHook onOpenTextHook={onOpenTextHook} />
        </I18nProvider>,
      );
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("LunaHook is already attached to EVE_R.exe");
    expect(alert?.textContent).toContain("close any other Luna session");

    await act(async () => {
      button("Open Text Hook")?.click();
    });
    expect(onOpenTextHook).toHaveBeenCalledTimes(1);
  });

  it("warns on preloaded hook modules for Luna, ignores non-Luna engines, and resets dismissal on a new session", async () => {
    await act(async () => {
      root.render(
        <I18nProvider>
          <LunaAlreadyAttachedNotice />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await emitStatus({
      running: true,
      engine: "luna",
      pid: 100,
      exeName: "Game.exe",
      sessionId: "1",
      preloadedHookModules: ["LunaHook32.dll"],
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "LunaHook is already attached to Game.exe",
    );
    expect(container.textContent).toContain("LunaHook32.dll");

    await act(async () => {
      button("Dismiss")?.click();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Upgrading the same session to lunaAlreadyInjected stays dismissed.
    await emitStatus({
      running: true,
      engine: "luna",
      pid: 100,
      exeName: "Game.exe",
      sessionId: "1",
      lunaAlreadyInjected: true,
      preloadedHookModules: ["LunaHook32.dll"],
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Stopping and starting a new session brings the banner back.
    await emitStatus({ running: false });
    await emitStatus({
      running: true,
      engine: "luna",
      pid: 100,
      exeName: "Game.exe",
      sessionId: "2",
      lunaAlreadyInjected: true,
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Game.exe");

    // Non-Luna engine hides the banner.
    await emitStatus({
      running: true,
      engine: "textractor",
      pid: 100,
      exeName: "Game.exe",
      sessionId: "3",
      lunaAlreadyInjected: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("ignores stale startup responses after a live texthook.status event arrives", async () => {
    let resolveInitial!: (value: unknown) => void;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitial = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <I18nProvider>
          <LunaAlreadyAttachedNotice />
        </I18nProvider>,
      );
    });

    await emitStatus({
      running: true,
      engine: "luna",
      pid: 77,
      exeName: "VN.exe",
      sessionId: "9",
      lunaAlreadyInjected: true,
    });
    await act(async () => resolveInitial({ running: false }));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("VN.exe");
  });

  it.each(["ja", "ukr", "zh", "ko", "es"])(
    "localizes the warning banner and actions in %s",
    async (locale) => {
      invoke.mockResolvedValueOnce({
        running: true,
        engine: "luna",
        pid: 12,
        exeName: "VN.exe",
        sessionId: "4",
        lunaAlreadyInjected: true,
      });

      await act(async () => {
        root.render(
          <I18nProvider initialLocale={locale}>
            <LunaAlreadyAttachedNotice showOpenTextHook onOpenTextHook={() => {}} />
          </I18nProvider>,
        );
      });

      expect(container.textContent).toContain("VN.exe");
      expect(container.textContent).not.toContain("lunaAlreadyAttached.");
      expect(container.textContent).not.toContain("LunaHook is already attached to");
      expect(container.querySelectorAll("button")).toHaveLength(2);
    },
  );
});
