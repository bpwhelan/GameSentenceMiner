export const SUPPORTED_LOCALES = [
  { code: "en", label: "English", bcp47: "en" },
  { code: "ja", label: "日本語", bcp47: "ja" },
  { code: "ukr", label: "Українська", bcp47: "uk" },
  { code: "zh", label: "中文", bcp47: "zh" },
  { code: "ko", label: "한국어", bcp47: "ko" },
  { code: "es", label: "Español", bcp47: "es" },
] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]["code"];

export const LOCALE_CODES: readonly SupportedLocale[] = SUPPORTED_LOCALES.map(
  (entry) => entry.code,
);

const LOCALE_SET = new Set<string>(LOCALE_CODES);

const LOCALE_ALIASES: Record<string, SupportedLocale> = {
  en: "en",
  en_us: "en",
  "en-us": "en",
  ja: "ja",
  ja_jp: "ja",
  "ja-jp": "ja",
  jp: "ja",
  uk: "ukr",
  ukr: "ukr",
  uk_ua: "ukr",
  "uk-ua": "ukr",
  ukr_ua: "ukr",
  "ukr-ua": "ukr",
  zh: "zh",
  zh_cn: "zh",
  "zh-cn": "zh",
  ko: "ko",
  ko_kr: "ko",
  "ko-kr": "ko",
  es: "es",
  es_es: "es",
  "es-es": "es",
};

/** Normalize any GSM or BCP-47 locale identifier to a supported locale code. */
export function normalizeLocale(value: unknown): SupportedLocale {
  if (typeof value !== "string") return "en";
  const cleaned = value.trim().toLowerCase();
  if (!cleaned) return "en";
  if (LOCALE_SET.has(cleaned)) return cleaned as SupportedLocale;
  const direct = LOCALE_ALIASES[cleaned];
  if (direct) return direct;
  const prefix = cleaned.split(/[-_]/)[0];
  return LOCALE_ALIASES[prefix] ?? "en";
}

/** Return a valid BCP-47 tag for Intl APIs and HTML lang attributes. */
export function intlLocale(locale: string): string {
  const normalized = normalizeLocale(locale);
  const entry = SUPPORTED_LOCALES.find((item) => item.code === normalized);
  return entry ? entry.bcp47 : "en";
}

type JsonNode = Record<string, unknown>;

const englishNamespaceModules = import.meta.glob<{ default: JsonNode }>("./locales/en/*.json", {
  eager: true,
});

const lazyLocaleGlobs: Record<
  Exclude<SupportedLocale, "en">,
  Record<string, () => Promise<{ default: JsonNode }>>
> = {
  ja: import.meta.glob<{ default: JsonNode }>("./locales/ja/*.json"),
  ukr: import.meta.glob<{ default: JsonNode }>("./locales/ukr/*.json"),
  zh: import.meta.glob<{ default: JsonNode }>("./locales/zh/*.json"),
  ko: import.meta.glob<{ default: JsonNode }>("./locales/ko/*.json"),
  es: import.meta.glob<{ default: JsonNode }>("./locales/es/*.json"),
};

const nestedCatalogs: Record<SupportedLocale, Record<string, JsonNode>> = {
  en: {},
  ja: {},
  ukr: {},
  zh: {},
  ko: {},
  es: {},
};

const flatCatalogs: Record<SupportedLocale, Record<string, string>> = {
  en: {},
  ja: {},
  ukr: {},
  zh: {},
  ko: {},
  es: {},
};

const loadedLocales = new Set<SupportedLocale>(["en"]);
const inflightLocales = new Map<SupportedLocale, Promise<void>>();

function flattenInto(target: Record<string, string>, obj: unknown, prefix: string): void {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
  for (const [key, value] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      target[nextKey] = value;
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenInto(target, value, nextKey);
    }
  }
}

function registerNamespace(locale: SupportedLocale, modulePath: string, data: JsonNode): void {
  const match = modulePath.match(/\/locales\/[^/]+\/([^/]+)\.json$/);
  if (!match) return;
  const [, namespace] = match;
  nestedCatalogs[locale][namespace] = data;
  flattenInto(flatCatalogs[locale], data, namespace);
}

for (const [modulePath, mod] of Object.entries(englishNamespaceModules)) {
  registerNamespace("en", modulePath, mod.default);
}

/** Whether a locale's message catalog has finished loading into memory. */
export function isLocaleLoaded(locale: SupportedLocale): boolean {
  return loadedLocales.has(locale);
}

/** Lazily load a single locale's namespace JSON chunks on demand. */
export function ensureLocaleLoaded(locale: SupportedLocale): Promise<void> {
  if (loadedLocales.has(locale)) return Promise.resolve();
  const existing = inflightLocales.get(locale);
  if (existing) return existing;
  const loaders = lazyLocaleGlobs[locale as Exclude<SupportedLocale, "en">];
  if (!loaders) {
    loadedLocales.add(locale);
    return Promise.resolve();
  }
  const promise = Promise.all(
    Object.entries(loaders).map(async ([modulePath, loader]) => {
      const mod = await loader();
      registerNamespace(locale, modulePath, mod.default);
    }),
  )
    .then(() => {
      loadedLocales.add(locale);
    })
    .finally(() => {
      inflightLocales.delete(locale);
    });
  inflightLocales.set(locale, promise);
  return promise;
}

/** Return the nested namespace catalog for a locale (primarily for inspection/tests). */
export function getLocaleCatalog(locale: SupportedLocale): Record<string, JsonNode> {
  return nestedCatalogs[locale];
}

/** Return the pre-flattened key -> message map for a locale. */
export function getFlatMessages(locale: SupportedLocale): Record<string, string> {
  return flatCatalogs[locale];
}

/** Check whether a translation key exists in the given locale (or English fallback). */
export function hasMessage(key: string, locale?: string): boolean {
  if (locale) {
    const normalized = normalizeLocale(locale);
    return key in flatCatalogs[normalized];
  }
  return key in flatCatalogs.en;
}

/** O(1) dot-path translation lookup with English fallback. */
export function resolveMessage(locale: SupportedLocale, key: string): string {
  const direct = flatCatalogs[locale]?.[key];
  if (direct !== undefined) return direct;
  const fallback = flatCatalogs.en[key];
  if (fallback !== undefined) return fallback;
  return key;
}
