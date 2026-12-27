import { useCallback, useEffect, useRef, useState } from "react";
import { SUPPORTED_LOCALES, intlLocale, useLocale, useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import { ONBOARDING_VERSION, type OnboardingSnapshot, type OnboardingStep } from "../../../shared/onboarding";
import { StarterDictionary } from "./StarterDictionary";
import "./QuickSetup.css";

const LEARNING_LANGUAGES = ['ja', 'zh', 'ko', 'en', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'uk', 'ar', 'hi', 'tr', 'nl', 'sv', 'fi', 'da', 'no'];

interface Props {
  initial?: OnboardingSnapshot;
  active: boolean;
  onClose: () => void;
  onDictionary: () => void;
}

export function QuickSetup({ initial, active, onClose, onDictionary }: Props) {
  const t = useTranslation();
  const [locale, setLocale] = useLocale();
  const [snapshot, setSnapshot] = useState(initial);
  const [language, setLanguage] = useState(initial?.targetLanguage ?? "ja");
  const [menuLanguage, setMenuLanguage] = useState<string>(locale);
  // Reopening from Settings always takes the user to the language choices.
  // Honor earlier saved steps without requiring users to finish the old tour.
  const [step, setStep] = useState<OnboardingStep>(initial?.progress.step ?? "language");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const container = useRef<HTMLElement>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (initial) return;
    let current = true;
    setError(false);
    void invokeIpc<OnboardingSnapshot>("settings.onboarding.get").then(result => {
      if (!current) return;
      if (!result?.progress) throw new Error("Missing setup preferences");
      setSnapshot(result);
      setLanguage(result.targetLanguage);
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [initial, reload]);

  useEffect(() => { setMenuLanguage(locale); }, [locale]);
  useEffect(() => {
    if (!initial && snapshot && active) container.current?.focus({ preventScroll: true });
  }, [initial, snapshot, active]);

  const run = useCallback(async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try { await action(); } catch { setError(true); }
    finally { pending.current = false; setBusy(false); }
  }, []);

  const progress = async (next: OnboardingStep, status: "active" | "paused" | "completed") => {
    if (!snapshot || snapshot.progress.status === "completed") return;
    const result = await invokeIpc<{ success: boolean }>("settings.onboarding.save", {
      version: ONBOARDING_VERSION, step: next, status,
    });
    if (result?.success !== true) throw new Error("Could not save progress");
  };
  const dismiss = () => run(async () => {
    if (step === "language") await progress(step, "paused");
    else await progress("finish", "completed");
    onClose();
  });
  const apply = () => run(async () => {
    const saved = await invokeIpc<{ success: boolean }>("settings.saveSettings", { locale: menuLanguage });
    if (saved?.success !== true) throw new Error("Could not save interface language");
    setLocale(menuLanguage);
    const result = await invokeIpc<{ success: boolean }>("settings.onboarding.language", language);
    if (result?.success !== true) throw new Error("Could not save learning language");
    await progress("dictionary", "active");
    setStep("dictionary");
    container.current?.focus({ preventScroll: true });
  });

  const languageNames = new Intl.DisplayNames([intlLocale(locale)], { type: "language" });
  return (
    <section ref={container} tabIndex={-1} className="quick-setup" aria-label={t("onboarding.openSetup")}
      aria-busy={busy} hidden={!active}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          void dismiss();
        }
      }}>
      {!snapshot ? (
        error ? <button type="button" onClick={() => setReload(r => r + 1)}>{t("onboarding.retry")}</button>
          : <span role="status">{t("onboarding.loading")}</span>
      ) : step === "language" ? (
        <form className="quick-setup-languages" onSubmit={event => { event.preventDefault(); void apply(); }}>
          <label>
            {t("onboarding.appLanguage")}
            <select id="setup-locale" value={menuLanguage} disabled={busy} onChange={event => setMenuLanguage(event.target.value)}>
              {SUPPORTED_LOCALES.map(item => <option key={item.code} value={item.code}>{item.label}</option>)}
            </select>
          </label>
          <label>
            {t("onboarding.learningLanguage")}
            <select id="setup-language" value={language} disabled={busy} onChange={event => setLanguage(event.target.value)}>
              {[...new Set([...LEARNING_LANGUAGES, language])].map(value => (
                <option key={value} value={value}>{languageNames.of(value) ?? value}</option>
              ))}
            </select>
          </label>
          <button type="submit" className="ws-primary" disabled={busy}>
            {t(busy ? "onboarding.saving" : "onboarding.saveLanguages")}
          </button>
        </form>
      ) : step === "dictionary" ? (
        <StarterDictionary active={active} onDictionary={onDictionary} />
      ) : step === "anki" ? (
        <>
          <span>{t("onboarding.ankiTitle")}</span>
          <button type="button" className="ws-primary" disabled={busy}
            onClick={() => void run(async () => { await invokeIpc("settings.mining.recommendedAnki"); })}>
            {t("onboarding.setUpAnki")}
          </button>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const result = await invokeIpc<{ success: boolean }>("open-external", "https://ankiweb.net/shared/info/2055492159");
            if (result?.success === false) throw new Error("Could not open AnkiConnect");
          })}>{t("onboarding.getAnkiConnect")}</button>
        </>
      ) : (
        <p>{step === "game" ? t("onboarding.tourHome") : step === "capture"
          ? t("onboarding.tourText", { action: t("home.workspace.capture") }) : t("onboarding.tourLookup")}</p>
      )}
      <button type="button" className="quick-setup-dismiss" disabled={busy} onClick={() => void dismiss()}>
        {t(step === "language" ? "onboarding.pause" : "onboarding.done")}
      </button>
      {error && <p className="quick-setup-error" role="alert">{t("onboarding.error")}</p>}
    </section>
  );
}
