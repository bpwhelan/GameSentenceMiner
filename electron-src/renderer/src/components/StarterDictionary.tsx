import { useCallback, useEffect, useRef, useState } from "react";
import type { DictionarySetupStatus } from "../../../shared/onboarding";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import { retainEqual, startVisiblePolling } from "../lib/visiblePolling";

interface Props {
  active: boolean;
  onDictionary?: () => void;
}

// Offer the same starter dictionary during first run and in Dictionary.
// An install request only starts a transfer. Readiness comes from the reader.
export function StarterDictionary({ active, onDictionary }: Props) {
  const t = useTranslation();
  const [state, setState] = useState<DictionarySetupStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const revision = useRef(0);

  const fetchStatus = useCallback(async (action: "status" | "install") => {
    const request = ++revision.current;
    if (action === "install") setSending(true);
    try {
      const result = await invokeIpc<DictionarySetupStatus>("settings.onboarding.dictionary", { action });
      if (revision.current !== request) return;
      if (!Array.isArray(result?.installed)) throw new Error("No dictionary status");
      setState(before => retainEqual(before, result));
      setFailed(false);
    } catch {
      if (revision.current === request) setFailed(true);
    } finally {
      if (action === "install") setSending(false);
    }
  }, []);

  const importing = Boolean(state?.busy || state?.restarting);
  useEffect(() => {
    if (!active || sending) return;
    const refresh = () => { void fetchStatus("status"); };
    const stop = importing ? startVisiblePolling(refresh, 2000, "refresh", false) : undefined;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      ++revision.current;
      stop?.();
      window.removeEventListener("focus", refresh);
    };
  }, [active, sending, importing, fetchStatus]);

  const installed = state?.installed ?? [];
  const recommended = state?.recommended;
  const ready = Boolean(installed.length);
  const busy = sending || state?.busy || state?.restarting;
  const warning = failed || state?.error || state?.stage === "failed";
  return (
    <div className="starter-dictionary" aria-busy={!!busy}>
      <div className="starter-dictionary-copy">
        <strong>{t("onboarding.dictionaryTitle")}</strong>
        {warning ? <p role="alert" className="quick-setup-error">{t("onboarding.dictionaryError")}</p> : (
          <p role="status">{!state ? t("onboarding.loading") : busy ? t("onboarding.installing") :
            ready ? t("onboarding.dictionaryReady", { name: installed.join(", ") }) :
            t(recommended ? "onboarding.dictionaryHint" : "onboarding.manualDictionary")}</p>
        )}
      </div>
      {recommended && !state?.recommendedInstalled && !installed.includes(recommended.name) && (
        <button type="button" className="ws-primary" disabled={!active || busy} onClick={() => void fetchStatus("install")}>
          {t("onboarding.installDictionary", { name: recommended.name })}
        </button>
      )}
      {recommended?.homepage && !onDictionary && <button type="button" onClick={() => {
        void invokeIpc<{ success: boolean }>("open-external", recommended.homepage)
          .then(result => { if (result?.success === false) setFailed(true); })
          .catch(() => setFailed(true));
      }}>{t("onboarding.dictionarySource")}</button>}
      {onDictionary && <button type="button" onClick={onDictionary}>{t("onboarding.dictionarySettings")}</button>}
      {failed && <button type="button" disabled={sending} onClick={() => void fetchStatus("status")}>{t("onboarding.retry")}</button>}
    </div>
  );
}
