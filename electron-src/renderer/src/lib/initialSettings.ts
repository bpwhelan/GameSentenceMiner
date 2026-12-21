import type { AppSettings } from "../types/models";

type InitialDesktopSettings = Partial<AppSettings> & {
  hasCompletedSetup?: boolean;
};

let cachedInitialSettings: InitialDesktopSettings | null = null;

export function setInitialDesktopSettings(settings: InitialDesktopSettings | null): void {
  cachedInitialSettings = settings;
}

export function getInitialDesktopSettings(): InitialDesktopSettings | null {
  return cachedInitialSettings;
}
