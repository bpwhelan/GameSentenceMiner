import { addEventListener, callable, definePlugin, removeEventListener, routerHook, toaster } from "@decky/api";
import { ButtonItem, PanelSection, PanelSectionRow, Router, TextField } from "@decky/ui";
import { useState, useSyncExternalStore } from "react";
import { FaGamepad } from "react-icons/fa";
import { Reader, readerPath, openReader, endReader } from "./Reader";

type Phase = "idle" | "pairing" | "starting" | "sharing" | "error";
interface Status { phase: Phase; shortcut: boolean; address: string; port: number; title: string; game: string; message: string }
const status = callable<[], Status>("status");
const connect = callable<[string, number, string, string, number], Status>("connect");
const stop = callable<[], Status>("stop");
const subscribers = new Set<() => void>();
const pluginName = "GSM Remote";
let current: Status | null = null;
function update(value: Status) {
  if (current && (value.phase !== "sharing" || value.game !== current.game)) endReader();
  current = value;
  subscribers.forEach(listener => listener());
}
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
function Controls({ host }: { host: Status }) {
  const [address, setAddress] = useState(host.address);
  const [port, setPort] = useState(String(host.port));
  const [title, setTitle] = useState(host.title);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const active = ["sharing", "starting", "pairing"].includes(host.phase);
  const app = Router.MainRunningApp;
  async function toggle() {
    setPending(true);
    setError("");
    try {
      if (active) await stop();
      else {
        if (!app?.appid) throw Error("Launch a game in Gaming Mode first.");
        await connect(address.trim(), Number(port), title, app.display_name || "", app.appid);
      }
    } catch (e) { setError(String(e)); }
    finally { setPending(false); }
  }
  return <PanelSection>
    {!active && <>
      <PanelSectionRow><TextField label="Desktop address" placeholder="192.168.1.10" value={address}
        onChange={e => setAddress(e.target.value)} /></PanelSectionRow>
      <PanelSectionRow><TextField label="Port" value={port} mustBeNumeric onChange={e => setPort(e.target.value)} /></PanelSectionRow>
      <PanelSectionRow><TextField label="Game title" placeholder={app?.display_name || "Current Steam game"}
        value={title} onChange={e => setTitle(e.target.value)} /></PanelSectionRow>
    </>}
    {host.phase === "pairing" && <p>Waiting for desktop approval…</p>}
    {host.phase === "starting" && <p>Starting game capture…</p>}
    {host.phase === "sharing" && <p>Sharing {host.game} with {host.address}</p>}
    {(error || host.message) && <p role="alert">{error || host.message}</p>}
    <PanelSectionRow><ButtonItem layout="below" disabled={pending || (!active && !address.trim())} onClick={() => void toggle()}>
      {host.phase === "sharing" ? "Stop sharing" : active ? "Cancel" : "Connect and share"}
    </ButtonItem></PanelSectionRow>
    {host.phase === "sharing" && <PanelSectionRow><ButtonItem layout="below" onClick={() => openReader(host.game)}
      description={host.shortcut ? "Press L4 + R4 together to read the game screen." : undefined}>Open game reader</ButtonItem></PanelSectionRow>}
  </PanelSection>;
}
function Panel() {
  const host = useSyncExternalStore(subscribe, () => current);
  return host ? <Controls host={host} /> : <PanelSection>Loading GSM Remote…</PanelSection>;
}

export default definePlugin(() => {
  routerHook.addRoute(readerPath, Reader);
  let alive = true;
  let received = false;
  const changed = addEventListener<[Status]>("status", value => {
    received = true;
    update(value);
    if (value.phase === "error") toaster.toast({ title: "GSM Remote", body: value.message });
  });
  void status().then(value => { if (alive && !received) update(value); })
    .catch(e => { if (alive) toaster.toast({ title: "GSM Remote", body: String(e) }); });
  const grip = addEventListener("open_reader", () => {
    if (current?.phase === "sharing") openReader(current.game);
  });
  return {
    name: pluginName, titleView: <span>{pluginName}</span>, content: <Panel />, icon: <FaGamepad />,
    onDismount() {
      alive = false;
      removeEventListener("open_reader", grip);
      removeEventListener("status", changed);
      endReader();
      routerHook.removeRoute(readerPath);
      current = null;
    },
  };
});
