# Localization Guide

GSM uses a unified 6-locale setup across the desktop React UI, mining field labels, native Tauri trays/menus, and GSM Overlay.

## Supported Locales

| Code | BCP-47 | Label | Renderer Dir | Resources File | Tauri File | Overlay File |
|------|--------|-------|--------------|----------------|------------|--------------|
| `en` | `en` | English | `locales/en/` | `en_us.json` | `en.json` | `en.json` |
| `ja` | `ja` | 日本語 | `locales/ja/` | `ja_jp.json` | `ja.json` | `ja.json` |
| `ukr` | `uk` | Українська | `locales/ukr/` | `ukr_ua.json` | `ukr.json` | `ukr.json` |
| `zh` | `zh` | 中文 | `locales/zh/` | `zh_cn.json` | `zh.json` | `zh.json` |
| `ko` | `ko` | 한국어 | `locales/ko/` | `ko_kr.json` | `ko.json` | `ko.json` |
| `es` | `es` | Español | `locales/es/` | `es_es.json` | `es.json` | `es.json` |

English (`en`) is the fallback locale at runtime, **and automated checks enforce 100% key and `{placeholder}` parity across all 6 locales**.

---

## Where Translations Live

### 1. Desktop React UI (`electron-src/renderer/src/i18n/`)

Translations are split into focused per-namespace JSON files instead of monolithic locale files:

```text
electron-src/renderer/src/i18n/
├── index.ts          # I18nProvider, useTranslation, useNamespace, useLocale, intlLocale, hasTranslation, t
├── catalog.ts        # Eager import.meta.glob loader + O(1) flattened lookup maps
├── en.ts             # Static English namespace imports for TypeScript TranslationKey & NamespaceKey<N>
├── i18n.test.tsx     # Parity, placeholder, bundle freshness, and runtime IPC sync tests
└── locales/
    ├── en/           # 30 namespace JSON files (app.json, cardReview.json, home.json, mining.json, ...)
    ├── ja/
    ├── ukr/
    ├── zh/
    ├── ko/
    └── es/
```

When adding a **new key** to an existing namespace:
1. Add the key to `electron-src/renderer/src/i18n/locales/en/<namespace>.json`.
2. Add translations for that exact key to `ja`, `ukr`, `zh`, `ko`, and `es` under `locales/<lang>/<namespace>.json`.
3. Run `npm run i18n:check`.

When adding a **new namespace**:
1. Create `locales/<lang>/<namespace>.json` for all 6 locales.
2. Import and export the English file in `electron-src/renderer/src/i18n/en.ts` so `TranslationKey` and `useNamespace("<namespace>")` pick it up automatically.

### 2. Mining Field Labels (`resources/locales/`)

`miningFieldLabels.ts` loads `resources/locales/{en_us,ja_jp,ukr_ua,zh_cn,ko_kr,es_es}.json` (with `en_us.json` fallback) for mining configuration field labels and tooltips. Keep all 6 files in parity.

### 3. Native Tauri Trays & Menus (`src-tauri/locales/` + `src-tauri/src/i18n.rs`)

Tray menu items, overlay tray menus, tray tooltips, update labels, and macOS app menus are embedded at compile time from `src-tauri/locales/{en,ja,ukr,zh,ko,es}.json`.

Changing the locale via `settings.saveSettings` broadcasts `settings.localeChanged` to all open desktop and overlay windows and refreshes both native trays and the macOS menu bar immediately.

### 4. GSM Overlay (`GSM_Overlay/locales/` + `GSM_Overlay/i18n.js`)

Overlay Settings, Quick Actions, Live Stats Widget, VN Guide HUD, Offset Helper, Startup Notification, and recommendation dialogs use `GSM_Overlay/i18n.js` backed by `GSM_Overlay/locales/{en,ja,ukr,zh,ko,es}.json`.

After editing any file in `GSM_Overlay/locales/*.json`, regenerate the synchronous script bundle (required for strict-CSP windows like `vn_guide_hud.html`):

```bash
npm run sync:overlay-i18n
```

`npm run build` and `npm run dev:prepare` run this automatically.

---

## Key Naming Conventions

- **Dot paths**: `namespace.section.key` (e.g. `settings.desktop.iconStyle`)
- **Headings**: `*.title`
- **Labels**: descriptive name matching the UI element (e.g. `agentPath`, `scanRate`)
- **Buttons**: action verb or short label (e.g. `browse`, `download`, `refresh`)
- **Tooltips**: `*.tooltips.keyName` — stored as i18n key references in code, translated at render time
- **Status messages**: `*.status.eventName` (e.g. `launcher.status.savedScene`)

## Interpolation

Use `{variableName}` placeholders in locale strings:

```json
"savedScene": "Saved automation for scene: {scene}"
```

```tsx
t("launcher.status.savedScene", { scene: configuredScene.name })
```

Placeholder names must match `en` across every locale (enforced by `npm run i18n:check`).

## Code Patterns

### Inside React Components

```tsx
import { useTranslation } from "../../i18n";

function MyComponent() {
  const t = useTranslation();
  return <h1>{t("home.title")}</h1>;
}
```

### Namespace-Scoped Translator (Strict Compile-Time Keys)

```tsx
import { useNamespace } from "../../i18n";

function CardDialog() {
  const t = useNamespace("cardReview");
  return <h1>{t("confirmTitle")}</h1>;
}
```

### Date & Number Formatting (`intlLocale`)

Always convert GSM's locale code with `intlLocale(locale)` before calling `Intl` APIs or `.toLocaleString()` / `.toLocaleTimeString()` so `"ukr"` maps to the valid BCP-47 tag `"uk"`:

```tsx
import { intlLocale, useLocale } from "../../i18n";

const [locale] = useLocale();
const formatted = count.toLocaleString(intlLocale(locale));
```

### Module-Scope Constants with `labelKey`

When options or metadata live outside a component, store key strings and translate at render time:

```tsx
const TABS = [
  { id: "home", labelKey: "app.tabs.home" },
  { id: "settings", labelKey: "app.tabs.settings" },
];

// In render:
{TABS.map((tab) => <span key={tab.id}>{t(tab.labelKey)}</span>)}
```

### Checking Key Existence (`hasTranslation`)

Use `hasTranslation(key)` instead of `t(key) !== key` when probing optional dynamic keys.

### GSM Overlay HTML & JS

In HTML files, keep the English text as default fallback and attach `data-i18n`, `data-i18n-lead` (replaces only the leading text node without clobbering child controls/badges), `data-i18n-html`, `data-i18n-placeholder`, `data-i18n-title`, or `data-i18n-aria-label`.

In overlay JS files, call `window.GSMOverlayI18n.t(key, vars, englishFallback)` and subscribe to `window.GSMOverlayI18n.onChange(...)` to refresh dynamic views on live language changes.

---

## Verification

Run the dedicated localization check and test suites after editing any locale files:

```bash
npm run i18n:check
npm run test:ts
npm run test:desktop
npm run build
```
