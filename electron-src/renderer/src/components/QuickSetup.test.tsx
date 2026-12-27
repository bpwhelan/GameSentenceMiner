// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { QuickSetup } from './QuickSetup';
import type { OnboardingSnapshot } from '../../../shared/onboarding';

describe('first-run setup', () => {
  let container: HTMLDivElement;
  let root: Root;
  const invoke = vi.fn();
  const complete = vi.fn();
  const action = vi.fn();
  let snapshot: OnboardingSnapshot;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    snapshot = { progress: { version: 2, step: 'language', status: 'active' }, targetLanguage: 'ja', locale: 'en' };
    invoke.mockReset(); complete.mockReset(); action.mockReset();
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'settings.onboarding.get') return snapshot;
      if (channel === 'settings.onboarding.dictionary') return { reader: 'yomitan', recommended: { name: 'Jitendex', homepage: 'https://jitendex.org' }, installed: [], busy: false };
      if (channel === 'obs.getScenes') return [];
      return { success: true };
    });
    Object.defineProperty(window, 'ipcRenderer', { configurable: true, value: { invoke } });
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); });
  async function render(locale = 'en', manual = false, active = true) {
    await act(async () => root.render(<I18nProvider initialLocale={locale}>
      <QuickSetup initial={manual ? undefined : snapshot} active={active} onClose={complete} onDictionary={action} />
    </I18nProvider>));
  }
  function button(text: string) {
    const element = Array.from(container.querySelectorAll('button')).find(item => item.textContent === text);
    expect(element, text).toBeTruthy(); return element!;
  }
  async function click(text: string) { await act(async () => button(text).click()); }

  it('leaves the workspace available and saves both languages without completing dependency installation', async () => {
    await render();
    expect(container.querySelector("dialog, [aria-modal]")).toBeNull();
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      const select = container.querySelector<HTMLSelectElement>('#setup-language')!;
      select.value = 'ko'; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Save languages');
    expect(invoke).toHaveBeenCalledWith('settings.saveSettings', { locale: 'en' });
    expect(invoke).toHaveBeenCalledWith('settings.onboarding.language', 'ko');
    expect(invoke).toHaveBeenCalledWith('settings.onboarding.save', { version: 2, step: 'dictionary', status: 'active' });
    expect(complete).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith('settings.saveSettings', expect.objectContaining({ hasCompletedSetup: true }));
    await click('Done');
    expect(invoke).toHaveBeenCalledWith('settings.onboarding.save', { version: 2, step: 'finish', status: 'completed' });
    expect(complete).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith('settings.mining.recommendedAnki');
  });

  it('keeps language choices on screen when persistence fails and allows a retry', async () => {
    await render();
    invoke.mockResolvedValueOnce({ success: false });
    await click('Save languages');
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith('settings.onboarding.save', expect.anything());
    expect(complete).not.toHaveBeenCalled();
    await click('Save languages');
    expect(button('Install or enable Jitendex')).toBeTruthy();
  });

  it('pauses by Escape without committing pending language choices or competing with reader shortcuts', async () => {
    await render();
    const select = container.querySelector<HTMLSelectElement>('#setup-locale')!;
    await act(async () => {
      select.value = "ja";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(complete).not.toHaveBeenCalled();
    await act(async () => { select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(complete).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith("settings.onboarding.save", { version: 2, status: "paused", step: "language" });
    expect(invoke).not.toHaveBeenCalledWith("settings.saveSettings", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("settings.onboarding.language", expect.anything());
  });

  it('reopens manually without resetting completed onboarding', async () => {
    snapshot.progress = { version: 2, step: "finish", status: "completed" };
    await render("en", true);
    expect(document.activeElement).toBe(container.querySelector(".quick-setup"));
    expect(container.querySelector("#setup-language")).toBeTruthy();
    await click("Save languages");
    await click("Done");
    expect(invoke).not.toHaveBeenCalledWith("settings.onboarding.save", expect.anything());
    expect(complete).toHaveBeenCalledOnce();
  });

  it.each(['game', 'capture', 'finish'] as const)('keeps old %s progress dismissible without polling a second library', async step => {
    snapshot.progress.step = step;
    await render();
    expect(container.querySelector(".quick-setup > p")?.textContent).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith("obs.getScenes");
    await click("Done");
    expect(complete).toHaveBeenCalledOnce();
  });

  it('retains the Anki setup shortcut for a returning user', async () => {
    snapshot.progress.step = 'anki';
    await render();
    await click("Set up Anki");
    expect(invoke).toHaveBeenCalledWith("settings.mining.recommendedAnki");
    expect(complete).not.toHaveBeenCalled();
    await click("Done");
    expect(complete).toHaveBeenCalledOnce();
  });

  it('restores the dictionary action and offers a direct route to other readers', async () => {
    snapshot.progress.step = 'dictionary';
    await render();
    expect(button("Install or enable Jitendex")).toBeTruthy();
    await click("Dictionary settings");
    expect(action).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith("settings.onboarding.dictionary", { action: "install" });
    await click("Done");
    expect(complete).toHaveBeenCalledOnce();
  });

  it('checks dictionary readiness after import while letting the user keep reading', async () => {
    snapshot.progress.step = "dictionary";
    let busy = false, ready = false;
    invoke.mockImplementation(async (channel, input) => {
      if (channel === "settings.onboarding.dictionary") {
        if (input.action === "install") busy = true;
        return { reader: "yomitan", busy, installed: ready ? ["Jitendex"] : [], recommended: { name: "Jitendex" } };
      }
      return { success: true };
    });
    await render();
    await click("Install or enable Jitendex");
    expect(container.textContent).toContain("Downloading and importing");
    expect(container.textContent).not.toContain("Ready for lookups");
    expect(button("Done").disabled).toBe(false);
    expect(container.querySelector("dialog")).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("settings.onboarding.sudachi", expect.anything());
    busy = false; ready = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(container.textContent).toContain("Ready for lookups with Jitendex");
    expect(container.textContent).not.toContain("Install or enable");
  });

  it("stops checking dictionary status while away from the reader", async () => {
    snapshot.progress.step = "dictionary";
    await render();
    await render("en", false, false);
    const calls = invoke.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(8200); });
    expect(container.querySelector(".quick-setup[hidden]")).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(calls);
  });

  it("waits for final persistence and allows retry", async () => {
    snapshot.progress.step = "finish";
    await render();
    invoke.mockRejectedValueOnce(new Error("write failed"));
    await click("Done");
    expect(complete).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    await click("Done");
    expect(complete).toHaveBeenCalledOnce();
  });

  it("shows readable labels when another locale is active", async () => {
    await render("es");
    expect(container.textContent).not.toContain("onboarding.");
  });
});
