import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc } from "../../lib/ipc";
import { startVisiblePolling } from "../../lib/visiblePolling";
import { NativeCapturePreview } from "./NativeCapturePreview";

interface Preference { active: boolean; enabled: boolean }
interface ReplayState {
  game?: string;
  windowMatch?: {
    kind: string;
    title?: string;
    app?: string;
    window_class?: string;
    priority: "title" | "executable" | "class";
  } | null;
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

export function NativeReplayPanel({ active, gameId, gameName }: {active: boolean; gameId: string; gameName: string}) {
  const t = useTranslation();
  const [state, setState] = useState<ReplayState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  useEffect(() => {
    setError("");
    setSaved("");
    if (!active) return;
    return startVisiblePolling(async () => {
      try { setState(await invokeIpc<ReplayState>("obs.native.state")); }
      catch (e) { setError(String(e)); }
    }, 1000);
  }, [active, gameId]);

  async function run(op: "start" | "stop" | "save") {
    setBusy(true);
    setError("");
    setSaved("");
    try {
      if (op === "save") {
        const result = await invokeIpc<{savedReplayPath: string}>("obs.native.save");
        setSaved(result.savedReplayPath);
      } else {
        setState(await invokeIpc<ReplayState>(`obs.native.${op}`, {game: gameId}));
      }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  async function setMatchPriority(priority: string) {
    setBusy(true);
    setError("");
    try {
      setState(await invokeIpc<ReplayState>("obs.native.setMatchPriority", {game: gameId, priority}));
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  const match = state?.game === gameId ? state.windowMatch : null;
  return <section aria-label={t("nativeReplay.title")}>
    {match?.kind === "window" && <div className="input-group">
      <label htmlFor="native-window-match">{t("nativeReplay.matchPriority")}</label>
      <select id="native-window-match" className="home-select" value={match.priority}
        disabled={busy || (!match.app && !match.window_class)} onChange={e => void setMatchPriority(e.target.value)}>
        {match.title && <option value="title">{t("nativeReplay.matchTitle")}</option>}
        {match.app && <option value="executable">{t("nativeReplay.matchExecutable")}</option>}
        {match.window_class && <option value="class">{t("nativeReplay.matchClass")}</option>}
      </select>
    </div>}
    <p>{t(state?.running ? "nativeReplay.buffered" : "nativeReplay.stopped", {seconds: Math.floor(state?.seconds ?? 0)})}</p>
    <div className="input-group wrap">
      <button type="button" className="ws-primary" disabled={busy || state?.running} onClick={() => void run("start")}>{t("nativeReplay.start")}</button>
      <button type="button" disabled={busy || !state?.running} onClick={() => void run("stop")}>{t("nativeReplay.stop")}</button>
      <button type="button" disabled={busy || !state?.running} onClick={() => void run("save")}>{t("nativeReplay.save")}</button>
      <button type="button" aria-haspopup="dialog" onClick={() => setPreviewOpen(true)}>{t("nativeReplay.preview")}</button>
    </div>
    {saved && <p role="status">{t("nativeReplay.saved", {path: saved})}</p>}
    {(error || state?.error) && <p role="alert">{error || state?.error}</p>}
    {active && previewOpen && <NativeCapturePreview game={gameId} name={gameName}
      running={state?.running === true} onClose={() => setPreviewOpen(false)} />}
  </section>;
}
