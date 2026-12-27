import { invokeIpc } from "./ipc";

export interface OcrRunningState {
  isRunning: boolean;
  source?: string;
  mode?: "auto" | "manual" | null;
}

export async function getOcrRunningState(): Promise<OcrRunningState> {
  const state = await invokeIpc<{ isRunning: boolean; source?: string; mode?: string } | null>("ocr.get-running-state");
  // Native starts for one-off scans keep the engine ready in "ss-only" mode.
  const mode = state?.mode;
  return {
    isRunning: Boolean(state?.isRunning),
    source: state?.source,
    mode: mode === "manual" || mode === "ss-only" ? "manual" : mode === "auto" ? "auto" : null,
  };
}
