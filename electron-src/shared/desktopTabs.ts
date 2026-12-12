const CONTROLLED_TABS = ["speech", "launcher", "stats", "console"] as const;
export type ControlledTab = typeof CONTROLLED_TABS[number];

export const DEFAULT_VISIBLE_TABS: ControlledTab[] = [...CONTROLLED_TABS];

export function isControlledTab(id: string): id is ControlledTab {
  return CONTROLLED_TABS.some(tab => tab === id);
}
