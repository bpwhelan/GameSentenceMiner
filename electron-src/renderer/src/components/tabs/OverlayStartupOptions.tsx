import { useEffect, useState } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc } from "../../lib/ipc";
import type { AppSettings } from "../../types/models";
import "./OverlayStartupOptions.css";

type OverlayOptions = Pick<AppSettings, "runOverlayOnStartup" | "runOverlayWithActiveGame">;

// A tab opened during a save should read the committed preferences.
let pendingSave: Promise<{ success: boolean; settings?: Partial<OverlayOptions> }> | undefined;

export function useOverlayStartupOptions(active: boolean) {
  const [options, setOptions] = useState<OverlayOptions | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setOptions(null);
    setError(false);
    async function load() {
      try {
        if (pendingSave) await pendingSave.catch(() => {});
        const saved = await invokeIpc<Partial<OverlayOptions>>("settings.getSettings");
        if (!cancelled) setOptions({
          runOverlayOnStartup: saved.runOverlayOnStartup === true,
          runOverlayWithActiveGame: saved.runOverlayWithActiveGame === true,
        });
      } catch {
        if (!cancelled) setError(true);
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [active, attempt]);

  async function change(patch: OverlayOptions) {
    if (!options || pendingSave) return;
    setSaving(true);
    setError(false);
    try {
      pendingSave = invokeIpc("settings.saveSettings", patch);
      const result = await pendingSave;
      if (!result?.success) throw new Error("Overlay preferences could not be saved");
      setOptions({ ...options, ...patch, ...result.settings });
    } catch {
      setError(true);
    } finally {
      pendingSave = undefined;
      setSaving(false);
    }
  }

  return { options, saving, error, change, retry: () => setAttempt(value => value + 1) };
}

export function OverlayStartupSelect({ id, options, disabled, onChange }: {
  id: string;
  options: OverlayOptions | null;
  disabled?: boolean;
  onChange: (patch: OverlayOptions) => void;
}) {
  const t = useTranslation();
  const mode = options?.runOverlayOnStartup ? "startup" : options?.runOverlayWithActiveGame ? "game" : "manual";
  return (
    <div className="overlay-startup-options">
      <label htmlFor={id} data-tip={t("home.overlay.startModeHint")}>{t("home.overlay.startMode")}</label>
      <select id={id} value={options ? mode : ""} disabled={disabled || !options}
        onChange={event => onChange({
          runOverlayOnStartup: event.target.value === "startup",
          runOverlayWithActiveGame: event.target.value === "game",
        })}>
        {!options && <option value="">{t("home.obs.loading")}</option>}
        <option value="manual">{t("home.overlay.manual")}</option>
        <option value="game">{t("home.overlay.runWithActiveGame")}</option>
        <option value="startup">{t("home.overlay.runOnStartup")}</option>
      </select>
    </div>
  );
}

export function OverlayStartupOptions({ state, prefix }: {
  state: ReturnType<typeof useOverlayStartupOptions>;
  prefix: string;
}) {
  const t = useTranslation();
  return (
    <>
      <OverlayStartupSelect id={prefix + "-overlay-start-mode"} options={state.options}
        disabled={state.saving} onChange={state.change} />
      {state.error && <p role="alert">
        {t("home.overlay.settingsError")}
        {!state.options && <button type="button" className="secondary" onClick={state.retry}>{t("settings.workspace.retry")}</button>}
      </p>}
    </>
  );
}
