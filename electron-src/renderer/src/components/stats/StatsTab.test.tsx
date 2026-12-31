// @vitest-environment jsdom
import { choose, openMenu } from "../../../test/contextMenu";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { StatsTab } from "./StatsTab";
import { gameCoverSrc } from "./statsApi";
import { clearCachedNativeStats, resetNativePrefetch } from "./statsCache";
import { addDays, toDateKey } from "./statsData";

const invoke = vi.fn();
let root: Root;
let container: HTMLDivElement;
let settings: Record<string, unknown>;

function responses(): Record<string, unknown> {
  const today = toDateKey(new Date());
  const now = Date.now() / 1000;
  return {
    "/api/stats/all-lines-data": [
      { date: addDays(today, -1), timestamp: 0, characters: 1000, reading_time_seconds: 600 },
      { date: today, timestamp: 0, characters: 2094, reading_time_seconds: 780 },
    ],
    "/api/today-stats": {
      todayTotalChars: 2094,
      todayTotalHours: 0.22,
      todaySessions: 1,
      todayCharsPerHour: 9002,
      sessions: [{
        startTime: now - 900,
        endTime: now - 120,
        gameName: "EVE burst error",
        gameMetadata: { game_id: "g1", title_original: "EVE burst error", type: "Visual Novel" },
        totalChars: 2094,
        totalSeconds: 780,
      }],
    },
    "/api/games-management": { games: [{ id: "g1", title_original: "EVE burst error", last_played: now }] },
    "/api/game/g1/stats": {
      game: {
        id: "g1",
        title_original: "EVE burst error",
        title_english: "EVE Burst Error",
        type: "Visual Novel",
        description: "A bizarre serial murder mystery.",
        image: "data:image/jpeg;base64,/9j/4AAQ",
        character_count: 10000,
        genres: ["Mystery"],
        tags: ["Detective"],
        links: [{ url: "https://vndb.org/v1", linkType: 4 }],
      },
      stats: {
        total_characters: 3000,
        total_time_hours: 0.5,
        total_cards_mined: 4,
        reading_speed: 6000,
        first_date: addDays(today, -1),
        last_date: today,
      },
      dailySpeed: { labels: [addDays(today, -1)], charsData: [1000], timeData: [0.17] },
    },
    "/api/stats": {
      totalCharsPerGame: { labels: ["EVE burst error"], totals: [1000] },
      readingTimePerGame: { labels: ["EVE burst error"], totals: [0.17] },
      hourlyActivityData: new Array(24).fill(0).map((_, h) => (h === 3 ? 100000 : 0)),
    },
    "/overview": "<html></html>",
    "/goals": "<html></html>",
  };
}

const fetchMock = vi.fn(async (input: string) => {
  const url = new URL(input);
  const body = responses()[url.pathname];
  return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
});

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

async function render(active = true) {
  await act(async () => root.render(<I18nProvider><StatsTab active={active} /></I18nProvider>));
  await flush();
}

function button(text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === text);
  if (!match) throw new Error(`No button "${text}"`);
  return match;
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  clearCachedNativeStats();
  resetNativePrefetch();
  fetchMock.mockClear();
  settings = { singlePort: 6123, statsEndpoint: "overview" };
  invoke.mockReset();
  invoke.mockImplementation(async (channel: string) => (channel === "settings.getSettings" ? settings : { success: true }));
  Object.defineProperty(window, "ipcRenderer", {
    configurable: true,
    value: { invoke, on: vi.fn(() => () => {}), send: vi.fn() },
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  clearCachedNativeStats();
  resetNativePrefetch();
  vi.unstubAllGlobals();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("StatsTab", () => {
  it("copies the game or the displayed table as tab-separated text and switches views temporarily", async () => {
    const writeText = vi.fn();
    vi.stubGlobal("clipboard", { writeText });
    await render();
    await openMenu(container.querySelector(".stats-game-title")!);
    await choose("Copy game stats");
    expect(writeText.mock.calls[0][0]).toMatch(/^EVE burst error\n[^\t]+\t/);
    const cell = container.querySelector(".stats-table tbody td")!;
    await openMenu(cell);
    await choose("Copy game name");
    expect(writeText).toHaveBeenLastCalledWith("EVE burst error");
    await openMenu(cell);
    await choose("Copy table");
    const rows = writeText.mock.lastCall![0].split("\n");
    expect(rows[0].split("\t")).toHaveLength(5);
    expect(rows[1]).toMatch(/^EVE burst error\t3,094\t/);
    await openMenu(container.querySelector(".stats-toolbar")!);
    await choose("Full dashboard");
    await flush();
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe("http://localhost:6123/overview");
    expect(invoke).not.toHaveBeenCalledWith("settings.saveSettings", expect.anything());
  });

  it("shows the desktop overview, heatmap and range stats by default", async () => {
    await render();

    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".stats-game-cover img")?.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/4AAQ");
    const text = container.textContent ?? "";
    expect(text).toContain("EVE burst error");
    expect(text).toContain("Latest game today");
    expect(text).toContain("Today across all games");
    expect(container.querySelector(".stats-game-description button")).toBeNull();
    expect(text).toContain("30% · 3K / 10K");
    expect(text).toContain("day streak");
    expect(container.querySelector(".stats-streak strong")?.textContent).toBe("2");
    expect(text).toContain("The last 30 days");
    // Characters over the range: yesterday + today.
    expect(container.querySelector(".stats-summary-item strong")?.textContent).toBe("3,094");
    expect(container.querySelectorAll(".stats-heatmap-week")).toHaveLength(53);
    // Today's live session joins the report rollup for the game table.
    expect(container.querySelector(".stats-table tbody td")?.textContent).toBe("3,094");
    expect(text).toContain("Mostly around 03:00");

    const statsCall = fetchMock.mock.calls.map(([url]) => new URL(url)).find((url) => url.pathname === "/api/stats");
    expect(statsCall?.origin).toBe("http://localhost:6123");
    expect(statsCall?.searchParams.get("start")).toBeTruthy();
    expect(statsCall?.searchParams.get("include_tokenization")).toBe("false");

    const gameStatsCall = fetchMock.mock.calls.map(([url]) => new URL(url)).find((url) => url.pathname === "/api/game/g1/stats");
    expect(gameStatsCall?.searchParams.get("include_tokenization")).toBe("false");

    const rangeSelect = container.querySelector<HTMLSelectElement>(".stats-range-select")!;
    expect(rangeSelect).toBeTruthy();
    expect(rangeSelect.value).toBe("30d");

    await act(async () => {
      rangeSelect.value = "today";
      rangeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(".stats-range-header h2")?.textContent).toBe("Today");
    expect(container.querySelector(".stats-summary-item strong")?.textContent).toBe("2,094");

    await act(async () => {
      rangeSelect.value = "thisWeek";
      rangeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(".stats-range-header h2")?.textContent).toBe("This week");

    await act(async () => {
      rangeSelect.value = "thisMonth";
      rangeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(".stats-range-header h2")?.textContent).toBe("This month");

    await act(async () => {
      rangeSelect.value = "thisYear";
      rangeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(".stats-range-header h2")?.textContent).toBe("This year");

    await act(async () => {
      rangeSelect.value = "custom";
      rangeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector(".stats-range-picker")).not.toBeNull();
    expect(rangeSelect.value).toBe("custom");
  });

  it("offers the reader instead of zeroed charts only when the complete history is empty", async () => {
    const empty = vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      const body = path === "/api/games-management" ? { games: [] } :
        path === "/api/today-stats" ? { todaySessions: 0, todayTotalChars: 0, sessions: [] } :
        path === "/api/stats/all-lines-data" ? [] : {};
      return { ok: true, status: 200, json: async () => body };
    });
    const open = vi.fn();
    vi.stubGlobal("fetch", empty);
    await act(async () => root.render(<I18nProvider><StatsTab active onOpenReader={open} /></I18nProvider>));
    await flush();
    expect(container.querySelector(".stats-summary-item")).toBeNull();
    await act(async () => button("Open reader").click());
    expect(open).toHaveBeenCalledOnce();
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => container.querySelector<HTMLButtonElement>('.stats-toolbar button[aria-label="Refresh stats"]')!.click());
    await flush();
    expect(container.querySelector(".stats-summary-item strong")?.textContent).toBe("3,094");
  });

  it("switches to the web app temporarily and opens it in a browser", async () => {
    await render();

    await act(async () => button("Open in browser").click());
    expect(invoke).toHaveBeenCalledWith("open-external-link", "http://localhost:6123/overview");

    await act(async () => button("Dashboard").click());
    await flush();
    expect(container.querySelector('iframe[title="Stats"]')?.getAttribute("src")).toBe("http://localhost:6123/overview");
    expect(invoke).not.toHaveBeenCalledWith("settings.saveSettings", expect.anything());

    // Leaving the tab ends the temporary switch.
    await render(false);
    await render(true);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("EVE burst error");

    await act(async () => button("Dashboard").click());
    await act(async () => button("Make default").click());
    expect(invoke).toHaveBeenCalledWith("settings.saveSettings", { statsView: "webapp" });
  });

  it("opens the saved web app view and changes the default from tab settings", async () => {
    settings = { singlePort: 6123, statsEndpoint: "goals", statsView: "webapp" };
    await render();
    expect(container.querySelector('iframe[title="Stats"]')?.getAttribute("src")).toBe("http://localhost:6123/goals");

    await act(async () => container.querySelector<HTMLButtonElement>(".stats-settings-toggle")!.click());
    const desktop = Array.from(container.querySelectorAll<HTMLInputElement>('.stats-settings input[type="radio"]'))[0];
    await act(async () => desktop.click());
    await flush();

    expect(invoke).toHaveBeenCalledWith("settings.saveSettings", { statsView: "native" });
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.textContent).toContain("EVE burst error");
  });

  it("opens the requested preference from Find and returns focus on Escape", async () => {
    const requestedPreference = { field: "stats-target" as const };
    const show = (active: boolean) => <I18nProvider>
      <StatsTab active={active} requestedPreference={requestedPreference} />
    </I18nProvider>;
    await act(async () => root.render(show(true)));
    await flush();
    expect(document.activeElement).toBe(container.querySelector("#stats-target"));
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".stats-settings")).toBeNull();
    expect(document.activeElement).toBe(container.querySelector(".stats-settings-toggle"));
    await act(async () => root.render(show(false)));
    await act(async () => root.render(show(true)));
    expect(container.querySelector(".stats-settings")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".stats-settings-toggle")!.click());
    expect(document.activeElement).toBe(container.querySelector("#stats-view input:checked"));
  });

  it("keeps the old default and the temporary dashboard available after a rejected save", async () => {
    await render();
    await act(async () => button("Dashboard").click());
    invoke.mockResolvedValueOnce({ success: false });
    await act(async () => button("Make default").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toMatch(/save your stats preference/);
    expect(container.querySelector("iframe")).toBeTruthy();
    expect(button("Make default").disabled).toBe(false);
    await act(async () => button("Make default").click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector(".stats-toolbar .stats-link-button")).toBeNull();
  });

  it("reports a failed page change inside preferences and leaves the saved page selected", async () => {
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>(".stats-settings-toggle")!.click());
    const target = container.querySelector<HTMLSelectElement>("#stats-target")!;
    invoke.mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => {
      target.focus();
      target.value = "goals";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('.stats-settings [role="alert"]')?.textContent).toMatch(/save your stats preference/);
    expect(target.value).toBe("overview");
    expect(document.activeElement).toBe(target);
    await act(async () => {
      target.value = "goals";
      target.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(target.value).toBe("goals");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["native", "webapp"])("allows retry and log access when %s stays offline", async view => {
    settings = { ...settings, statsView: view };
    vi.useFakeTimers();
    try {
      const offline = vi.fn().mockRejectedValue(new Error("unavailable"));
      const logs = vi.fn();
      vi.stubGlobal("fetch", offline);
      await act(async () => root.render(<I18nProvider><StatsTab active onOpenLogs={logs} /></I18nProvider>));
      expect(container.querySelector(".stats-recovery-actions")).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(8100); });
      expect(container.querySelector(".stats-native-status")?.textContent).toContain("taking longer");
      const attempts = offline.mock.calls.length;
      await act(async () => button("Open logs").click());
      expect(logs).toHaveBeenCalledOnce();
      await act(async () => button("Refresh stats").click());
      expect(container.querySelector(".stats-recovery-actions")).toBeNull();
      expect(offline.mock.calls.length).toBeGreaterThan(attempts);
    } finally {
      vi.useRealTimers();
    }
  });

  it("normalizes inline cover images for the renderer CSP", () => {
    expect(gameCoverSrc("data:image/jpeg;base64,abc")).toBe("data:image/jpeg;base64,abc");
    expect(gameCoverSrc("/9j/4AAQ")).toBe("data:image/jpeg;base64,/9j/4AAQ");
    expect(gameCoverSrc("iVBORw0K")).toBe("data:image/png;base64,iVBORw0K");
    expect(gameCoverSrc("https://example.com/cover.png")).toBe("https://example.com/cover.png");
    expect(gameCoverSrc("http://localhost:7275/api/games/g1/image")).toBeNull();
    expect(gameCoverSrc("")).toBeNull();
  });

  it("keeps desktop stats mounted across tab switches with no loading flash on return", async () => {
    await render(false);
    await render(true);
    expect(container.querySelector(".stats-native-status")).toBeNull();
    expect(container.textContent).toContain("EVE burst error");

    // Leave tab and pause network so return must render from preserved state immediately.
    await render(false);
    const pendingFetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", pendingFetch);

    await act(async () => root.render(<I18nProvider><StatsTab active /></I18nProvider>));
    expect(container.querySelector(".stats-native-status")).toBeNull();
    expect(container.textContent).toContain("EVE burst error");
    expect(container.querySelector(".stats-summary-item strong")?.textContent).toBe("3,094");
  });

  it("hydrates immediately from the cached snapshot on cold start and refreshes silently", async () => {
    await render(true);
    expect(container.textContent).toContain("EVE burst error");

    // Unmount and remount fresh (simulating a new app launch) with a pending network.
    await act(async () => root.unmount());
    root = createRoot(container);
    const pendingFetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", pendingFetch);

    await render(true);
    expect(container.querySelector(".stats-native-status")).toBeNull();
    expect(container.textContent).toContain("EVE burst error");
    expect(container.querySelector(".stats-summary-item strong")?.textContent).toBe("3,094");
  });

  it("consumes hover-prefetched wave 1 data without duplicating requests", async () => {
    const prefetchRef: { current: (() => void) | null } = { current: null };
    await act(async () => root.render(<I18nProvider><StatsTab active={false} prefetchRef={prefetchRef} /></I18nProvider>));
    await flush();

    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { prefetchRef.current?.(); });
    await flush();

    const wave1BeforeOpen = fetchMock.mock.calls.filter(([url]) => {
      const path = new URL(url).pathname;
      return path === "/api/stats/all-lines-data" || path === "/api/today-stats";
    });
    expect(wave1BeforeOpen).toHaveLength(2);

    await act(async () => root.render(<I18nProvider><StatsTab active prefetchRef={prefetchRef} /></I18nProvider>));
    await flush();

    const wave1AfterOpen = fetchMock.mock.calls.filter(([url]) => {
      const path = new URL(url).pathname;
      return path === "/api/stats/all-lines-data" || path === "/api/today-stats";
    });
    expect(wave1AfterOpen).toHaveLength(2);
    expect(container.textContent).toContain("EVE burst error");
  });

  it("renders wave 1 immediately without blocking on games-management or game stats", async () => {
    const data = responses();
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/games-management" || url.pathname === "/api/game/g1/stats") {
        return new Promise(() => {});
      }
      const body = data[url.pathname];
      return { ok: body !== undefined, status: body === undefined ? 404 : 200, json: async () => body };
    }));

    await render(true);
    expect(container.querySelector(".stats-native-status")).toBeNull();
    expect(container.textContent).toContain("EVE burst error");
    expect(container.querySelector(".stats-summary-item strong")?.textContent).toBe("3,094");
  });

  it("probes web app with HEAD and skips re-probing after the server already answered", async () => {
    settings = { singlePort: 6123, statsEndpoint: "overview", statsView: "webapp" };
    await render(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:6123/overview",
      expect.objectContaining({ method: "HEAD", signal: expect.any(AbortSignal) }),
    );
    expect(container.querySelector('iframe[title="Stats"]')?.getAttribute("src")).toBe("http://localhost:6123/overview");

    // Returning to the tab skips the duplicate probe because the server is already known up.
    fetchMock.mockClear();
    await render(false);
    await act(async () => root.render(<I18nProvider><StatsTab active /></I18nProvider>));
    expect(container.querySelector('iframe[title="Stats"]')?.getAttribute("src")).toBe("http://localhost:6123/overview");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
