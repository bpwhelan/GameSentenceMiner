// Theme switching for the renderer. Themes are daisyUI palettes selected via the
// `data-theme` attribute on <html> (see theme.css). Keep ids in sync with the
// @plugin "daisyui/theme" / built-in theme names declared in theme.css.

export type ThemeCategory = "dark" | "light" | "highContrast";

export interface ThemeOption {
  id: string;
  category: ThemeCategory;
  /** i18n key for curated themes; falls back to `label` (proper-noun names). */
  labelKey?: string;
  label?: string;
}

// Curated themes: GSM default + our custom daisyUI/theme palettes, localized.
const CURATED_THEMES: ThemeOption[] = [
  { id: "gsm-dark", category: "dark", labelKey: "settings.desktop.themeGsmDark" },
  { id: "catppuccin-mocha", category: "dark", labelKey: "settings.desktop.themeCatppuccin" },
  { id: "solarized-dark", category: "dark", labelKey: "settings.desktop.themeSolarizedDark" },
  { id: "solarized-light", category: "light", labelKey: "settings.desktop.themeSolarizedLight" },
  { id: "high-contrast", category: "highContrast", labelKey: "settings.desktop.themeHighContrast" }
];

// All daisyUI 5 built-in themes (enabled via `themes: all` in theme.css),
// split by their color-scheme. Names are proper nouns, shown title-cased.
const DAISYUI_DARK_THEMES = [
  "dark", "synthwave", "halloween", "forest", "aqua", "black", "luxury",
  "dracula", "business", "night", "coffee", "dim", "sunset", "abyss"
];
const DAISYUI_LIGHT_THEMES = [
  "light", "cupcake", "bumblebee", "emerald", "corporate", "retro", "cyberpunk",
  "valentine", "garden", "lofi", "pastel", "fantasy", "wireframe", "cmyk",
  "autumn", "acid", "lemonade", "winter", "nord", "caramellatte", "silk"
];

function titleCase(id: string): string {
  return id.replace(/(^|-)([a-z])/g, (_, sep, ch) => (sep ? " " : "") + ch.toUpperCase());
}

export const THEMES: ThemeOption[] = [
  ...CURATED_THEMES,
  ...DAISYUI_DARK_THEMES.map((id): ThemeOption => ({ id, category: "dark", label: titleCase(id) })),
  ...DAISYUI_LIGHT_THEMES.map((id): ThemeOption => ({ id, category: "light", label: titleCase(id) }))
];

export interface ThemeGroup {
  category: ThemeCategory;
  labelKey: string;
  themes: ThemeOption[];
}

// Ordered groups for the theme picker (<optgroup>s).
export const THEME_GROUPS: ThemeGroup[] = ([
  { category: "dark", labelKey: "settings.desktop.themeGroupDark" },
  { category: "light", labelKey: "settings.desktop.themeGroupLight" },
  { category: "highContrast", labelKey: "settings.desktop.themeGroupHighContrast" }
] satisfies Omit<ThemeGroup, "themes">[]).map((group) => ({
  ...group,
  themes: THEMES.filter((theme) => theme.category === group.category)
}));

export const DEFAULT_THEME = "gsm-dark";

// Featured themes appear first in the titlebar cycle, followed by every remaining theme.
const FEATURED_THEME_IDS: readonly string[] = [
  "gsm-dark",
  "catppuccin-mocha",
  "dracula",
  "black",
  "nord",
  "light",
];

export const CYCLE_THEMES: readonly string[] = [
  ...FEATURED_THEME_IDS,
  ...THEMES.map((theme) => theme.id).filter((id) => !FEATURED_THEME_IDS.includes(id)),
];

export const THEME_CHANGED_EVENT = "gsm-theme-changed";
export const THEME_BUTTON_VISIBILITY_EVENT = "gsm-theme-button-visibility-changed";

const THEME_MAP = new Map(THEMES.map((theme) => [theme.id, theme]));
const THEME_IDS = new Set(THEME_MAP.keys());

let showTitlebarThemeButton = true;

export function normalizeTheme(theme: string | undefined | null): string {
  return theme && THEME_IDS.has(theme) ? theme : DEFAULT_THEME;
}

export function getActiveTheme(): string {
  return normalizeTheme(
    typeof document !== "undefined" ? document.documentElement.dataset.theme : undefined
  );
}

export function getThemeOption(theme: string | undefined | null): ThemeOption {
  const id = normalizeTheme(theme);
  return THEME_MAP.get(id) ?? THEMES[0];
}

export function getThemeLabel(
  theme: string | undefined | null,
  translate: (key: string) => string
): string {
  const option = getThemeOption(theme);
  return option.labelKey ? translate(option.labelKey) : option.label ?? option.id;
}

/** Step forward or backward through the titlebar theme cycle. */
export function getNextQuickTheme(
  currentTheme: string | undefined | null,
  direction: 1 | -1 = 1
): string {
  const current = normalizeTheme(currentTheme);
  const index = CYCLE_THEMES.indexOf(current);
  if (index === -1) {
    return CYCLE_THEMES[0];
  }
  return CYCLE_THEMES[(index + direction + CYCLE_THEMES.length) % CYCLE_THEMES.length];
}

export function getShowTitlebarThemeButton(): boolean {
  return showTitlebarThemeButton;
}

export function setShowTitlebarThemeButton(visible: boolean): void {
  if (showTitlebarThemeButton === visible) return;
  showTitlebarThemeButton = visible;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(THEME_BUTTON_VISIBILITY_EVENT, { detail: visible }));
  }
}

/** Apply a theme to <html> and notify listeners (e.g. xterm terminals). */
export function applyTheme(theme: string | undefined | null): void {
  const id = normalizeTheme(theme);
  document.documentElement.dataset.theme = id;
  window.dispatchEvent(new CustomEvent(THEME_CHANGED_EVENT, { detail: id }));
}

/** Keep open desktop windows synced with theme and titlebar theme-button changes. */
export function startThemeSync(
  initialTheme: string | undefined | null,
  initialShowTitlebarThemeButton = true
): () => void {
  applyTheme(initialTheme);
  setShowTitlebarThemeButton(initialShowTitlebarThemeButton);
  const offTheme = window.ipcRenderer?.on("settings.themeChanged", (_event, next) => {
    if (typeof next === "string") {
      applyTheme(next);
    }
  });
  const offButton = window.ipcRenderer?.on(
    "settings.showTitlebarThemeButtonChanged",
    (_event, next) => {
      if (typeof next === "boolean") {
        setShowTitlebarThemeButton(next);
      }
    }
  );
  return () => {
    offTheme?.();
    offButton?.();
  };
}

/** Read the active theme's base colors for xterm.js terminals. */
export function getTerminalColors(): { background: string; foreground: string } {
  const styles = getComputedStyle(document.documentElement);
  return {
    background: styles.getPropertyValue("--color-base-100").trim() || "#1a1a1a",
    foreground: styles.getPropertyValue("--color-base-content").trim() || "#eeeeee"
  };
}
