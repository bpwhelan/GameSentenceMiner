import { useCallback, useEffect, useRef, useState } from "react";
import { invokeIpc, onIpc } from "../lib/ipc";
import { useTranslation } from "../i18n";
import type { ObsScene } from "../types/models";
import type {
  WindowSceneSwitcherRule, WindowSceneSwitcherState, WindowSceneSwitcherSuggestion
} from "../../../shared/window_scene_switcher";
import { escapeRegexCharacters } from "../../../shared/capture_window_policy";

const titleMatchHelpers = [
  { labelKey: "sceneSwitcher.matchAnywhere", prefix: "", suffix: "" },
  { labelKey: "sceneSwitcher.matchExactly", prefix: "^", suffix: "$" },
  { labelKey: "sceneSwitcher.startsWith", prefix: "^", suffix: "" },
  { labelKey: "sceneSwitcher.endsWith", prefix: "", suffix: "$" },
] as const;

interface SceneSwitcherSettingsProps {
  scene: ObsScene;
}

type Match = Pick<WindowSceneSwitcherRule, "titlePattern" | "executableName">;

interface SaveRuleResponse {
  success: boolean;
  error?: string;
  rule?: WindowSceneSwitcherRule;
}

function getPatternError(pattern: string): string | null {
  if (!pattern.trim()) return null;
  try {
    new RegExp(pattern, "i");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function SceneSwitcherSettings({ scene }: SceneSwitcherSettingsProps) {
  if (window.gsmEnv?.platform !== "win32") return null;
  return <WindowRuleEditor key={scene.id} scene={scene} />;
}

function WindowRuleEditor({ scene }: SceneSwitcherSettingsProps) {
  const t = useTranslation();
  const [state, setState] = useState<WindowSceneSwitcherState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [suggestion, setSuggestion] = useState<WindowSceneSwitcherSuggestion | null>();
  const [literal, setLiteral] = useState<string>();
  const [draft, setDraft] = useState<Match | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await invokeIpc<WindowSceneSwitcherState>("scene-switcher.getState", scene.id);
      if (id !== request.current) return;
      setState(next);
      setLoadFailed(!next);
    } catch {
      if (id === request.current) setLoadFailed(true);
    }
  }, [scene.id]);

  useEffect(() => {
    void load();
    const unsubscribe = onIpc("scene-switcher.stateChanged", () => void load());
    return () => {
      request.current++;
      unsubscribe();
    };
  }, [load]);

  const getSuggestion = useCallback(async () => {
    const next = await invokeIpc<WindowSceneSwitcherSuggestion | null>("scene-switcher.suggestRule", scene.id)
      .catch(() => null);
    return next?.titlePattern?.trim() ? next : null;
  }, [scene.id]);

  useEffect(() => {
    let current = true;
    void getSuggestion().then(next => { if (current) setSuggestion(next); });
    return () => { current = false; };
  }, [getSuggestion]);

  const rule = state?.rule;
  const activeMatch = rule ?? suggestion;
  const literalTitle = literal ?? suggestion?.windowTitle ?? "";
  const match = draft ?? rule ?? { titlePattern: "" };
  const patternError = getPatternError(match.titlePattern);
  const canToggle = activeMatch?.titlePattern.trim() && !getPatternError(activeMatch.titlePattern);
  const enabled = rule?.enabled ?? false;
  const busy = saving || loadFailed;

  async function save(next: Match | null, turnOn = enabled) {
    if (!state || busy) return;
    setSaving(true);
    setMessage("");
    setError("");
    try {
      const payload = next && {
        sceneUuid: scene.id,
        sceneName: scene.name,
        titlePattern: next.titlePattern.trim(),
        ...(next.executableName?.trim() && { executableName: next.executableName.trim() }),
        enabled: turnOn,
      };
      const result = payload
        ? await invokeIpc<SaveRuleResponse>("scene-switcher.saveRule", payload)
        : await invokeIpc<SaveRuleResponse>("scene-switcher.removeRule", scene.id);
      if (!result?.success) {
        setError(result?.error || t("sceneSwitcher.status.saveFailed"));
        return;
      }
      // Ignore older reads, including the refresh emitted during this write.
      request.current++;
      const saved = payload && (result.rule ?? { ...payload, source: "manual" as const });
      setState(previous => previous && { ...previous, rule: saved });
      setDraft(null);
      setConfirmRemove(false);
      setMessage(payload ? t("sceneSwitcher.status.saved") : t("sceneSwitcher.status.removed"));
    } catch {
      setError(t("sceneSwitcher.status.saveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function useCaptureSource() {
    setSaving(true);
    const next = await getSuggestion();
    setSuggestion(next);
    if (!next) {
      setSaving(false);
      setMessage("");
      setError(t("sceneSwitcher.status.noCaptureSource"));
      return;
    }
    setLiteral(undefined);
    await save(next);
  }

  function edit(next: Match | null) {
    setMessage("");
    setError("");
    setConfirmRemove(false);
    setDraft(next);
  }

  const titleBuilder = (
    <div className="scene-switcher-settings__field">
      <label htmlFor={`scene-switcher-literal-${scene.id}`}>{t("sceneSwitcher.buildFromText")}</label>
      <input
        id={`scene-switcher-literal-${scene.id}`}
        type="text"
        value={literalTitle}
        disabled={saving}
        placeholder={t("sceneSwitcher.literalPlaceholder")}
        onChange={event => { setLiteral(event.target.value); setMessage(""); }}
        spellCheck={false}
      />
      <div className="scene-switcher-settings__helpers">
        {titleMatchHelpers.map(({ labelKey, prefix, suffix }) => (
          <button
            key={labelKey}
            type="button"
            className="secondary"
            disabled={!literalTitle.trim() || busy}
            onClick={() => {
              const titlePattern = prefix + escapeRegexCharacters(literalTitle.trim()) + suffix;
              void save({ ...match, titlePattern });
            }}
          >
            {t(labelKey)}
          </button>
        ))}
      </div>
    </div>
  );

  const controls = (
    <div className="scene-switcher-settings__editor">
      {canToggle && titleBuilder}
      <div className="scene-switcher-settings__field">
        <label htmlFor={`scene-switcher-pattern-${scene.id}`}>{t("sceneSwitcher.titlePattern")}</label>
        <input
          id={`scene-switcher-pattern-${scene.id}`}
          type="text"
          className="scene-switcher-settings__pattern"
          value={match.titlePattern}
          disabled={saving}
          placeholder={t("sceneSwitcher.titlePatternPlaceholder")}
          onChange={event => edit({ ...match, titlePattern: event.target.value })}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && draft?.titlePattern.trim() && !patternError) {
              void save(draft);
            }
          }}
          spellCheck={false}
          aria-invalid={Boolean(patternError)}
        />
        {patternError && <span className="scene-switcher-settings__error" role="alert">{patternError}</span>}
        <label htmlFor={`scene-switcher-exe-${scene.id}`}>{t("sceneSwitcher.executableName")}</label>
        <input
          id={`scene-switcher-exe-${scene.id}`}
          type="text"
          value={match.executableName ?? ""}
          disabled={saving}
          placeholder={t("sceneSwitcher.executablePlaceholder")}
          onChange={event => edit({ ...match, executableName: event.target.value })}
          spellCheck={false}
        />
      </div>
      <div className="scene-switcher-settings__helpers">
        {draft && <>
          <button type="button" disabled={busy || !draft.titlePattern.trim() || !!patternError}
            onClick={() => void save(draft)}>{t("sceneSwitcher.save")}</button>
          <button type="button" className="secondary" disabled={saving}
            onClick={() => edit(null)}>{t("sceneSwitcherPicker.cancel")}</button>
        </>}
        {!draft && !confirmRemove && <>
          <button type="button" className="secondary" disabled={busy || suggestion === undefined}
            onClick={() => void useCaptureSource()}>{t("sceneSwitcher.useCaptureSource")}</button>
          {rule && <button type="button" className="secondary" disabled={busy}
            onClick={() => setConfirmRemove(true)}>{t("sceneSwitcher.remove")}</button>}
        </>}
        {rule && confirmRemove && <>
          <span>{t("sceneSwitcher.confirmRemove", { game: scene.name })}</span>
          <button type="button" className="secondary" disabled={saving}
            onClick={() => setConfirmRemove(false)}>{t("sceneSwitcherPicker.cancel")}</button>
          <button type="button" className="danger" disabled={busy}
            onClick={() => void save(null)}>{t("sceneSwitcher.remove")}</button>
        </>}
      </div>
    </div>
  );

  return (
    <section className="scene-switcher-settings" aria-label={t("sceneSwitcher.title")}>
      <h3>{t("sceneSwitcher.title")}</h3>
      {loadFailed && (
        <div role="alert" className="scene-switcher-settings__helpers">
          {t("sceneSwitcher.status.loadFailed")}
          <button type="button" className="secondary" onClick={() => void load()}>{t("onboarding.retry")}</button>
        </div>
      )}
      {!loadFailed && !state && <p role="status">{t("onboarding.loading")}</p>}
      {state && <>
        <label className="scene-switcher-settings__toggle" htmlFor={`scene-switcher-rule-${scene.id}`}>
          <input
            id={`scene-switcher-rule-${scene.id}`}
            type="checkbox"
            checked={enabled}
            disabled={!canToggle || busy || !!draft || state.migrationReady === false}
            onChange={event => { if (activeMatch) void save(activeMatch, event.target.checked); }}
          />
          <span>{t("sceneSwitcher.ruleEnabled")}</span>
        </label>
        {state.migrationReady === false && (
          <p className="scene-switcher-settings__warning">{t("sceneSwitcher.migrationPending")}</p>
        )}
        {state.hookError && <p className="scene-switcher-settings__warning">{state.hookError}</p>}
        {draft && <p>{t("sceneSwitcher.pending")}</p>}
        {!rule && suggestion === undefined && <p role="status">{t("onboarding.loading")}</p>}
        {!canToggle && suggestion !== undefined && <>
          <p>{t("sceneSwitcher.needRule")}</p>
          {titleBuilder}
        </>}
        {canToggle && (
          <p className="scene-switcher-settings__match">
            {suggestion && activeMatch?.titlePattern === suggestion.titlePattern
              ? t("sceneSwitcher.window", { title: suggestion.windowTitle })
              : t("sceneSwitcher.custom")}
            {activeMatch?.executableName && <code>{activeMatch.executableName}</code>}
          </p>
        )}
        {(rule || suggestion !== undefined) && (
          <details key={canToggle ? "matched" : "setup"}>
            <summary>{t(canToggle ? "sceneSwitcher.customize" : "sceneSwitcher.advanced")}</summary>
            {controls}
          </details>
        )}
      </>}
      {message && <p role="status" className="scene-switcher-settings__message">{message}</p>}
      {error && <p role="alert" className="scene-switcher-settings__error">{error}</p>}
    </section>
  );
}
