import { callable } from "@decky/api";
import { Focusable, GamepadButton, Navigation, Router } from "@decky/ui";
import { useLayoutEffect, useRef } from "react";
import documentHtml from "gsm-reader-document";

export const readerPath = "/gsm-remote/reader";
const snapshot = callable<[], unknown>("snapshot");
const feed = callable<[], unknown>("feed");
const dictionary = callable<[string], unknown>("dictionary");
const mine = callable<[string, number, string, string, number, string, string], unknown>("mine");

interface Session { game: string; initial: ReturnType<typeof capture> }
let session: Session | null = null;
let mounted = false;

async function capture() {
  try { return { value: await snapshot() }; }
  catch (error) { return { error: String(error) }; }
}

export function openReader(game: string) {
  if (mounted && session) { endReader(); return; }
  // Request the latest completed game frame before navigating away from the game.
  session = { game, initial: capture() };
  Navigation.CloseSideMenus();
  Router.Navigate(readerPath);
}

export function endReader() {
  if (!session) return;
  session = null;
  if (mounted) {
    if (Router.MainRunningApp?.appid) Router.NavigateToRunningApp(true);
    else Navigation.NavigateBack();
  }
}

const buttons: Partial<Record<GamepadButton, string>> = {
  [GamepadButton.DIR_UP]: "up", [GamepadButton.DIR_DOWN]: "down",
  [GamepadButton.DIR_LEFT]: "left", [GamepadButton.DIR_RIGHT]: "right",
  [GamepadButton.BUMPER_LEFT]: "previous", [GamepadButton.BUMPER_RIGHT]: "next",
};

export function Reader() {
  const frame = useRef<HTMLIFrameElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const port = useRef<MessagePort | null>(null);
  const opened = useRef(session);
  useLayoutEffect(() => {
    mounted = true;
    // Steam renders this route in a different window from Decky's plugin code.
    const host = frame.current?.ownerDocument.defaultView;
    host?.addEventListener("message", attach);
    return () => {
      mounted = false;
      host?.removeEventListener("message", attach);
      port.current?.close();
      if (session === opened.current) session = null;
    };
  }, []);

  function attach(event: MessageEvent) {
    const active = opened.current;
    if (!active || session !== active || event.source !== frame.current?.contentWindow ||
      event.data !== "gsm-reader-ready" || !event.ports[0]) return;
    port.current?.close();
    const connection = event.ports[0];
    port.current = connection;
    connection.onmessage = async ({ data }) => {
      if (session !== active || port.current !== connection) return;
      const { action, id, args } = data;
      try {
        let value;
        switch (action) {
          case "close": endReader(); return;
          case "focus": surface.current?.focus({ preventScroll: true }); return;
          case "snapshot": value = await snapshot(); break;
          case "feed": value = await feed(); break;
          case "dictionary": value = await dictionary(args.text); break;
          case "mine": value = await mine(args.lineId, args.offset, args.text, args.reader,
            args.index, args.term, args.reading); break;
          default: throw new Error("Unknown reader action");
        }
        connection.postMessage({ id, value });
      } catch (error) { connection.postMessage({ id, error: String(error) }); }
    };
    connection.postMessage({ game: active.game });
    void active.initial.then(result => connection.postMessage({ initial: result }));
    surface.current?.focus({ preventScroll: true });
  }
  function key(event: Event, name: string) {
    event.preventDefault();
    event.stopPropagation();
    port.current?.postMessage({ key: name });
  }
  return <Focusable ref={surface} tabIndex={0} preferredFocus noFocusRing
    style={{ position: "fixed", inset: 0, zIndex: 10000, background: "#101319" }}
    onOKButton={e => key(e, "lookup")} onCancelButton={e => key(e, "back")}
    onSecondaryButton={e => key(e, "feed")} onOptionsButton={e => key(e, "mode")}
    onButtonDown={e => { const action = buttons[e.detail.button]; if (action) key(e, action); }}
    onKeyDown={e => {
      const action = ({ ArrowUp:"up", ArrowDown:"down", ArrowLeft:"left", ArrowRight:"right",
        Enter:"lookup", Escape:"back", x:"feed", y:"mode", "[":"previous", "]":"next" } as Record<string,string>)[e.key];
      if (action) { e.preventDefault(); e.stopPropagation(); port.current?.postMessage({ key: action }); }
    }}>
    <style>{`
      #GamepadUI_Full_Root #header, #Footer {
        visibility: hidden !important;
        pointer-events: none !important;
      }
    `}</style>
    <iframe ref={frame} title="GSM game reader" sandbox="allow-scripts" tabIndex={-1}
      srcDoc={documentHtml} style={{ display: "block", width: "100%", height: "100%", border: 0 }} />
  </Focusable>;
}
