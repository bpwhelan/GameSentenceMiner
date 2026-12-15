import { useEffect, useState } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc } from "../../lib/ipc";

interface Host { address: string | null; port: number }

export function RemoteCaptureSetting({ active }: { active: boolean }) {
  const t = useTranslation();
  const [host, setHost] = useState<Host | null>(null);
  const [forgotten, setForgotten] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!active) return;
    let current = true;
    setForgotten(false);
    setBusy(true);
    void invokeIpc<Host | null>("obs.remote.status")
      .then(value => { if (current) { setHost(value); setError(""); } })
      .catch(e => { if (current) setError(String(e)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [active]);

  async function forget() {
    setBusy(true);
    try {
      setHost(await invokeIpc<Host | null>("obs.remote.forget"));
      setError("");
      setForgotten(true);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  return <div className="settings-update-panel">
    <h3>{t("remoteCapture.title")}</h3>
    <p className="muted">{t("remoteCapture.help")}</p>
    {host && <>
      <p>{t("remoteCapture.pair", {
        address: host.address || t("remoteCapture.lanAddress"), port: host.port,
      })}</p>
      <button type="button" className="btn" disabled={busy} onClick={() => void forget()}>
        {t("remoteCapture.forget")}
      </button>
    </>}
    {forgotten && <p role="status">{t("remoteCapture.forgotten")}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
