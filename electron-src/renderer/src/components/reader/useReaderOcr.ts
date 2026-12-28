import { useCallback, useEffect, useRef, useState } from "react";
import { invokeIpc, onIpc, sendIpc } from "../../lib/ipc";
import { getOcrRunningState } from "../../lib/ocrRunningState";
import type { ObsScene } from "../../types/models";

type Action = "scan" | "auto" | "stop" | "pause" | "resume";
type Phase = "idle" | "starting" | "scanning" | "stopping" | "noText" | "error" | "changed" | "toggling";
type Mode = "auto" | "manual" | "off";
type Result = { event?: string; data?: { text?: unknown; sentence?: unknown; excluded?: boolean } };

// Runtime controls are independent of the per-game startup preferences. In
// particular, drawing an area must not turn a manual scan into continuous OCR.
export function useReaderOcr(sceneId?: string) {
  const [mode, setMode] = useState<Mode>("off");
  const [paused, setPaused] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [sample, setSample] = useState("");
  const [excluded, setExcluded] = useState(false);
  const action = useRef<Action | null>(null);
  const waitingForStart = useRef(false);
  const awaitingSample = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const revision = useRef(0);

  const settle = useCallback((next: Phase) => {
    window.clearTimeout(timer.current);
    action.current = null;
    awaitingSample.current = false;
    waitingForStart.current = false;
    setPhase(next);
  }, []);

  const scan = useCallback(() => {
    window.clearTimeout(timer.current);
    awaitingSample.current = true;
    setPhase("scanning");
    timer.current = window.setTimeout(() => settle("noText"), 15_000);
    sendIpc("ocr.manual-ocr");
  }, [settle]);

  useEffect(() => {
    setSample("");
    setExcluded(false);
    setMode("off");
    setPaused(false);
    settle("idle");
    if (!sceneId) return;
    const current = ++revision.current;
    let receivedEvent = false;
    void getOcrRunningState().then(state => {
      if (current === revision.current && !receivedEvent && !action.current) {
        setMode(state.isRunning ? state.mode ?? "auto" : "off");
        if (state.isRunning) sendIpc("ocr.get-status");
      }
    }).catch(() => { if (current === revision.current && !receivedEvent && !action.current) settle("error"); });

    const listeners = [
      onIpc("ocr-ipc-started", () => {
        receivedEvent = true;
        setPaused(false);
        if (!waitingForStart.current) {
          sendIpc("ocr.get-status");
          return;
        }
        waitingForStart.current = false;
        if (action.current === "scan") {
          setMode("manual");
          scan();
        } else if (action.current === "auto") {
          setMode("auto");
          settle("idle");
        }
      }),
      onIpc("ocr-ipc-stopped", () => {
        receivedEvent = true;
        setMode("off");
        setPaused(false);
        // Changing mode stops the old engine before starting its replacement.
        if (action.current === "stop") settle("idle");
        else if (awaitingSample.current || action.current === "resume" || action.current === "pause") settle("error");
      }),
      onIpc("ocr-ipc-status", (_, value) => {
        receivedEvent = true;
        const status = value as { manual?: boolean; paused?: boolean } | null;
        if (typeof status?.manual === "boolean") setMode(status.manual ? "manual" : "auto");
        if (typeof status?.paused === "boolean") {
          setPaused(status.paused);
          if (action.current === (status.paused ? "pause" : "resume")) settle("idle");
        }
      }),
      onIpc("ocr-ipc-paused", () => {
        setPaused(true);
        if (action.current === "pause") settle("idle");
      }),
      onIpc("ocr-ipc-unpaused", () => {
        setPaused(false);
        if (action.current === "resume") settle("idle");
      }),
      onIpc("ocr-ipc-message", (_, value) => {
        const message = value as Result | null;
        if (message?.event !== "ocr_result" || !awaitingSample.current) return;
        const raw = message.data?.text ?? message.data?.sentence;
        if (typeof raw !== "string" || !raw.trim()) return;
        setSample(raw.trim());
        setExcluded(message.data?.excluded === true);
        settle("idle");
      }),
      onIpc("ocr-ipc-error", () => {
        if (action.current) settle("error");
      }),
    ];
    return () => {
      ++revision.current;
      window.clearTimeout(timer.current);
      action.current = null;
      for (const off of listeners) off();
    };
  }, [sceneId, scan, settle]);

  const run = useCallback(async (request: Action) => {
    if (!sceneId || action.current) return;
    const current = revision.current;
    action.current = request;
    setPhase(request === "stop" ? "stopping" : request === "pause" || request === "resume" ? "toggling" : "starting");
    setSample("");
    setExcluded(false);
    timer.current = window.setTimeout(() => settle("error"), 45_000);
    try {
      const [scene, state] = await Promise.all([
        invokeIpc<ObsScene | null>("obs.getActiveScene"),
        getOcrRunningState(),
      ]);
      if (current !== revision.current || action.current !== request) return;
      if (scene?.id !== sceneId) return settle("changed");
      if (request === "scan") {
        if (state.isRunning) {
          setMode(state.mode ?? "auto");
          scan();
        }
        else {
          waitingForStart.current = true;
          sendIpc("ocr.start-ocr-ss-only");
        }
      } else if (request === "auto") {
        if (state.isRunning && state.mode === "auto") {
          setMode("auto");
          settle("idle");
        } else {
          waitingForStart.current = true;
          sendIpc("ocr.start-ocr");
        }
      } else if (!state.isRunning) {
        setMode("off");
        setPaused(false);
        settle("idle");
      } else {
        sendIpc(request === "stop" ? "ocr.kill-ocr" : "ocr.toggle-pause");
      }
    } catch {
      if (current === revision.current) settle("error");
    }
  }, [sceneId, scan, settle]);

  const busy = phase === "starting" || phase === "scanning" || phase === "stopping" || phase === "toggling";
  return { mode, paused, phase, sample, excluded, busy, run };
}
