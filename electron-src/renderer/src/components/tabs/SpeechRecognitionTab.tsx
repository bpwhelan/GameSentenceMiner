import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { WorkspaceIcon, WorkspaceNavigation } from "../Workspace";
import "./SpeechRecognitionTab.css";

import { useActiveScene } from "../../lib/useActiveScene";
import { intlLocale, useLocale, useTranslation } from "../../i18n";
import { invokeIpc, onIpc } from "../../lib/ipc";
import { originCategory, splitLogOrigin } from "../../lib/logFormat";
import { useBufferedState } from "../../lib/useBufferedState";
import { menuSelection, menuTarget, useContextMenu } from "../ContextMenu";
import { captureActions } from "../DesktopContextMenu";
import { DEBUG_LOG_HISTORY_LIMIT, DEBUG_TEXT_HISTORY_LIMIT } from "../../lib/debugHistory";
import type { ObsScene } from "../../types/models";

interface WindowsSpeechSettings {
  backend: "embedded" | "sapi";
  language: "ja" | "en";
  modelPath: string;
  runtimePath: string;
  licenseFile: string;
}

interface WindowsSpeechSnapshot {
  success: boolean;
  exists: boolean;
  scene: ObsScene;
  settings: WindowsSpeechSettings;
  error?: string;
}

interface CommandResult {
  success: boolean;
  error?: string;
}

type RuntimeState = "idle" | "starting" | "running" | "stopping" | "error";

interface WindowsSpeechStatus {
  state: RuntimeState;
  sceneId: string;
  sceneName: string;
  backend: string;
  language: string;
  error: string;
  reason: string;
}

interface SpeechLogLine {
  id: number;
  level: string;
  message: string;
  timestamp: number;
}

const DEFAULT_SETTINGS: WindowsSpeechSettings = {
  backend: "embedded",
  language: "ja",
  modelPath: "",
  runtimePath: "",
  licenseFile: "",
};

const DEFAULT_STATUS: WindowsSpeechStatus = {
  state: "idle",
  sceneId: "",
  sceneName: "",
  backend: "",
  language: "",
  error: "",
  reason: "",
};

type SpeechView = "capture" | "advanced" | "activity";
const SPEECH_VIEWS = [
  {
    id: "capture",
    labelKey: "speechRecognition.workspace.capture",
  },
  {
    id: "advanced",
    labelKey: "speechRecognition.workspace.advanced",
  },
  {
    id: "activity",
    labelKey: "speechRecognition.workspace.activity",
  },
] as const;

function normalizeStatus(value: unknown): WindowsSpeechStatus {
  if (!value || typeof value !== "object") return DEFAULT_STATUS;
  const payload = value as Partial<WindowsSpeechStatus>;
  const states = new Set<RuntimeState>(["idle", "starting", "running", "stopping", "error"]);
  return {
    state: states.has(payload.state as RuntimeState) ? (payload.state as RuntimeState) : "idle",
    sceneId: String(payload.sceneId ?? ""),
    sceneName: String(payload.sceneName ?? ""),
    backend: String(payload.backend ?? ""),
    language: String(payload.language ?? ""),
    error: String(payload.error ?? ""),
    reason: String(payload.reason ?? ""),
  };
}

export function SpeechRecognitionTab({ active, onChooseGame, onPreviewText }: {
  active: boolean;
  onChooseGame?: () => void;
  onPreviewText?: (text: string) => void;
}) {
  const { menu, showMenu } = useContextMenu(active);
  const t = useTranslation();
  const [locale] = useLocale();
  const timeLocale = intlLocale(locale);
  const [workspaceView, setWorkspaceView] = useState<SpeechView>("capture");
  const transcriptRef = useRef<HTMLDivElement>(null);
  const activeScene = useActiveScene(active);
  const [profile, setProfile] = useState<WindowsSpeechSnapshot | null>(null);
  const [drafts, setDrafts] = useState(() => new Map<string, WindowsSpeechSettings>());
  const draft = activeScene ? drafts.get(activeScene.id) : undefined;
  const savedSettings = activeScene && profile?.scene.id === activeScene.id ? profile.settings : null;
  const settings = draft ?? savedSettings ?? DEFAULT_SETTINGS;
  const [status, setStatus] = useState(DEFAULT_STATUS);
  const [logs, setLogs] = useBufferedState<SpeechLogLine[]>([], active);
  const [busy, setBusy] = useState<"" | "save" | "start" | "stop">("");
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const logIdRef = useRef(0);
  const consoleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setProfile(null);
    setNotice(null);
    if (!active || !activeScene) return;
    let cancelled = false;
    void invokeIpc<WindowsSpeechSnapshot>("speech-recognition.loadScene", { scene: activeScene })
      .then(snapshot => {
        if (cancelled) return;
        if (snapshot.success) setProfile(snapshot);
        else setNotice({ type: "error", text: snapshot.error || t("speechRecognition.loadFailed") });
      })
      .catch(() => {
        if (!cancelled) setNotice({ type: "error", text: t("speechRecognition.loadFailed") });
      });
    return () => { cancelled = true; };
  }, [active, activeScene, t]);

  useEffect(() => {
    const offStatus = onIpc("speech-recognition.status", (_event, payload) => {
      setStatus(normalizeStatus(payload));
    });
    const offLog = onIpc("speech-recognition.log", (_event, payload) => {
      if (!payload || typeof payload !== "object") return;
      const event = payload as { level?: unknown; message?: unknown; timestamp?: unknown };
      if (typeof event.message !== "string") return;
      const line: SpeechLogLine = {
        id: ++logIdRef.current,
        level: String(event.level ?? "info").toLowerCase(),
        message: event.message,
        timestamp: typeof event.timestamp === "number" ? event.timestamp : Date.now(),
      };
      setLogs((current) => [...current, line].slice(-DEBUG_LOG_HISTORY_LIMIT));
    });
    return () => {
      offStatus();
      offLog();
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    void invokeIpc("speech-recognition.getStatus");
  }, [active]);

  useEffect(() => {
    const consoleElement = consoleRef.current;
    if (!consoleElement) return;
    consoleElement.scrollTop = consoleElement.scrollHeight;
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }, [logs, workspaceView, active]);

  const updateSettings = (patch: Partial<WindowsSpeechSettings>) => {
    if (!activeScene) return;
    setDrafts(current => {
      const previous = current.get(activeScene.id) ?? settings;
      return new Map(current).set(activeScene.id, { ...previous, ...patch });
    });
    setNotice(null);
  };

  const markSaved = useCallback((scene: ObsScene, saved: WindowsSpeechSettings) => {
    setProfile(current => current?.scene.id === scene.id ? { ...current, settings: saved } : current);
    setDrafts(current => {
      if (current.get(scene.id) !== saved) return current;
      const next = new Map(current);
      next.delete(scene.id);
      return next;
    });
  }, []);

  const save = useCallback(async () => {
    if (!activeScene || !draft) return;
    setBusy("save");
    try {
      const result = await invokeIpc<CommandResult>("speech-recognition.saveScene", {
        scene: activeScene, settings: draft,
      });
      if (result.success) {
        markSaved(activeScene, draft);
        setNotice({ type: "success", text: t("speechRecognition.savedForScene", { scene: activeScene.name }) });
      } else {
        setNotice({ type: "error", text: result.error || t("speechRecognition.saveFailed") });
      }
    } catch {
      setNotice({ type: "error", text: t("speechRecognition.saveFailed") });
    } finally {
      setBusy("");
    }
  }, [activeScene, draft, markSaved, t]);

  const start = useCallback(async () => {
    if (!activeScene || !savedSettings) return;
    setBusy("start");
    setNotice(null);
    setStatus((current) => ({ ...current, state: "starting", error: "" }));
    try {
      const result = await invokeIpc<CommandResult>("speech-recognition.start", {
        scene: activeScene,
        settings,
      });
      if (!result.success) {
        const message = result.error || t("speechRecognition.startFailed");
        setStatus((current) => ({ ...current, state: "error", error: message }));
        setNotice({ type: "error", text: message });
        return;
      }
      markSaved(activeScene, settings);
    } catch {
      setStatus((current) => ({
        ...current,
        state: "error",
        error: t("speechRecognition.startFailed"),
      }));
      setNotice({ type: "error", text: t("speechRecognition.startFailed") });
    } finally {
      setBusy("");
    }
  }, [activeScene, markSaved, savedSettings, settings, t]);

  const stop = useCallback(async () => {
    setBusy("stop");
    setStatus((current) => ({ ...current, state: "stopping" }));
    try {
      const result = await invokeIpc<CommandResult>("speech-recognition.stop");
      if (!result.success) {
        setNotice({ type: "error", text: result.error || t("speechRecognition.stopFailed") });
      }
    } catch {
      setNotice({ type: "error", text: t("speechRecognition.stopFailed") });
    } finally {
      setBusy("");
    }
  }, [t]);

  const statusLabel = t(`speechRecognition.status.${status.state}`);
  const isRunning = status.state === "running" || status.state === "starting";
  const controlsDisabled = Boolean(busy) || !savedSettings;

  const transcriptLines = useMemo(() => {
    const lines: Array<SpeechLogLine & { text: string; partial: boolean }> = [];
    for (const line of logs) {
      if (line.level !== "result") continue;
      const { rest } = splitLogOrigin(line.message);
      const entry = {
        ...line,
        text: rest.replace(/^\[(?:final|partial)\]\s*/i, ""),
        partial: /^\[partial\]/i.test(rest),
      };
      if (lines[lines.length - 1]?.partial) lines[lines.length - 1] = entry;
      else lines.push(entry);
    }
    return lines.slice(-DEBUG_TEXT_HISTORY_LIMIT);
  }, [logs]);

  if (!active) return null;
  if (activeScene === undefined)
    return (
      <div className="tab-panel active">
        <div className="speech-recognition-loading">{t("speechRecognition.loading")}</div>
      </div>
    );

  return (
    <div className="tab-panel active">
      <div className="gsm-workspace speech-desk">
        {menu}
        <main className="ws-main">
          <header className="ws-page-header speech-session" aria-label={t("speechRecognition.workspace.session")}>
            <div className="speech-game">
              <div
                className={
                  "ws-state " +
                  (isRunning
                    ? "is-running"
                    : status.state === "error"
                      ? "is-error"
                      : status.state === "stopping"
                        ? "is-pending"
                        : "")
                }
                role="status"
              >
                <i aria-hidden="true" />
                {statusLabel}
              </div>
              <h1><strong>{(isRunning ? status.sceneName : "") || activeScene?.name || t("speechRecognition.footer.noScene")}</strong></h1>
              {notice || status.error ? (
                <div className={"ws-notice " + (status.error || notice?.type === "error" ? "is-error" : "")} role="status">
                  {status.error || notice?.text}
                </div>
              ) : activeScene && <p>{t(isRunning ? "speechRecognition.footer.runningHint" : "speechRecognition.footer.idleHint")}</p>}
            </div>
            <div className="ws-header-actions">
              {draft && <>
                <span className="ws-state is-pending">{t("speechRecognition.workspace.unsaved")}</span>
                <button type="button" disabled={controlsDisabled} onClick={() => void save()}>
                  {t(busy === "save" ? "speechRecognition.saving" : "speechRecognition.save")}
                </button>
              </>}
              {isRunning || status.state === "stopping" ? (
                <button
                  type="button"
                  className="danger"
                  disabled={Boolean(busy)}
                  onClick={() => void stop()}
                >
                  <WorkspaceIcon name="stop" />
                  {t("speechRecognition.stop")}
                </button>
              ) : !activeScene && onChooseGame ? (
                <button type="button" className="ws-primary" onClick={onChooseGame}>
                  {t("home.workspace.chooseGame")}
                </button>
              ) : (
                <button
                  type="button"
                  className="ws-primary"
                  disabled={controlsDisabled}
                  onClick={() => void start()}
                >
                  <WorkspaceIcon name="play" />
                  {t("speechRecognition.start")}
                </button>
              )}
            </div>
          </header>
          <div className="ws-section-bar">
            <WorkspaceNavigation
              prefix="speech"
              items={SPEECH_VIEWS.map((view) => ({ id: view.id, label: t(view.labelKey) }))}
              value={workspaceView}
              onChange={setWorkspaceView}
              label={t("speechRecognition.workspace.navigation")}
            />
            <span className="speech-experimental">{t("speechRecognition.experimental")}</span>
          </div>
          <div className="ws-pages">
            <section
              id="speech-view-capture"
              className="ws-view speech-capture-view"
              role="tabpanel"
              aria-labelledby="speech-nav-capture"
              hidden={workspaceView !== "capture"}
              tabIndex={0}
            >
              <div className="speech-engine-bar">
                <div className="speech-engine-fields">
                  <div className="input-group">
                    <label htmlFor="speech-backend">{t("speechRecognition.backend")}</label>
                    <select
                      id="speech-backend"
                      value={settings.backend}
                      disabled={controlsDisabled}
                      onChange={(event) =>
                        updateSettings({
                          backend: event.target.value === "sapi" ? "sapi" : "embedded",
                        })
                      }
                    >
                      <option value="embedded">{t("speechRecognition.backendEmbedded")}</option>
                      <option value="sapi">{t("speechRecognition.backendSapi")}</option>
                    </select>
                  </div>
                  <div className="input-group">
                    <label htmlFor="speech-language">{t("speechRecognition.language")}</label>
                    <select
                      id="speech-language"
                      value={settings.language}
                      disabled={controlsDisabled}
                      onChange={(event) =>
                        updateSettings({ language: event.target.value === "en" ? "en" : "ja" })
                      }
                    >
                      <option value="ja">{t("speechRecognition.languageJapanese")}</option>
                      <option value="en">{t("speechRecognition.languageEnglish")}</option>
                    </select>
                  </div>
                </div>
                {settings.backend === "embedded" ? (
                  <p className="speech-download-note">
                    {t("speechRecognition.engine.downloadHint")}
                  </p>
                ) : null}
              </div>
              <section
                className="speech-transcript-section"
                aria-labelledby="speech-transcript-title"
              >
                <div className="speech-transcript-heading">
                  <h2 id="speech-transcript-title">
                    {t("speechRecognition.workspace.transcript")}
                  </h2>
                  <button
                    type="button"
                    disabled={transcriptLines.length === 0}
                    onClick={() =>
                      setLogs((current) => current.filter((line) => line.level !== "result"))
                    }
                  >
                    {t("speechRecognition.workspace.clearText")}
                  </button>
                </div>
                <div
                  className="speech-transcript"
                  ref={transcriptRef}
                  role="log"
                  aria-live="polite"
                  aria-label={t("speechRecognition.workspace.transcript")}
                  tabIndex={0}
                >
                  {transcriptLines.length ? (
                    transcriptLines.map((line) => (
                      <article
                        key={line.id}
                        className={"speech-transcript-line" + (line.partial ? " is-partial" : "")}
                        onContextMenu={event => showMenu({
                          target: menuTarget(event, transcriptRef.current!), label: t("sentenceExclusions.lineActions"),
                          groups: captureActions(t, { text: line.text, selection: menuSelection(event.currentTarget),
                            copyLabel: t("texthook.output.copyLine"), preview: onPreviewText }),
                        })}
                      >
                        <div>
                          <time>{new Date(line.timestamp).toLocaleTimeString(timeLocale)}</time>
                          {line.partial ? (
                            <span>{t("speechRecognition.workspace.interim")}</span>
                          ) : null}
                        </div>
                        <p>{line.text}</p>
                      </article>
                    ))
                  ) : (
                    <div className="speech-empty">
                      <WorkspaceIcon name="speech" />
                      <p>
                        {t(
                          isRunning
                            ? "speechRecognition.workspace.waiting"
                            : "speechRecognition.workspace.empty",
                        )}
                      </p>
                    </div>
                  )}
                </div>
              </section>
              <p className="speech-forwarding-note">
                {t("speechRecognition.workspace.forwarding")}
              </p>
            </section>
            <section
              id="speech-view-advanced"
              className="ws-view"
              role="tabpanel"
              aria-labelledby="speech-nav-advanced"
              hidden={workspaceView !== "advanced"}
              tabIndex={0}
            >
              <div className="speech-advanced-form">
                <div className="input-group">
                  <label htmlFor="speech-model-path">{t("speechRecognition.modelPath")}</label>
                  <input
                    id="speech-model-path"
                    type="text"
                    value={settings.modelPath}
                    disabled={controlsDisabled}
                    placeholder={t("speechRecognition.automatic")}
                    onChange={(event) => updateSettings({ modelPath: event.target.value })}
                  />
                </div>
                <div className="input-group">
                  <label htmlFor="speech-runtime-path">{t("speechRecognition.runtimePath")}</label>
                  <input
                    id="speech-runtime-path"
                    type="text"
                    value={settings.runtimePath}
                    disabled={controlsDisabled}
                    placeholder={t("speechRecognition.automatic")}
                    onChange={(event) => updateSettings({ runtimePath: event.target.value })}
                  />
                </div>
                <div className="input-group">
                  <label htmlFor="speech-license-path">{t("speechRecognition.licenseFile")}</label>
                  <input
                    id="speech-license-path"
                    type="text"
                    value={settings.licenseFile}
                    disabled={controlsDisabled}
                    placeholder={t("speechRecognition.optional")}
                    onChange={(event) => updateSettings({ licenseFile: event.target.value })}
                  />
                </div>
              </div>
            </section>
            <section
              id="speech-view-activity"
              className="ws-view speech-activity-view"
              role="tabpanel"
              aria-labelledby="speech-nav-activity"
              hidden={workspaceView !== "activity"}
              tabIndex={0}
            >
              <div className="speech-activity-toolbar">
                <span className="ws-state">{statusLabel}</span>
                <button
                  type="button"
                  onClick={() => setLogs([])}
                >
                  {t("speechRecognition.console.clear")}
                </button>
              </div>
              <div
                ref={consoleRef}
                className="speech-recognition-console"
                role="log"
                aria-live="polite"
                aria-label={t("speechRecognition.console.title")}
                tabIndex={0}
              >
                {logs.length === 0 ? (
                  <div className="speech-empty">
                    <p>{t("speechRecognition.console.empty")}</p>
                  </div>
                ) : (
                  logs.map((line) => {
                    const { origin, rest } = splitLogOrigin(line.message);
                    return (
                      <div
                        key={line.id}
                        className={`speech-recognition-log speech-recognition-log--${line.level}`}
                      >
                        <time>{new Date(line.timestamp).toLocaleTimeString(timeLocale)}</time>
                        <span>
                          {origin ? (
                            <>
                              <span className={`log-origin-badge log-origin-badge--${originCategory(origin)}`}>
                                [{origin}]
                              </span>{" "}
                              {rest}
                            </>
                          ) : (
                            line.message
                          )}
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
            </section>
          </div>
        </main>
      </div>
    </div>
  );
}
