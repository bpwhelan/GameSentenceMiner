import { useEffect, useRef, useState } from "react";
import {
  normalizeGameLaunchOptions,
  type GameLaunchOptions,
  type GameLaunchResult,
  type GameLaunchStatus,
} from "../../../../shared/game_launcher";
import { useTranslation } from "../../i18n";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { retainEqual, startVisiblePolling } from "../../lib/visiblePolling";
import { WorkspaceIcon } from "../Workspace";
import { basenameFromPath, hasConfiguredLaunch } from "./automationHelpers";

const OPTIONS_POLL_MS = 5000;
const STATUS_POLL_MS = 2000;

function sameOptions(a: GameLaunchOptions, b: GameLaunchOptions): boolean {
  return (Object.keys(a) as (keyof GameLaunchOptions)[]).every((key) => a[key] === b[key]);
}

export interface AutomationLaunchEditorProps {
  sceneId: string;
  active: boolean;
  onSaved?: (sceneId: string, options: GameLaunchOptions) => void;
}

export function AutomationLaunchEditor({
  sceneId,
  active,
  onSaved,
}: AutomationLaunchEditorProps) {
  const t = useTranslation();
  const [options, setOptions] = useState(() => normalizeGameLaunchOptions(null));
  const [draft, setDraft] = useState(options);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState<GameLaunchResult | null>(null);
  const dirty = useRef(false);
  const working = useRef(false);
  const generation = useRef(0);
  const refreshStatusRef = useRef<() => Promise<void>>(async () => {});
  const hasEdits = !sameOptions(draft, options);
  const configured = hasConfiguredLaunch(options);

  useEffect(() => {
    const current = ++generation.current;
    dirty.current = false;
    working.current = false;
    setEditing(false);
    setLoading(true);
    setRunning(null);
    setBusy(false);
    setMessage("");
    setError(null);
    if (!active) return;

    const refreshStatus = async () => {
      try {
        const status = await invokeIpc<GameLaunchStatus | null>("game-launcher.getStatus", sceneId);
        if (current === generation.current) {
          const nextRunning = status?.running === true;
          setRunning(nextRunning);
          if (nextRunning) {
            setMessage((prev) => (prev === "gameLauncher.launched" ? "" : prev));
          }
        }
      } catch {
        if (current === generation.current) {
          setRunning((prev) => prev ?? false);
        }
      }
    };
    refreshStatusRef.current = refreshStatus;

    const refresh = async () => {
      if (dirty.current || working.current) return;
      try {
        const next = normalizeGameLaunchOptions(
          await invokeIpc("game-launcher.getOptions", sceneId),
        );
        if (current === generation.current && !dirty.current && !working.current) {
          setOptions((before) => retainEqual(before, next));
          setDraft((before) => retainEqual(before, next));
          setLoading(false);
        }
      } catch {
        if (current === generation.current) {
          setLoading(false);
        }
      }
    };

    const stopOptions = startVisiblePolling(refresh, OPTIONS_POLL_MS);
    const stopStatus = startVisiblePolling(refreshStatus, STATUS_POLL_MS);
    const offChanged = onIpc("game-launcher.changed", () => {
      void refresh();
    });
    return () => {
      ++generation.current;
      refreshStatusRef.current = async () => {};
      stopOptions();
      stopStatus();
      offChanged();
    };
  }, [sceneId, active]);

  const edit = (patch: Partial<GameLaunchOptions>) => {
    const next = { ...draft, ...patch };
    dirty.current = !sameOptions(next, options);
    setDraft(next);
    setMessage("");
    setError(null);
  };

  const perform = async (work: (current: number) => Promise<void>) => {
    if (working.current || !active) return;
    const current = generation.current;
    working.current = true;
    setBusy(true);
    setMessage("");
    setError(null);
    try {
      await work(current);
    } catch (problem) {
      if (current === generation.current) {
        setError({ success: false, code: "failed", error: String(problem) });
      }
    } finally {
      if (current === generation.current) {
        working.current = false;
        setBusy(false);
      }
    }
  };

  const save = async (current: number): Promise<boolean> => {
    const result = await invokeIpc<GameLaunchResult>("game-launcher.save", sceneId, draft);
    if (current !== generation.current) return false;
    if (!result?.success) {
      setError(result ?? { success: false, code: "failed" });
      return false;
    }
    const saved = normalizeGameLaunchOptions(draft);
    dirty.current = false;
    setOptions(saved);
    setDraft(saved);
    setMessage("gameLauncher.saved");
    onSaved?.(sceneId, saved);
    void refreshStatusRef.current();
    return true;
  };

  const launch = () => {
    if (!draft.executablePath.trim() || (draft.mode === "yuzu" && !draft.romPath.trim())) {
      setError(null);
      setEditing(true);
      setMessage(draft.executablePath ? "gameLauncher.chooseRom" : "gameLauncher.chooseExecutable");
      return;
    }
    if (!editing && dirty.current) {
      setEditing(true);
      return;
    }
    void perform(async (current) => {
      if (dirty.current && !(await save(current))) return;
      if (current !== generation.current) return;
      const result = await invokeIpc<GameLaunchResult>("game-launcher.launch", sceneId);
      if (current !== generation.current) return;
      setError(result?.success ? null : result ?? { success: false, code: "failed" });
      setMessage(result?.success ? "gameLauncher.launched" : "");
      if (result?.success) {
        setEditing(false);
        void refreshStatusRef.current();
      }
    });
  };

  const browse = (field: "executablePath" | "launcherPath" | "workingDirectory" | "romPath") =>
    void perform(async (current) => {
      const kind =
        field === "workingDirectory" ? "directory" : field === "romPath" ? "rom" : "executable";
      const selected = await invokeIpc<string | null>("game-launcher.browse", kind);
      if (current === generation.current && selected) {
        edit({ [field]: selected });
      }
    });

  const fieldLabel = (name: "executablePath" | "launcherPath" | "workingDirectory" | "romPath") =>
    t(`gameLauncher.${name === "executablePath" && draft.mode === "yuzu" ? "yuzuPath" : name}`);

  const targetSummary = (() => {
    if (!configured) return t("launcher.hub.launchNotConfigured");
    const exeName = basenameFromPath(options.executablePath) || options.executablePath;
    if (options.mode === "yuzu") {
      const romName = basenameFromPath(options.romPath) || options.romPath;
      return `${exeName} · ${romName}`;
    }
    if (options.launcherPath.trim()) {
      const launcherName = basenameFromPath(options.launcherPath) || options.launcherPath;
      return `${launcherName} → ${exeName}`;
    }
    return exeName;
  })();

  const feedback = error ? (
    <p className="automation-error-text" role="alert">
      {t(`gameLauncher.errors.${error.code ?? "failed"}`, { error: error.error ?? "" })}
    </p>
  ) : message ? (
    <p className="muted" role="status">
      {t(message)}
    </p>
  ) : null;

  const hasAdvancedValues = Boolean(
    draft.arguments.trim() || draft.launcherPath.trim() || draft.workingDirectory.trim(),
  );

  return (
    <div className="automation-launch-editor">
      <div className="automation-launch-summary">
        <div
          className="automation-launch-summary__copy"
          data-tip={options.executablePath || undefined}
          data-tip-if-truncated=".automation-launch-summary__path"
        >
          <strong>{t("gameLauncher.title")}</strong>
          <span className="automation-launch-summary__path">
            {loading ? t("onboarding.loading") : targetSummary}
          </span>
        </div>
        <div className="automation-launch-summary__actions">
          {running === true ? (
            <span className="automation-live-pill">
              <span className="automation-active-dot" aria-hidden="true" />
              {t("launcher.hub.gameRunning")}
            </span>
          ) : (
            <button
              type="button"
              className="ws-primary"
              disabled={loading || busy || !active}
              onClick={launch}
            >
              <WorkspaceIcon name="play" />
              {t(busy ? "gameLauncher.working" : "gameLauncher.launch")}
            </button>
          )}
          <button
            type="button"
            className="secondary"
            aria-expanded={editing}
            disabled={loading || busy || !active}
            onClick={() => setEditing((open) => !open)}
          >
            {t(editing ? "launcher.hub.hideLaunchOptions" : "gameLauncher.options")}
          </button>
        </div>
      </div>

      {!editing && feedback}

      {editing && (
        <form
          className="automation-launch-form"
          onSubmit={(event) => {
            event.preventDefault();
            void perform(async (current) => {
              if (await save(current)) setEditing(false);
            });
          }}
        >
          <fieldset disabled={busy || loading || !active}>
            <div className="automation-field-row">
              <label htmlFor={`auto-launch-mode-${sceneId}`}>{t("gameLauncher.mode")}</label>
              <select
                id={`auto-launch-mode-${sceneId}`}
                value={draft.mode}
                onChange={(event) =>
                  edit({ mode: event.target.value as GameLaunchOptions["mode"] })
                }
              >
                <option value="executable">{t("gameLauncher.modeExecutable")}</option>
                <option value="yuzu">{t("gameLauncher.modeYuzu")}</option>
              </select>
            </div>
            {draft.mode === "yuzu" && <p className="muted">{t("gameLauncher.yuzuHelp")}</p>}

            <div className="automation-field-row">
              <label htmlFor={`auto-launch-exe-${sceneId}`}>{fieldLabel("executablePath")}</label>
              <div className="automation-input-inline">
                <input
                  id={`auto-launch-exe-${sceneId}`}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={draft.executablePath}
                  onChange={(event) => edit({ executablePath: event.target.value })}
                />
                <button
                  type="button"
                  className="secondary"
                  onClick={() => browse("executablePath")}
                >
                  {t("gameLauncher.browse")}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() =>
                    void perform(async (current) => {
                      const detected = await invokeIpc<string | null>(
                        "game-launcher.detect",
                        sceneId,
                      );
                      if (current !== generation.current) return;
                      if (detected) edit({ executablePath: detected });
                      else setMessage("gameLauncher.notDetected");
                    })
                  }
                >
                  {t("gameLauncher.detect")}
                </button>
              </div>
            </div>

            {draft.mode === "yuzu" && (
              <div className="automation-field-row">
                <label htmlFor={`auto-launch-rom-${sceneId}`}>{fieldLabel("romPath")}</label>
                <div className="automation-input-inline">
                  <input
                    id={`auto-launch-rom-${sceneId}`}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.romPath}
                    onChange={(event) => edit({ romPath: event.target.value })}
                  />
                  <button type="button" className="secondary" onClick={() => browse("romPath")}>
                    {t("gameLauncher.browse")}
                  </button>
                </div>
              </div>
            )}

            <p className="muted">{t("gameLauncher.help")}</p>

            <details className="automation-disclosure" open={hasAdvancedValues || undefined}>
              <summary>{t("gameLauncher.advanced")}</summary>
              <div className="automation-disclosure-body">
                <div className="automation-field-row">
                  <label htmlFor={`auto-launch-args-${sceneId}`}>
                    {t(draft.mode === "yuzu" ? "gameLauncher.yuzuArguments" : "gameLauncher.arguments")}
                  </label>
                  <input
                    id={`auto-launch-args-${sceneId}`}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.arguments}
                    onChange={(event) => edit({ arguments: event.target.value })}
                  />
                </div>

                <div className="automation-field-row">
                  <label htmlFor={`auto-launch-dir-${sceneId}`}>{fieldLabel("workingDirectory")}</label>
                  <div className="automation-input-inline">
                    <input
                      id={`auto-launch-dir-${sceneId}`}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t("gameLauncher.gameFolder")}
                      value={draft.workingDirectory}
                      onChange={(event) => edit({ workingDirectory: event.target.value })}
                    />
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => browse("workingDirectory")}
                    >
                      {t("gameLauncher.browse")}
                    </button>
                  </div>
                </div>

                <div className="automation-field-row">
                  <label htmlFor={`auto-launch-custom-${sceneId}`}>{fieldLabel("launcherPath")}</label>
                  <div className="automation-input-inline">
                    <input
                      id={`auto-launch-custom-${sceneId}`}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.launcherPath}
                      onChange={(event) => edit({ launcherPath: event.target.value })}
                    />
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => browse("launcherPath")}
                    >
                      {t("gameLauncher.browse")}
                    </button>
                  </div>
                  <p className="muted">{t("gameLauncher.launcherHelp")}</p>
                </div>

                {draft.launcherPath.trim() && (
                  <div className="automation-field-row">
                    <label htmlFor={`auto-launch-custom-args-${sceneId}`}>
                      {t("gameLauncher.launcherArguments")}
                    </label>
                    <input
                      id={`auto-launch-custom-args-${sceneId}`}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.launcherArguments}
                      onChange={(event) => edit({ launcherArguments: event.target.value })}
                    />
                    <p className="muted">{t("gameLauncher.templateHelp")}</p>
                  </div>
                )}

                <p className="muted">{t("gameLauncher.userLaunchHelp")}</p>
              </div>
            </details>
          </fieldset>

          {feedback}

          <div className="automation-launch-form__footer">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                dirty.current = false;
                setDraft(options);
                setError(null);
                setMessage("");
                setEditing(false);
              }}
            >
              {t("gameLauncher.cancel")}
            </button>
            <button type="submit" className={running === false ? "secondary" : "ws-primary"} disabled={busy || loading || !active}>
              {t("gameLauncher.save")}
            </button>
            {running === false && (
              <button
                type="button"
                className="ws-primary"
                disabled={busy || loading || !active}
                onClick={launch}
              >
                {t(busy ? "gameLauncher.working" : hasEdits ? "gameLauncher.saveAndLaunch" : "gameLauncher.launch")}
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
