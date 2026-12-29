import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ObsRuntimeStatus } from "../../../../shared/obs_runtime";
import { useTranslation } from "../../i18n";
import { invokeIpc, onIpc, platformFromEnv } from "../../lib/ipc";
import { retainEqual, startVisiblePolling } from "../../lib/visiblePolling";
import type { ObsScene } from "../../types/models";
import { WorkspaceIcon } from "../Workspace";
import { NativeCapturePreview } from "./NativeCapturePreview";
import { ObsRuntimeProgress } from "./ObsUpdates";

interface Preference { active: boolean; enabled: boolean }
interface ReplayState {
  running: boolean;
  requestingShare?: boolean;
  needsShare?: boolean;
  seconds?: number;
  error?: string;
}

export function NativeReplaySetting({ active, children }: {
  active: boolean;
  children?: (preference: Preference) => ReactNode;
}) {
  const t = useTranslation();
  const isWindows = platformFromEnv() === "win32";
  const toggleId = isWindows ? "obs-capture-enabled" : "native-replay-enabled";
  const [value, setValue] = useState<Preference>();
  const [busy, setBusy] = useState(false);
  const [install, setInstall] = useState<ObsRuntimeStatus>();
  const [error, setError] = useState("");
  const revision = useRef(0);
  useEffect(() => {
    if (!active) return;
    const ticket = ++revision.current;
    void invokeIpc<Preference>("obs.native.preference").then(next => {
      if (ticket === revision.current) { setValue(next); setError(""); }
    }).catch(e => { if (ticket === revision.current) setError(String(e)); });
    return () => { ++revision.current; };
  }, [active]);

  useEffect(() => {
    if (!isWindows || !busy || !value?.active) return;
    return onIpc("obs.runtime.progress", (_event, payload) => {
      const status = payload as ObsRuntimeStatus;
      setInstall(status.phase === "idle" || status.phase === "error" ? undefined : status);
    });
  }, [isWindows, busy, value?.active]);

  async function change(enabled: boolean) {
    ++revision.current;
    setBusy(true);
    setError("");
    try { setValue(await invokeIpc<Preference>("obs.native.setEnabled", enabled)); }
    catch (e) {
      setError(String(e));
      try { setValue(await invokeIpc<Preference>("obs.native.preference")); } catch { /* Keep the last confirmed selection. */ }
    }
    finally { setBusy(false); setInstall(undefined); }
  }

  return <><div className="settings-update-panel">
    <div className="input-group">
      <label htmlFor={toggleId}>{t(isWindows ? "nativeReplay.useObs" : "nativeReplay.optIn")}</label>
      <input id={toggleId} type="checkbox" disabled={!value || busy}
        checked={isWindows ? value?.active === false : value?.active === true}
        onChange={e => void change(isWindows ? !e.target.checked : e.target.checked)} />
    </div>
    <p className="muted">{t(isWindows ? "nativeReplay.windowsHelp" : "nativeReplay.help")}</p>
    {busy && (install ? <ObsRuntimeProgress status={install} /> : <p role="status">{t("nativeReplay.switching")}</p>)}
    {error && <p role="alert">{error}</p>}
  </div>
    {value && children?.(value)}
  </>;
}

const SAVED_NOTICE_MS = 10_000;

export function NativeReplayStatus({ active, game }: { active: boolean; game: ObsScene | null }) {
  const t = useTranslation();
  const platform = platformFromEnv();
  const [state, setState] = useState<ReplayState>();
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [saved, setSaved] = useState("");
  const [savedPaused, setSavedPaused] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const revision = useRef(0);
  useEffect(() => {
    setError("");
    setSaved("");
    if (!active) return;
    const stop = startVisiblePolling(async () => {
      const ticket = revision.current;
      try {
        const next = await invokeIpc<ReplayState>("obs.native.state");
        if (ticket === revision.current) {
          setState((current) => retainEqual(current, next));
          setPollError("");
        }
      } catch (e) {
        if (ticket === revision.current) setPollError(String(e));
      }
    }, 1000);
    return () => { ++revision.current; stop(); };
  }, [active]);

  useEffect(() => {
    setSavedPaused(false);
  }, [saved]);

  useEffect(() => {
    if (!saved || savedPaused || opening) return;
    const timer = window.setTimeout(() => setSaved(""), SAVED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [saved, savedPaused, opening]);

  async function run(op: "start" | "stop" | "save") {
    setBusy(true);
    setError("");
    if (op === "save") setSaved("");
    try {
      if (op === "save") {
        const result = await invokeIpc<{savedReplayPath: string}>("obs.native.save");
        setSaved(result.savedReplayPath);
      } else {
        const next = await invokeIpc<ReplayState>(`obs.native.${op}`, { game: game?.id });
        ++revision.current;
        setState(next);
        setPollError("");
      }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  async function openSaved(op: "openReplay" | "revealReplay") {
    if (!saved) return;
    setOpening(true);
    setError("");
    try {
      await invokeIpc(`obs.native.${op}`, { path: saved });
    } catch (e) {
      setError(String(e));
    } finally {
      setOpening(false);
    }
  }

  const running = state?.running === true;
  const requesting = state?.requestingShare === true;
  const retry = !running && !requesting && state?.needsShare === true;
  const toggleLabel = t(running ? "nativeReplay.stop" : "nativeReplay.start");
  const revealLabel = t(
    platform === "win32"
      ? "nativeReplay.showInExplorer"
      : platform === "darwin"
        ? "nativeReplay.showInFinder"
        : "nativeReplay.showInFolder",
  );
  const message = error || pollError || state?.error;
  return <section className="home-replay-status" aria-label={t("nativeReplay.title")}>
    <div className={`home-status-pill home-status-pill--${message ? "warning" : running ? "ok" : "neutral"}`}>
      <span className="home-status-pill__dot" aria-hidden="true" />
      <span className="home-status-pill__copy">
        <span className="home-status-pill__label">{t("nativeReplay.title")}</span>
        {retry ? <button type="button" className="home-text-btn" disabled={busy || !game}
          onClick={() => void run("start")}>{t("nativeReplay.resumeShare")}</button> :
          state && <span className="home-status-pill__text" role={requesting ? "status" : undefined}>
            {requesting ? t("nativeReplay.requestingShare") :
              t(running ? "nativeReplay.buffered" : "nativeReplay.stopped", { seconds: Math.floor(state.seconds ?? 0) })}
          </span>}
      </span>
      <div className="home-replay-actions">
        {!retry && <button type="button" className="home-icon-btn" aria-label={toggleLabel} data-tip={toggleLabel}
          disabled={busy || requesting || !state || (!running && !game)} onClick={() => void run(running ? "stop" : "start")}>
          <WorkspaceIcon name={running ? "stop" : "play"} />
        </button>}
        <button type="button" className="home-icon-btn" aria-label={t("nativeReplay.save")} data-tip={t("nativeReplay.save")}
          disabled={busy || !running} onClick={() => void run("save")}>
          <WorkspaceIcon name="save" />
        </button>
        <button type="button" className="home-icon-btn" aria-label={t("nativeReplay.preview")} data-tip={t("nativeReplay.preview")}
          disabled={!game || requesting || retry} aria-haspopup="dialog" onClick={() => setPreviewOpen(true)}>
          <WorkspaceIcon name="preview" />
        </button>
      </div>
    </div>
    {saved && <div
      className="home-replay-saved"
      onMouseEnter={() => setSavedPaused(true)}
      onMouseLeave={() => setSavedPaused(false)}
      onFocus={() => setSavedPaused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setSavedPaused(false);
        }
      }}
    >
      <div className="home-replay-saved__header">
        <p role="status">{t("nativeReplay.saved", { path: saved })}</p>
        <button type="button" className="home-icon-btn home-replay-saved__close"
          aria-label={t("reader.dismiss")} onClick={() => setSaved("")}>
          <WorkspaceIcon name="close" />
        </button>
      </div>
      <div className="home-replay-saved__actions">
        <button type="button" className="home-text-btn" disabled={opening}
          onClick={() => void openSaved("openReplay")}>
          <WorkspaceIcon name="play" />
          <span>{t("nativeReplay.openVideo")}</span>
        </button>
        <button type="button" className="home-text-btn" disabled={opening}
          onClick={() => void openSaved("revealReplay")}>
          <WorkspaceIcon name="storage" />
          <span>{revealLabel}</span>
        </button>
      </div>
    </div>}
    {message && <p role="alert">{message}</p>}
    {active && game && previewOpen && <NativeCapturePreview game={game.id} name={game.name}
      running={running} onClose={() => setPreviewOpen(false)} />}
  </section>;
}
