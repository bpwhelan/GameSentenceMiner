export const DESKTOP_TABS = [
  { id: "obs", labelKey: "app.tabs.home" },
  { id: "ocr", labelKey: "app.tabs.ocr" },
  { id: "texthook", labelKey: "app.tabs.textHook" },
  { id: "textprocessing", labelKey: "app.tabs.textProcessing" },
  { id: "speech", labelKey: "speechRecognition.title" },
  { id: "stats", labelKey: "app.tabs.stats" },
  { id: "launcher", labelKey: "app.tabs.gameSettings" },
  { id: "settings", labelKey: "app.tabs.settings" },
  { id: "console", labelKey: "app.tabs.logs" },
] as const;
export type TabId = typeof DESKTOP_TABS[number]["id"];

const CONTROLLED_TABS = ["textprocessing", "speech", "launcher", "stats", "console"] as const satisfies readonly TabId[];
export type ControlledTab = typeof CONTROLLED_TABS[number];

// Only the shortcuts are optional. Tools and native navigation can always open
// an unpinned tab, subject to the same platform restrictions as a pinned one.
export const DEFAULT_VISIBLE_TABS: ControlledTab[] = ["stats"];

export function isAvailableTab(id: unknown, platform: string): id is TabId {
  if (id === "texthook") return platform === "win32" || platform === "linux";
  if (id === "speech") return platform === "win32";
  return DESKTOP_TABS.some(tab => tab.id === id);
}

export function isControlledTab(id: string): id is ControlledTab {
  return CONTROLLED_TABS.some(tab => tab === id);
}
