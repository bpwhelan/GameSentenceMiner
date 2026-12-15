import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invokeIpc, onIpc } from "../lib/ipc";
import { useTranslation } from "../i18n";
import type { ObsScene } from "../types/models";
import type { WindowSceneSwitcherState, WindowSceneSwitcherSuggestion } from "../../../shared/window_scene_switcher";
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

interface SaveRuleResponse {
  success: boolean;
  error?: string;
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
  const t = useTranslation();
  const [state, setState] = useState<WindowSceneSwitcherState | null>(null);
  const [titlePattern, setTitlePattern] = useState("");
  const [literalTitle, setLiteralTitle] = useState("");
  const [ruleEnabled, setRuleEnabled] = useState(false);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadingCaptureSource, setLoadingCaptureSource] = useState(false);
  const dirtyRef = useRef(false);
  const literalEdited = useRef(false);

  const load = useCallback(async (preserveDraft = false) => {
    const next = await invokeIpc<WindowSceneSwitcherState>(
      "scene-switcher.getState",
      scene.id
    );
    setState(next);
    if (!preserveDraft || !dirtyRef.current) {
      setTitlePattern(next.rule?.titlePattern ?? "");
      setRuleEnabled(next.rule?.enabled ?? false);
      dirtyRef.current = false;
    }
  }, [scene.id]);

  useEffect(() => {
    dirtyRef.current = false;
    void load().catch(() => setMessage(t("sceneSwitcher.status.loadFailed")));
    return onIpc("scene-switcher.stateChanged", () => {
      void load(true).catch(() => setMessage(t("sceneSwitcher.status.loadFailed")));
    });
  }, [load, t]);

  useEffect(() => {
    if (window.gsmEnv?.platform !== "win32") return;
    let current = true;
    literalEdited.current = false;
    setLiteralTitle("");
    void invokeIpc<WindowSceneSwitcherSuggestion | null>("scene-switcher.suggestRule", scene.id)
      .then(suggestion => {
        if (current && !literalEdited.current) setLiteralTitle(suggestion?.windowTitle ?? "");
      })
      .catch(() => {});
    return () => { current = false; };
  }, [scene.id]);

  const patternError = useMemo(() => getPatternError(titlePattern), [titlePattern]);
  const hasValidPattern = Boolean(titlePattern.trim()) && !patternError;

  const save = useCallback(async (enabled: boolean, pattern: string) => {
    if (!pattern.trim() || getPatternError(pattern) || saving) return false;
    setSaving(true);
    try {
      const result = await invokeIpc<SaveRuleResponse>("scene-switcher.saveRule", {
        sceneUuid: scene.id,
        sceneName: scene.name,
        titlePattern: pattern,
        enabled,
      });
      if (!result.success) {
        setMessage(result.error ?? t("sceneSwitcher.status.saveFailed"));
        return false;
      }
      dirtyRef.current = false;
      setMessage("");
      await load();
      return true;
    } catch {
      setMessage(t("sceneSwitcher.status.saveFailed"));
      return false;
    } finally {
      setSaving(false);
    }
  }, [load, saving, scene.id, scene.name, t]);

  const savePattern = useCallback(async () => {
    if (!dirtyRef.current || patternError) return;
    if (!titlePattern.trim()) {
      setSaving(true);
      try {
        await invokeIpc("scene-switcher.removeRule", scene.id);
        dirtyRef.current = false;
        setRuleEnabled(false);
        setMessage("");
        await load();
      } catch {
        setMessage(t("sceneSwitcher.status.saveFailed"));
      } finally {
        setSaving(false);
      }
      return;
    }
    await save(ruleEnabled, titlePattern);
  }, [load, patternError, ruleEnabled, save, scene.id, t, titlePattern]);

  const toggleRule = useCallback(async (enabled: boolean) => {
    const previous = ruleEnabled;
    setRuleEnabled(enabled);
    if (!(await save(enabled, titlePattern))) {
      setRuleEnabled(previous);
    }
  }, [ruleEnabled, save, titlePattern]);

  const useCaptureSource = useCallback(async () => {
    if (loadingCaptureSource || saving) return;
    literalEdited.current = true;
    setLoadingCaptureSource(true);
    try {
      const suggested = await invokeIpc<WindowSceneSwitcherSuggestion | null>(
        "scene-switcher.suggestRule",
        scene.id
      );
      if (!suggested?.titlePattern.trim()) {
        setMessage(t("sceneSwitcher.status.noCaptureSource"));
        return;
      }

      dirtyRef.current = true;
      setTitlePattern(suggested.titlePattern.trim());
      setLiteralTitle(suggested.windowTitle);
      setMessage(t("sceneSwitcher.status.sourceLoaded"));
    } catch {
      setMessage(t("sceneSwitcher.status.noCaptureSource"));
    } finally {
      setLoadingCaptureSource(false);
    }
  }, [loadingCaptureSource, saving, scene.id, t]);

  if (window.gsmEnv?.platform !== "win32") {
    return null;
  }

  return (
    <section className="scene-switcher-settings" aria-label={t("sceneSwitcher.title")}>
      <h3>{t("sceneSwitcher.title")}</h3>

      <button
        type="button"
        className="secondary scene-switcher-settings__source-button"
        disabled={saving || loadingCaptureSource}
        onClick={() => void useCaptureSource()}
      >
        {t("sceneSwitcher.useCaptureSource")}
      </button>

      <label className="scene-switcher-settings__toggle" htmlFor={`scene-switcher-rule-${scene.id}`}>
        <input
          id={`scene-switcher-rule-${scene.id}`}
          type="checkbox"
          checked={ruleEnabled}
          disabled={!hasValidPattern || saving || state?.migrationReady === false}
          onChange={(event) => void toggleRule(event.target.checked)}
        />
        <span>{t("sceneSwitcher.ruleEnabled")}</span>
      </label>

      <div className="scene-switcher-settings__field">
        <label htmlFor={`scene-switcher-pattern-${scene.id}`}>
          {t("sceneSwitcher.titlePattern")}
        </label>
        <input
          id={`scene-switcher-pattern-${scene.id}`}
          type="text"
          className="scene-switcher-settings__pattern"
          value={titlePattern}
          placeholder={t("sceneSwitcher.titlePatternPlaceholder")}
          onChange={(event) => {
            dirtyRef.current = true;
            setTitlePattern(event.target.value);
          }}
          onBlur={() => void savePattern()}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          spellCheck={false}
          aria-invalid={Boolean(patternError)}
        />
        {patternError && <span className="scene-switcher-settings__error">{patternError}</span>}
      </div>

      <div className="scene-switcher-settings__field">
        <label htmlFor={`scene-switcher-literal-${scene.id}`}>{t("sceneSwitcher.buildFromText")}</label>
        <input
          id={`scene-switcher-literal-${scene.id}`}
          type="text"
          value={literalTitle}
          placeholder={t("sceneSwitcher.literalPlaceholder")}
          onChange={(event) => {
            literalEdited.current = true;
            setLiteralTitle(event.target.value);
          }}
          spellCheck={false}
        />
        <div className="scene-switcher-settings__helpers">
          {titleMatchHelpers.map(({ labelKey, prefix, suffix }) => (
            <button
              key={labelKey}
              type="button"
              className="secondary"
              disabled={!literalTitle.trim() || saving || loadingCaptureSource}
              onClick={() => {
                const pattern = prefix + escapeRegexCharacters(literalTitle.trim()) + suffix;
                dirtyRef.current = true;
                setTitlePattern(pattern);
                void save(ruleEnabled, pattern);
              }}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </div>

      {!state?.migrationReady && state && (
        <p className="scene-switcher-settings__warning">{t("sceneSwitcher.migrationPending")}</p>
      )}
      {state?.hookError && <p className="scene-switcher-settings__warning">{state.hookError}</p>}
      {message && <p className="scene-switcher-settings__message" aria-live="polite">{message}</p>}
    </section>
  );
}
