export type StatsPreference = "stats-view" | "stats-target";
export type DesktopPage = "excluded" | StatsPreference;
export type SettingsSection = "settings" | "dictionary" | "mining" | "external-sources";
export type SettingsView = "dictionary" | "obs" | "general" | "notifications" | "gpu" | "python" | "updates" | "backups" | "storage" | "resources";

export type SettingsViewRequest = {
  view: SettingsView | SettingsSection;
  focusId?: string;
  destination?: MiningDestination;
};

export interface MiningDestination {
  root: string;
  subtab: string;
  query?: string;
}

export type SettingsCatalogOwner = "electron" | "python" | "overlay";

export type SettingsCatalogActionType =
  | "current-tab"
  | "open-gsm-settings"
  | "open-text-processing"
  | "open-overlay-settings";

export interface SettingsCatalogAction {
  type: SettingsCatalogActionType;
  label: string;
  rootTabKey?: string;
  subtabKey?: string;
  overlayPage?: string;
}

export interface SettingsCatalogEntry {
  id: string;
  label: string;
  owner: SettingsCatalogOwner;
  keywords: string[];
  shortDescription: string;
  openAction: SettingsCatalogAction;
  notes?: string;
}
