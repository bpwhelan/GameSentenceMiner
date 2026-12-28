import { useCallback, useEffect, useMemo, useState } from "react";
import { DESKTOP_TABS, isAvailableTab, type TabId } from "../../../../shared/desktopTabs";
import { invokeIpc } from "../../lib/ipc";
import { isSavedGame, type ReaderRequest } from "../../lib/readerLibrary";
import type { ObsScene } from "../../types/models";
import { useTranslation } from "../../i18n";
import type { DesktopPage, SettingsCatalogEntry } from "../../types/settings";
import { useMatchingMiningFields } from "./miningFieldSearch";
import { externalSourceFields } from "./miningSettingsLayout";
import { overlayDestination, overlayPages, useOverlayPageNames } from "./overlaySearchPages";
import {
  filterSettingsCatalogEntries, normalizeSettingsCatalogQuery, SETTINGS_CATALOG, SETTINGS_CATALOG_I18N_KEYS,
} from "./settingsCatalog";

type Shortcut =
  | { type: "reader"; request: ReaderRequest }
  | { type: "tab"; tab: TabId; page?: DesktopPage }
  | { type: "setup" }
  | { type: "anki-setup"; preset?: string }
  | { type: "fields"; query: string }
  | { type: "control"; view: "general" | "resources" | "updates" | "backups"; focusId: string };

export type DirectoryEntry = SettingsCatalogEntry & { shortcut?: Shortcut };

const controls = [
  { focusId: "locale-select", labelKey: "settings.desktop.language", keywords: ["language", "interface", "locale", "display language", "translation"] },
  { focusId: "theme-select", labelKey: "settings.desktop.theme", keywords: ["theme", "dark", "light", "colors", "high contrast", "dark mode"] },
  { focusId: "icon-style", labelKey: "settings.desktop.iconStyle", keywords: ["icon", "tray icon", "anime"] },
  { focusId: "show-titlebar-theme-button", labelKey: "settings.desktop.showTitlebarThemeButton", keywords: ["titlebar", "theme button"] },
  { focusId: "disable-seasonal-effects", labelKey: "settings.desktop.disableSeasonalEffects", keywords: ["seasonal", "animations", "decorations", "holidays", "snow"] },
  { focusId: "start-console-minimized", labelKey: "settings.desktop.startMinimized", keywords: ["start minimized", "minimize", "startup"] },
  { focusId: "settings-overlay-start-mode", labelKey: "home.overlay.startupSettings", keywords: ["overlay", "startup", "auto start", "automatic", "launch overlay", "stop overlay", "manual"] },
  { focusId: "text-capture-wizard-enabled", labelKey: "settings.desktop.textCaptureWizard", keywords: ["wizard", "capture setup", "new games", "don't ask again"] },
  { focusId: "window-close-action", labelKey: "settings.desktop.windowCloseAction", keywords: ["quit", "tray", "minimize", "exit", "close"] },
  { focusId: "pull-pre-releases", view: "updates", labelKey: "settings.updates.betaUpdates", keywords: ["beta", "prerelease", "pre release"] },
  { focusId: "database-backup-count", view: "backups", labelKey: "settings.backup.automatic.retentionCount", keywords: ["backup count", "backup retention"] },
  { focusId: "settings-view-resources", view: "resources", labelKey: "settings.resources.title", keywords: ["cpu", "memory", "ram", "performance", "resource usage"] },
] as const;

const tools = {
  obs: { descriptionKey: "onboarding.tourHome", keywords: ["games", "reader", "dialogue", "text feed", "library"] },
  ocr: { descriptionKey: "captureWizard.guided.ocrGuide", keywords: ["ocr", "ocr area", "scan", "screen", "text recognition", "capture text", "engine", "manual", "auto", "continuous", "select area", "scan rate"] },
  texthook: { descriptionKey: "captureWizard.guided.hookGuide", keywords: ["texthook", "text hook", "luna", "agent", "textractor", "visual novel", "scripts"] },
  speech: { descriptionKey: "app.tools.speech", keywords: ["speech", "microphone", "transcription", "whisper"] },
  launcher: { descriptionKey: "app.tools.launcher", keywords: ["automation", "launch game", "auto start", "auto switch", "scene switcher", "window match", "background hook", "game settings", "global rules", "startup"] },
  stats: { descriptionKey: "app.tools.stats", keywords: ["stats", "statistics", "goals", "reading time", "history"] },
  console: { descriptionKey: "app.tools.console", keywords: ["logs", "log", "errors", "debug", "console", "troubleshooting"] },
};

const ankiPresets = ["lapis", "kiku", "senren"];
const quickLinkIds = ["choose-game", "add-game", "fix-capture", "anki-setup", "desktop-dictionary", "setup"];

function shortcut(id: string, label: string, shortDescription: string, keywords: string[], target: Shortcut): DirectoryEntry {
  return {
    id, label, owner: "electron", keywords, shortDescription,
    openAction: { type: "current-tab", label }, shortcut: target,
  };
}

type Options = {
  query: string;
  platform: string;
  pythonBackend: boolean;
  nativeEditor: boolean;
  hasResourceUsage: boolean;
};

export function useSettingsDirectory({ query, platform, pythonBackend, nativeEditor, hasResourceUsage }: Options) {
  const t = useTranslation();
  const [games, setGames] = useState<ObsScene[]>([]);
  useEffect(() => {
    let current = true;
    void invokeIpc<ObsScene[]>("obs.getScenes").then(scenes => {
      if (current && Array.isArray(scenes)) setGames(scenes.filter(isSavedGame));
    }).catch(() => { /* Settings and actions stay available without a capture connection. */ });
    return () => { current = false; };
  }, []);
  const overlayNames = useOverlayPageNames(nativeEditor && Boolean(query.trim()));
  const entries = useMemo(() => {
    const capture = SETTINGS_CATALOG.find(entry => entry.id === "gsm-overlay-capture");
    const directory: DirectoryEntry[] = [];
    for (const entry of SETTINGS_CATALOG) {
      if (!pythonBackend && (entry.id === "desktop-python" || entry.id === "desktop-gpu")) continue;
      if (!nativeEditor && entry.id === "desktop-dictionary") continue;
      if (entry.id === "gsm-overlay-capture") continue;
      const i18nKey = SETTINGS_CATALOG_I18N_KEYS[entry.id];
      const desktopCapture = nativeEditor && entry.id === "gsm-obs";
      const externalSources = nativeEditor && entry.id === "gsm-external-sources";
      const processing = entry.id === "gsm-text-processing";
      const overlay = nativeEditor && entry.openAction.type === "open-overlay-settings";
      const keywords = [entry.label, ...entry.keywords];
      if (processing || entry.id === "gsm-key-settings") keywords.push(t(`settings.catalog.${i18nKey}.label`));
      if (entry.id === "gsm-key-settings") keywords.push("card mining", "mining", "mining settings", t("mining.title"));
      if (overlay) keywords.push(...overlayPages(entry.id, overlayNames, platform).flatMap(page => page.keywords));
      if (desktopCapture) keywords.push("native capture", "recording", "replay", "replay buffer", "video capture", "capture device");
      if (externalSources) {
        for (const path of externalSourceFields) keywords.push(path, t("mining.fields." + path.replace(".", "_")));
        keywords.push(t("mining.cards.websocketSources"), t("mining.cards.unifiedPort"), t("app.sidebar.capture"));
      }
      if (entry.id === "gsm-anki") keywords.push("anki connect", "ankiconnect", "anki fields");
      if (entry.id === "overlay-ocr" && capture) keywords.push(...capture.keywords, t("settings.catalog.gsmOverlayCapture.label"));
      directory.push({
        ...entry, keywords,
        ...((desktopCapture || externalSources) && { owner: "electron", openAction: { type: "current-tab", label: entry.label } } as const),
        ...(processing && { shortcut: { type: "tab", tab: "textprocessing" } } as const),
        ...(entry.id === "desktop-tabs-and-stats" && { shortcut: { type: "tab", tab: "stats", page: "stats-view" } } as const),
        label: t(desktopCapture ? "nativeReplay.settingsTitle" : processing ? "app.tabs.textProcessing"
          : nativeEditor && entry.id === "gsm-key-settings" ? "app.sidebar.mining" : `settings.catalog.${i18nKey}.label`),
        shortDescription: t(desktopCapture ? "nativeReplay.settingsDescription" : `settings.catalog.${i18nKey}.description`),
        notes: entry.notes && !overlay && !(nativeEditor && entry.openAction.type === "open-gsm-settings")
          ? t(`settings.catalog.${i18nKey}.notes`) : undefined,
      });
    }

    if (nativeEditor) {
      directory.push(shortcut("anki-setup", t("nativeDialogs.anki.title"), t("settings.hub.ankiSetup"),
        ["anki", "anki setup", "set up anki", "flashcards", "anki deck", "card type", "note type", ...ankiPresets,
          t("onboarding.setUpAnki"), t("nativeDialogs.anki.cardType"), t("nativeDialogs.anki.deck")],
        { type: "anki-setup" }));
      directory.push({
        id: "overlay", owner: "overlay", label: t("settings.hub.openOverlaySettings"),
        shortDescription: t("settings.hub.overlayDescription"), keywords: ["overlay", "overlay settings", t("home.overlay.title")],
        openAction: { type: "open-overlay-settings", label: t("settings.hub.openOverlaySettings") },
      });
    }
    for (const control of controls) {
      const view = "view" in control ? control.view : "general";
      if (view === "resources" && !hasResourceUsage) continue;
      const section = view === "backups" ? t("settings.backup.title") : view === "updates" ? t("settings.updates.title")
        : view === "resources" ? t("settings.resources.title") : t("settings.workspace.general");
      const label = t(control.labelKey).replace(/[:：]\s*$/, "");
      directory.push(shortcut(control.focusId, label, section, [...control.keywords], {
        type: "control", view, focusId: control.focusId,
      }));
    }
    directory.push(
      shortcut("stats-view", t("settings.visibility.statsView"), t("stats.settings.title"),
        ["stats view", "statistics", "webapp", t("stats.toolbar.desktop"), t("stats.toolbar.web")],
        { type: "tab", tab: "stats", page: "stats-view" }),
      shortcut("stats-target", t("settings.visibility.statsTarget"), t("stats.settings.title"),
        ["stats target", "stats page", "goals", "anki stats", "search stats", "default stats page"],
        { type: "tab", tab: "stats", page: "stats-target" }),
      shortcut("desktop", t("app.tabs.settings"), t("settings.workspace.generalHelp"), ["settings", "preferences", "desktop settings"],
        { type: "control", view: "general", focusId: "settings-view-general" }),
      shortcut("setup", t("onboarding.openSetup"), t("onboarding.settingsHint"),
        ["setup", "setup guide", "guide", "onboarding", "learning language", "starter dictionary", "getting started", "tutorial", "first run"], { type: "setup" }),
      shortcut("choose-game", t("home.workspace.chooseGame"), t("home.workspace.chooseGameHint"),
        ["choose game", "switch game", "switch scene", t("home.workspace.library")], { type: "reader", request: { kind: "choose" } }),
      shortcut("add-game", t("home.workspace.addGame"), t("home.workspace.firstGameHint"),
        ["add game", "new game", "add window", "new scene", "add scene"], { type: "reader", request: { kind: "add" } }),
      shortcut("sentence-exclusions", t("sentenceExclusions.title"), t("sentenceExclusions.description"),
        ["exclusions", "ignored", "blocked lines", "allow sentence", "restore sentence", t("sentenceExclusions.remove")],
        { type: "tab", tab: "textprocessing", page: "excluded" }),
      shortcut("fix-capture", t("home.workspace.capture"), t("settings.hub.testCapture"),
        ["capture", "fix capture", "test capture", "text capture", "no text", "missing dialogue", "no dialogue", "change window",
          t("home.obs.runCaptureWizard"), t("home.workspace.changeWindow")], { type: "reader", request: { kind: "capture" } }),
    );
    for (const { id, labelKey } of DESKTOP_TABS) {
      if (id === "settings" || id === "textprocessing" || !isAvailableTab(id, platform)) continue;
      const { keywords, descriptionKey } = tools[id];
      const aliases = [...keywords];
      if (id === "obs" && platform === "win32") aliases.push("capture card");
      if (id === "ocr") aliases.push(t("captureWizard.ocr.openAreaSelector"), t("ocr.footer.startAutoOcr"), t("ocr.footer.startManualOcr"));
      if (id === "speech") aliases.push(t(labelKey));
      directory.push(shortcut("tab-" + id, t(id === "speech" ? "app.sidebar.speech" : labelKey), t(descriptionKey), aliases, { type: "tab", tab: id }));
    }
    return directory;
  }, [t, platform, nativeEditor, pythonBackend, hasResourceUsage, overlayNames]);

  const linkOverlayPage = useCallback((entry: DirectoryEntry, term: string): DirectoryEntry => {
    if (!nativeEditor || entry.openAction.type !== "open-overlay-settings") return entry;
    const next = overlayDestination(overlayPages(entry.id, overlayNames, platform), term);
    if (!next) return entry;
    return {
      ...entry, openAction: { ...entry.openAction, overlayPage: next.page },
      notes: next.name ? t("settings.hub.overlayPage", { page: next.name }) : undefined,
    };
  }, [nativeEditor, overlayNames, platform, t]);

  const fields = useMatchingMiningFields(query, nativeEditor);
  const results = useMemo(() => {
    const normalized = normalizeSettingsCatalogQuery(query);
    if (!normalized) return [];
    const matches = filterSettingsCatalogEntries(entries, query);
    // Keep the specific destination when the same search also matches a broad section.
    const general = matches.some(entry => entry.shortcut?.type === "control" && entry.shortcut.view === "general");
    const filtered = matches.filter(entry => !general || entry.id !== "desktop-appearance-startup");
    if (normalized === "overlay" || normalized === normalizeSettingsCatalogQuery(t("home.overlay.title"))) {
      filtered.sort((a, b) => Number(b.id === "overlay") - Number(a.id === "overlay"));
    }
    if (fields.length) {
      const summary = [...new Set(fields.map(field => field.name))].slice(0, 4).join(" · ");
      const fieldMatch = shortcut("mining-fields", t("settings.hub.matchingFields", { count: fields.length }),
        summary, [], { type: "fields", query: query.trim() });
      const terms = normalized.split(" ");
      const directLabel = fields.some(({ name, path }) => {
        const field = normalizeSettingsCatalogQuery(name);
        const key = normalizeSettingsCatalogQuery(path);
        return field === normalized || key === normalized ||
          (terms.length > 1 && terms.every(term => field.includes(term) || key.includes(term)));
      });
      // Exact tool and control names take precedence over a match in a field's help.
      const exactTitle = filtered.some(entry => normalizeSettingsCatalogQuery(entry.label) === normalized);
      filtered.splice(directLabel && !exactTitle ? 0 : 1, 0, fieldMatch);
    }
    const preset = ankiPresets.find(id => normalized.split(" ").includes(id));
    if (preset && nativeEditor) {
      const index = filtered.findIndex(entry => entry.id === "anki-setup");
      if (index !== -1) {
        const [assistant] = filtered.splice(index, 1);
        // "Kiku" is also a keyword for field grouping. Preserve that link,
        // but lead with setup when the user searched for the card type itself.
        filtered.splice(preset === normalized ? 0 : index, 0, {
          ...assistant, shortcut: { type: "anki-setup", preset },
        });
      }
    }
    const terms = normalized.split(" ");
    const matchedGames = games.flatMap(scene => {
      const name = normalizeSettingsCatalogQuery(scene.name);
      return terms.every(term => name.includes(term)) ? [{ name, scene }] : [];
    });
    const rank = (name: string) => name === normalized ? 0 : name.startsWith(normalized) ? 1 : 2;
    matchedGames.sort((a, b) => rank(a.name) - rank(b.name));
    const gameResults = matchedGames.map(({ scene }) =>
      shortcut("game-" + scene.id, scene.name, "", [], { type: "reader", request: { kind: "game", scene } }));
    // Keep a directly named action ahead of partial title matches in large libraries.
    const exactAction = filtered.some(entry => normalizeSettingsCatalogQuery(entry.label) === normalized);
    const insertion = exactAction || (matchedGames.length && rank(matchedGames[0].name) === 2) ? 1 : 0;
    filtered.splice(insertion, 0, ...gameResults);
    return filtered.map(entry => linkOverlayPage(entry, query));
  }, [entries, fields, games, query, t, linkOverlayPage]);
  const quickLinks = useMemo(() => quickLinkIds.flatMap(id => {
    const entry = entries.find(item => item.id === id);
    return entry ? [linkOverlayPage(entry, "")] : [];
  }), [entries, linkOverlayPage]);
  return { results, quickLinks };
}
