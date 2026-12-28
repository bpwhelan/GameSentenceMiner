import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  LOCALE_CODES,
  SUPPORTED_LOCALES,
  ensureLocaleLoaded,
  getLocaleCatalog,
  hasMessage,
  intlLocale,
  isLocaleLoaded,
  normalizeLocale,
  resolveMessage,
  type SupportedLocale,
} from "./catalog";
import type {
  NamespaceKey,
  NamespaceTranslateFn,
  TranslateFn,
  TranslationCatalog,
  TranslationKey,
  TranslationKeyInput,
  TranslationNamespace,
  TranslationVars,
} from "./en";

export {
  LOCALE_CODES,
  SUPPORTED_LOCALES,
  ensureLocaleLoaded,
  getLocaleCatalog,
  intlLocale,
  normalizeLocale,
  type NamespaceKey,
  type NamespaceTranslateFn,
  type SupportedLocale,
  type TranslateFn,
  type TranslationCatalog,
  type TranslationKey,
  type TranslationKeyInput,
  type TranslationNamespace,
  type TranslationVars,
};

/**
 * Interpolate `{name}` placeholders in a translated string.
 */
function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (_, k: string) =>
    vars[k] != null ? String(vars[k]) : `{${k}}`,
  );
}

interface I18nContextValue {
  locale: SupportedLocale;
  setLocale: (locale: string) => void;
  t: TranslateFn;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  initialLocale = "en",
  children,
}: {
  initialLocale?: string;
  children: ReactNode;
}) {
  const [locale, setLocaleState] = useState<SupportedLocale>(() =>
    normalizeLocale(initialLocale),
  );
  const [catalogRevision, setCatalogRevision] = useState(0);

  const setLocale = useCallback((next: string) => {
    const normalized = normalizeLocale(next);
    if (LOCALE_CODES.includes(normalized)) {
      setLocaleState(normalized);
    }
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = intlLocale(locale);
    }
    if (isLocaleLoaded(locale)) return;
    let cancelled = false;
    void ensureLocaleLoaded(locale).then(() => {
      if (!cancelled) setCatalogRevision((rev) => rev + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const off = window.ipcRenderer?.on?.("settings.localeChanged", (_event, next) => {
      if (typeof next === "string" && next.trim()) {
        setLocaleState(normalizeLocale(next));
      }
    });
    return () => {
      off?.();
    };
  }, []);

  const tFn: TranslateFn = useCallback(
    (key, vars) => interpolate(resolveMessage(locale, key), vars),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [locale, catalogRevision],
  );

  const value = useMemo(
    () => ({ locale, setLocale, t: tFn }),
    [locale, setLocale, tFn],
  );

  return createElement(I18nContext, { value }, children);
}

/**
 * Translate a key, optionally interpolating variables.
 *
 * ```tsx
 * const t = useTranslation();
 * t("home.status.connected")                        // "Connected"
 * t("home.status.processing", { words: "食べる" })  // "Processing: 食べる"
 * ```
 */
export function useTranslation(): TranslateFn {
  return useContext(I18nContext)?.t ?? fallbackTranslation;
}

// Keep a stable identity for effects in standalone surfaces without a provider.
const fallbackTranslation: TranslateFn = (key, vars) => interpolate(resolveMessage("en", key), vars);

/**
 * Scoped translator hook for a single namespace with strict key type-checking.
 *
 * ```tsx
 * const t = useNamespace("cardReview");
 * t("save") // resolves "cardReview.save"
 * ```
 */
export function useNamespace<N extends TranslationNamespace>(
  namespace: N,
): NamespaceTranslateFn<N> {
  const translate = useTranslation();
  return useCallback(
    (key, vars) => translate(`${namespace}.${key}`, vars),
    [translate, namespace],
  );
}

export function useLocale(): [SupportedLocale, (locale: string) => void] {
  const ctx = useContext(I18nContext);
  if (!ctx) return ["en", () => {}];
  return [ctx.locale, ctx.setLocale];
}

/**
 * Check whether a translation key exists (in the specified locale, or English if omitted).
 */
export function hasTranslation(key: string, locale?: string): boolean {
  return hasMessage(key, locale);
}

/**
 * Standalone translate (outside React tree). Always uses English.
 */
export function t(key: TranslationKeyInput, vars?: TranslationVars): string {
  return interpolate(resolveMessage("en", key), vars);
}
