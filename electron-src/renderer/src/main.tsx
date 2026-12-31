import React from "react";
import { createRoot } from "react-dom/client";
import { I18nProvider, ensureLocaleLoaded, normalizeLocale } from "./i18n";
import { TooltipLayer } from "./components/Tooltip";
import { DesktopContextMenu } from "./components/DesktopContextMenu";
import { installDevPreviewBridge } from "./lib/devPreview";
import { setInitialDesktopSettings } from "./lib/initialSettings";
import { startThemeSync } from "./lib/theme";
import { startSeasonalEffects } from "./lib/seasonal";
import type { AppSettings } from "./types/models";
import "./styles.css";
import "./seasonal.css";
import "@xterm/xterm/css/xterm.css";

const devToolsBanner = "Download the React DevTools for a better development experience";

const originalConsoleInfo = console.info.bind(console);
const originalConsoleLog = console.log.bind(console);

const suppressReactDevtoolsBanner = (original: (...args: unknown[]) => void) => {
  return (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === "string" && first.includes(devToolsBanner)) {
      return;
    }
    original(...args);
  };
};

console.info = suppressReactDevtoolsBanner(originalConsoleInfo);
console.log = suppressReactDevtoolsBanner(originalConsoleLog);

const desktopReady = Promise.resolve().then(() => installDevPreviewBridge());

async function getInitialSettings(): Promise<{
  locale: string;
  theme?: string;
  showTitlebarThemeButton?: boolean;
  seasonalEffectsDisabled?: boolean;
}> {
  try {
    const settings = await window.ipcRenderer.invoke<
      Partial<AppSettings> & { hasCompletedSetup?: boolean }
    >("settings.getSettings");
    setInitialDesktopSettings(settings ?? null);
    const locale = settings?.locale || "en";
    await ensureLocaleLoaded(normalizeLocale(locale));
    return {
      locale,
      theme: settings?.theme,
      showTitlebarThemeButton: settings?.showTitlebarThemeButton,
      seasonalEffectsDisabled: settings?.seasonalEffectsDisabled,
    };
  } catch (error) {
    console.error("Failed to load initial settings:", error);
    return { locale: "en" };
  }
}

const root = createRoot(document.getElementById("root")!);
const windowKind = new URLSearchParams(window.location.search).get("window");
function loadSecondaryWindow() {
  switch (windowKind) {
    case "anki-confirmation":
    case "session-review":
      return import("./components/CardReviewWindow").then(module => module.CardReviewWindow);
    case "anki-grouping":
      return import("./components/AnkiGroupingDialog").then(module => module.AnkiGroupingDialog);
    case "screenshot-selector":
      return import("./components/ScreenshotSelector").then(module => module.ScreenshotSelector);
    case "recommended-anki":
      return import("./components/RecommendedAnkiSetup").then(module => module.RecommendedAnkiSetup);
    case "ocr-area-selector":
      return import("./components/OcrAreaSelector").then(module => module.OcrAreaSelector);
    case "ocr-quick-capture":
      return import("./components/tabs/OCRQuickCapture").then(module => module.OCRQuickCaptureWindow);
    case "scene-switcher-picker":
      return import("./components/SceneSwitchConflictWindow").then(module => module.SceneSwitchConflictWindow);
    default:
      return null;
  }
}

const secondary = loadSecondaryWindow();
const content = secondary ?? import("./App").then(module => module.default);
void Promise.all([desktopReady.then(getInitialSettings), content]).then(([{ locale, theme, showTitlebarThemeButton, seasonalEffectsDisabled }, WindowContent]) => {
  // Apply the persisted theme before first paint to avoid a flash.
  startThemeSync(theme, showTitlebarThemeButton !== false);
  startSeasonalEffects(seasonalEffectsDisabled === true);
  root.render(
    <I18nProvider initialLocale={locale}>
      <TooltipLayer />
      {secondary && <DesktopContextMenu />}
      <WindowContent />
    </I18nProvider>
  );
});
