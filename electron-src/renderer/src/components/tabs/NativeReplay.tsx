import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc } from "../../lib/ipc";
import { retainEqual, startVisiblePolling } from "../../lib/visiblePolling";
import type { ObsScene } from "../../types/models";
import { WorkspaceIcon } from "../Workspace";
import { NativeCapturePreview } from "./NativeCapturePreview";

interface Preference { active: boolean; enabled: boolean }
interface ReplayState {
  running: boolean;
  seconds?: number;
  error?: string;
}

export function NativeReplaySetting({ active, children }: {
  active: boolean;
  children?: (preference: Preference) => ReactNode;
}) {
  const t = useTranslation();
  const [value, setValue] = useState<Preference>();
  const [busy, setBusy] = useState(false);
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

  async function change(enabled: boolean) {
    ++revision.current;
    setBusy(true);
    setError("");
    try { setValue(await invokeIpc<Preference>("obs.native.setEnabled", enabled)); }
    catch (e) {
      setError(String(e));
      try { setValue(await invokeIpc<Preference>("obs.native.preference")); } catch { /* Keep the last confirmed selection. */ }
    }
    finally { setBusy(false); }
  }

  return <><div className="settings-update-panel">
    <div className="input-group">
      <label htmlFor="native-replay-enabled">{t("nativeReplay.optIn")}</label>
      <input id="native-replay-enabled" type="checkbox" disabled={!value || busy}
        checked={value?.active === true} onChange={e => void change(e.target.checked)} />
    </div>
    <p className="muted">{t("nativeReplay.help")}</p>
    {busy && <p role="status">{t("nativeReplay.switching")}</p>}
    {error && <p role="alert">{error}</p>}
  </div>
    {value && children?.(value)}
  </>;
}

export function NativeReplayStatus({ active, game }: { active: boolean; game: ObsScene | null }) {
  const t = useTranslation();
  const [state, setState] = useState<ReplayState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [saved, setSaved] = useState("");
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

  async function run(op: "start" | "stop" | "save") {
    setBusy(true);
    setError("");
    setSaved("");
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

  const running = state?.running === true;
  const toggleLabel = t(running ? "nativeReplay.stop" : "nativeReplay.start");
  const message = error || pollError || state?.error;
  return <section className="home-replay-status" aria-label={t("nativeReplay.title")}>
    <div className={`home-status-pill home-status-pill--${message ? "warning" : running ? "ok" : "neutral"}`}>
      <span className="home-status-pill__dot" aria-hidden="true" />
      <span className="home-status-pill__copy">
        <span className="home-status-pill__label">{t("nativeReplay.title")}</span>
        {state && <span className="home-status-pill__text">
          {t(running ? "nativeReplay.buffered" : "nativeReplay.stopped", { seconds: Math.floor(state.seconds ?? 0) })}
        </span>}
      </span>
      <div className="home-replay-actions">
        <button type="button" className="home-icon-btn" aria-label={toggleLabel} data-tip={toggleLabel}
          disabled={busy || !state || (!running && !game)} onClick={() => void run(running ? "stop" : "start")}>
          <WorkspaceIcon name={running ? "stop" : "play"} />
        </button>
        <button type="button" className="home-icon-btn" aria-label={t("nativeReplay.save")} data-tip={t("nativeReplay.save")}
          disabled={busy || !running} onClick={() => void run("save")}>
          <WorkspaceIcon name="save" />
        </button>
        <button type="button" className="home-icon-btn" aria-label={t("nativeReplay.preview")} data-tip={t("nativeReplay.preview")}
          disabled={!game} aria-haspopup="dialog" onClick={() => setPreviewOpen(true)}>
          <WorkspaceIcon name="preview" />
        </button>
      </div>
    </div>
    {saved && <p role="status">{t("nativeReplay.saved", {path: saved})}</p>}
    {message && <p role="alert">{message}</p>}
    {active && game && previewOpen && <NativeCapturePreview game={game.id} name={game.name}
      running={running} onClose={() => setPreviewOpen(false)} />}
  </section>;
}
