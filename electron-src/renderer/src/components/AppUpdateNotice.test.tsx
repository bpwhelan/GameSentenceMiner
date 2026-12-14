// @vitest-environment jsdom

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppUpdateNotice } from "./AppUpdateNotice";

const availableUpdate = {
  currentVersion: "2026.9.4",
  latestVersion: "2026.10.0",
  updateAvailable: true,
  checkedAt: "2026-09-30T12:00:00Z",
  error: null,
  checking: false,
  downloading: false,
  downloaded: false,
  downloadedVersion: null,
  downloadProgress: null,
  downloadedBytes: null,
  totalBytes: null,
  installing: false,
  channel: "latest" as const
};

const downloadingUpdate = {
  ...availableUpdate,
  downloading: true,
  downloadProgress: 42,
  downloadedBytes: 48 * 1024 * 1024,
  totalBytes: 114 * 1024 * 1024
};

const downloadedUpdate = {
  ...availableUpdate,
  downloading: false,
  downloaded: true,
  downloadedVersion: "2026.10.0",
  downloadProgress: 100,
  downloadedBytes: 114 * 1024 * 1024,
  totalBytes: 114 * 1024 * 1024
};

const releaseNotes = {
  fromVersion: availableUpdate.currentVersion,
  toVersion: availableUpdate.latestVersion,
  status: "ready",
  source: "remote",
  title: "What's Changed in 2026.10.0",
  markdown: "A **new feature**.\n\n[Enable feature](https://gsm-setting.invalid/example/enable)",
  assetBaseUrl: "https://example.com/",
  error: null
};

describe("AppUpdateNotice", () => {
  let container: HTMLDivElement;
  let root: Root;
  let invoke: ReturnType<typeof vi.fn>;
  const listeners = new Map<string, (...args: unknown[]) => void>();

  function button(label: string): HTMLButtonElement {
    const result = Array.from(document.body.querySelectorAll("button")).find(
      (element) => element.textContent === label || element.getAttribute("aria-label") === label
    );
    expect(result, label).toBeDefined();
    return result!;
  }

  async function click(label: string) {
    await act(async () => button(label).click());
  }

  async function render() {
    await act(async () => root.render(<AppUpdateNotice />));
  }

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    listeners.clear();
    invoke = vi.fn(async (channel: string) => {
      if (channel === "settings.getAppUpdateStatus") return availableUpdate;
      if (channel === "settings.getAppUpdateChangelog") return releaseNotes;
      if (channel === "settings.downloadAppUpdate") return { ...availableUpdate, downloading: true, downloadProgress: 0 };
      if (channel === "settings.installAppUpdate") return { ...downloadedUpdate, installing: true };
      return null;
    });
    Object.defineProperty(window, "ipcRenderer", {
      configurable: true,
      value: {
        invoke,
        on: (channel: string, listener: (...args: unknown[]) => void) => {
          listeners.set(channel, listener);
          return () => listeners.delete(channel);
        }
      }
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
  });

  it("stays hidden when no desktop update is available and reacts to new status", async () => {
    invoke.mockResolvedValueOnce({ ...availableUpdate, updateAvailable: false, latestVersion: null });
    await render();
    expect(document.body.querySelector("button")).toBeNull();
    await act(async () => listeners.get("settings-app-update-status")?.({}, availableUpdate));
    expect(button("Update Available")).toBeDefined();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("settings.getAppUpdateChangelog");
  });

  it("opens release notes, refuses without downloading, and can reopen later", async () => {
    await render();
    button("Update Available").focus();
    await click("Update Available");
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector("strong")?.textContent).toBe("new feature");
    expect(button("Enable feature").disabled).toBe(true);
    expect(document.body.textContent).toContain("Download the update in the background");
    await click("Not Now");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button("Update Available"));
    expect(invoke.mock.calls.some(([channel]) => channel === "settings.downloadAppUpdate")).toBe(false);
    expect(invoke.mock.calls.some(([channel]) => channel === "settings.installAppUpdate")).toBe(false);
    await click("Update Available");
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("downloads in the background, allows hiding the dialog, and restarts on second press", async () => {
    await render();
    await click("Update Available");
    await click("Download Update");
    expect(invoke).toHaveBeenCalledWith("settings.downloadAppUpdate", "2026.10.0");
    expect(invoke.mock.calls.some(([channel]) => channel === "settings.installAppUpdate")).toBe(false);

    await act(async () => listeners.get("settings-app-update-status")?.({}, downloadingUpdate));
    expect(button("Downloading… 42%").disabled).toBe(true);
    expect(button("Continue in Background").disabled).toBe(false);
    expect(document.body.textContent).toContain("48.0 MB / 114.0 MB");

    await click("Continue in Background");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(button("Downloading 42%")).toBeDefined();

    await act(async () => listeners.get("settings-app-update-status")?.({}, downloadedUpdate));
    const restartPill = button("Restart to Update");
    expect(restartPill.className).toContain("app-update-notice--ready");

    await click("Restart to Update");
    expect(invoke).toHaveBeenCalledWith("settings.installAppUpdate", "2026.10.0");
    expect(button("Restarting…").disabled).toBe(true);
  });

  it("switches to Restart to Update inside the open dialog once downloaded and blocks dismissal while restarting", async () => {
    await render();
    await click("Update Available");
    await click("Download Update");
    await act(async () => listeners.get("settings-app-update-status")?.({}, downloadedUpdate));

    const dialog = document.body.querySelector('[role="dialog"]')!;
    const dialogRestartButton = Array.from(dialog.querySelectorAll("button")).find(
      (element) => element.textContent === "Restart to Update"
    )!;
    expect(dialogRestartButton).toBeDefined();
    expect(dialogRestartButton.disabled).toBe(false);

    await act(async () => dialogRestartButton.click());
    expect(invoke).toHaveBeenCalledWith("settings.installAppUpdate", "2026.10.0");
    expect(button("Not Now").disabled).toBe(true);
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("opens the update dialog when triggered from the tray or app menu", async () => {
    await render();
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => listeners.get("settings-open-app-update-dialog")?.({}));
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(button("Download Update")).toBeDefined();
  });

  it("keeps the dialog usable when release notes fail and retries them", async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === "settings.getAppUpdateStatus") return availableUpdate;
      if (channel === "settings.getAppUpdateChangelog") throw new Error("Offline");
      return null;
    });
    await render();
    await click("Update Available");
    expect(document.body.textContent).toContain("Release notes could not be loaded.");
    expect(button("Download Update").disabled).toBe(false);
    invoke.mockResolvedValueOnce(releaseNotes);
    await click("Retry");
    expect(document.body.querySelector("strong")?.textContent).toBe("new feature");
  });

  it("offers another attempt after a download failure and opens dialog on direct install failure", async () => {
    await render();
    await click("Update Available");
    invoke.mockRejectedValueOnce(new Error("Network failure"));
    await click("Download Update");
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("The update could not be downloaded.");
    expect(button("Download Update").disabled).toBe(false);
    await click("Download Update");
    expect(button("Downloading… 0%").disabled).toBe(true);

    await click("Continue in Background");
    await act(async () => listeners.get("settings-app-update-status")?.({}, downloadedUpdate));
    invoke.mockRejectedValueOnce(new Error("Installer failed"));
    await click("Restart to Update");
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("The update could not be installed.");
  });

  it("does not offer a different version from the release notes being reviewed", async () => {
    await render();
    await click("Update Available");
    await act(async () => listeners.get("settings-app-update-status")?.({}, {
      ...availableUpdate,
      latestVersion: "2026.10.1"
    }));
    expect(button("Download Update").disabled).toBe(true);
    expect(document.body.textContent).toContain("The available update has changed.");
  });

  it("ignores an older initial status response after receiving a live update", async () => {
    let resolveInitial!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }));
    await render();
    await act(async () => listeners.get("settings-app-update-status")?.({}, availableUpdate));
    await act(async () => resolveInitial({ ...availableUpdate, updateAvailable: false }));
    expect(button("Update Available")).toBeDefined();
  });

  it("does not reopen a dismissed dialog when a slow notes request finishes", async () => {
    await render();
    let resolveNotes!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveNotes = resolve; }));
    await click("Update Available");
    await click("Not Now");
    await act(async () => resolveNotes(releaseNotes));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("supports keyboard dismissal and returns focus to the update control", async () => {
    await render();
    button("Update Available").focus();
    await click("Update Available");
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(document.activeElement).toBe(dialog);
    await act(async () => dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button("Update Available"));
  });

  it("shows a development preview with real notes and disables downloading", async () => {
    invoke.mockResolvedValueOnce({ ...availableUpdate, preview: true });
    await render();
    await click("Update Available");
    expect(document.body.querySelector("strong")?.textContent).toBe("new feature");
    expect(document.body.textContent).toContain("Development preview using the latest online release notes. Installation is disabled.");
    expect(button("Download Update").disabled).toBe(true);
    await click("Download Update");
    expect(invoke.mock.calls.some(([channel]) => channel === "settings.downloadAppUpdate")).toBe(false);
    await click("Not Now");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });
});
