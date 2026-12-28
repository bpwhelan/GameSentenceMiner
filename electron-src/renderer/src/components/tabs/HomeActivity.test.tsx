// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivitySnapshot } from "../../../../shared/activity";
import { I18nProvider } from "../../i18n";
import { ActivityHistoryDialog, HomeActivityCard, useHomeActivity } from "./HomeActivity";

const sampleSnapshot: ActivitySnapshot = {
  tracks: {
    ocr: {
      id: "ocr",
      category: "ocr",
      tone: "active",
      status: {
        key: "home.activity.status.ocrScanningEngine",
        params: { engine: "ScreenAI" },
        fallback: "Scanning (ScreenAI)",
      },
      detail: "EVE burst error R",
      active: true,
      updatedAt: 1_700_000_000_000,
    },
    texthook: {
      id: "texthook",
      category: "texthook",
      tone: "neutral",
      status: { key: "home.activity.status.texthookOff", fallback: "Off" },
      detail: null,
      active: false,
      updatedAt: 1_700_000_000_000,
    },
    intake: {
      id: "intake",
      category: "intake",
      tone: "active",
      status: {
        key: "home.activity.status.intakeWaitingSource",
        params: { source: "LunaTranslator" },
        fallback: "Waiting for text (LunaTranslator)",
      },
      detail: null,
      active: true,
      updatedAt: 1_700_000_000_000,
    },
    mining: {
      id: "mining",
      category: "mining",
      tone: "active",
      status: {
        key: "home.activity.status.miningMedia",
        params: { word: "食べる" },
        fallback: "Extracting media (食べる)…",
      },
      detail: null,
      active: true,
      updatedAt: 1_700_000_000_000,
    },
  },
  events: [
    {
      id: 3,
      ts: 1_700_000_030_000,
      category: "mining",
      tone: "ok",
      title: {
        key: "home.activity.events.miningCompleted",
        params: { word: "食べる" },
        fallback: "Mined 食べる",
      },
      detail: "1.2 s",
    },
    {
      id: 2,
      ts: 1_700_000_020_000,
      category: "texthook",
      tone: "warning",
      title: {
        key: "home.activity.events.texthookLunaAlreadyInjected",
        params: { game: "EVE_R.exe" },
        fallback: "LunaHook already attached to EVE_R.exe",
      },
      detail: null,
    },
    {
      id: 1,
      ts: 1_700_000_010_000,
      category: "ocr",
      tone: "active",
      title: {
        key: "home.activity.events.ocrStartedAuto",
        fallback: "OCR started (Auto)",
      },
      detail: "EVE burst error R · ScreenAI",
    },
  ],
  totalRecorded: 3,
};

function Harness({
  onNavigateTab,
}: {
  onNavigateTab?: (tab: "ocr" | "texthook" | "launcher" | "settings") => void;
}) {
  const { snapshot, clearHistory } = useHomeActivity(true, null);
  const [open, setOpen] = useState(false);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  return (
    <div className="home-panel">
      <div className="home-reading-desk">
        <HomeActivityCard
          snapshot={snapshot}
          historyOpen={open}
          onOpenHistory={(el) => {
            setTrigger(el);
            setOpen(true);
          }}
        />
      </div>
      {open && (
        <ActivityHistoryDialog
          snapshot={snapshot}
          returnFocus={trigger}
          onClose={() => setOpen(false)}
          onClear={() => void clearHistory()}
          onNavigateTab={onNavigateTab}
        />
      )}
    </div>
  );
}

describe("HomeActivity", () => {
  let container: HTMLDivElement;
  let root: Root;
  let invoke: ReturnType<typeof vi.fn>;
  const listeners = new Map<string, (...args: unknown[]) => void>();

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    listeners.clear();
    invoke = vi.fn(async (channel: string) => {
      if (channel === "activity.getSnapshot") return sampleSnapshot;
      if (channel === "activity.clear") return { success: true };
      return null;
    });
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

  it("displays live OCR, Texthooker, and Mining statuses and opens clickable event history", async () => {
    const navigate = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness onNavigateTab={navigate} />
        </I18nProvider>,
      );
    });

    const card = container.querySelector(".home-activity-card")!;
    expect(card.textContent).toContain("Scanning (ScreenAI)");
    expect(card.textContent).toContain("Waiting for text (LunaTranslator)");
    expect(card.textContent).toContain("Extracting media (食べる)…");
    expect(card.textContent).toContain("Mined 食べる");

    const trigger = card.querySelector<HTMLButtonElement>(".home-activity-trigger")!;
    await act(async () => trigger.click());

    const dialog = container.querySelector("#home-activity-history-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelectorAll(".home-activity-event")).toHaveLength(3);

    // Filter to OCR events only
    const ocrFilter = [...dialog.querySelectorAll<HTMLButtonElement>(".home-activity-filter-btn")].find(
      (btn) => btn.textContent === "OCR",
    )!;
    await act(async () => ocrFilter.click());
    expect(dialog.querySelectorAll(".home-activity-event")).toHaveLength(1);
    expect(dialog.textContent).toContain("OCR started (Auto)");

    // Filter back to All and clear
    const allFilter = [...dialog.querySelectorAll<HTMLButtonElement>(".home-activity-filter-btn")].find(
      (btn) => btn.textContent === "All",
    )!;
    await act(async () => allFilter.click());
    expect(dialog.querySelectorAll(".home-activity-event")).toHaveLength(3);

    const clearBtn = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "Clear",
    )!;
    await act(async () => clearBtn.click());
    expect(invoke).toHaveBeenCalledWith("activity.clear");
    expect(dialog.querySelectorAll(".home-activity-event")).toHaveLength(0);

    // Quick jump to OCR tab closes dialog and calls navigator
    const openOcrBtn = [...dialog.querySelectorAll<HTMLButtonElement>(".home-activity-jump-btn")].find(
      (btn) => btn.textContent === "Open OCR",
    )!;
    await act(async () => openOcrBtn.click());
    expect(navigate).toHaveBeenCalledWith("ocr");
    expect(container.querySelector("#home-activity-history-dialog")).toBeNull();
  });

  it("updates live when activity.changed pushes a new snapshot", async () => {
    invoke.mockResolvedValueOnce({ ...sampleSnapshot, events: [] });
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });
    expect(container.querySelector(".home-activity-latest")).toBeNull();
    expect(container.querySelector(".home-activity-trigger")?.textContent).toContain("History");

    await act(async () => {
      listeners.get("activity.changed")?.({}, {
        ...sampleSnapshot,
        tracks: {
          ...sampleSnapshot.tracks,
          texthook: {
            id: "texthook",
            category: "texthook",
            tone: "active",
            status: {
              key: "home.activity.status.texthookWaiting",
              params: { engine: "LunaHook" },
              fallback: "LunaHook waiting for text",
            },
            detail: "VN.exe",
            active: true,
            updatedAt: 1_700_000_040_000,
          },
        },
      });
    });

    expect(container.textContent).toContain("LunaHook waiting for text");
    expect(container.textContent).toContain("Mined 食べる");
  });

  it.each(["ja", "ukr", "zh", "ko", "es"])(
    "localizes activity card and history dialog in %s",
    async (locale) => {
      await act(async () => {
        root.render(
          <I18nProvider initialLocale={locale}>
            <Harness onNavigateTab={() => {}} />
          </I18nProvider>,
        );
      });
      const trigger = container.querySelector<HTMLButtonElement>(".home-activity-trigger")!;
      await act(async () => trigger.click());

      expect(container.textContent).not.toContain("home.activity.");
      expect(container.textContent).toContain("ScreenAI");
      expect(container.textContent).toContain("食べる");
    },
  );
});
