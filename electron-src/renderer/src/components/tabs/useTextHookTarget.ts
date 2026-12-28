import { useCallback, useRef, useState } from "react";
import { invokeIpc } from "../../lib/ipc";
import type { ProcessorOverrides } from "../HookFinder";

export type TextHookEngine = "luna" | "textractor" | "agent";
// Legacy profiles keep their original engine until the user explicitly saves.
export type StoredEngine = TextHookEngine | "mages";

export interface ActiveCapture {
  sceneName: string;
  sceneId: string;
  exeName: string | null;
  windowTitle?: string | null;
  pid?: number | null;
  loadedHookModules?: string[];
  arch?: "x86" | "x64" | null;
  error?: string;
}

export interface SavedProfile {
  sceneId?: string;
  exeName: string;
  engine: StoredEngine;
  autoHook: boolean;
  flushDelayMs?: number;
  adaptiveFlushDelay?: boolean;
  hookId?: string | null;
  hookFunction?: string | null;
  processorOverrides?: ProcessorOverrides | null;
  manualHookCode?: string | null;
  agentScriptPath?: string | null;
  agentDetached?: boolean;
  copyToClipboard?: boolean;
  lastUsed: number;
}

type ProfilePatch = Omit<SavedProfile, "lastUsed">;
type LoadState = "loading" | "ready" | "failed";

function captureKey(capture: ActiveCapture | null) {
  return JSON.stringify([capture?.sceneId ?? "", capture?.exeName?.toLowerCase() ?? ""]);
}

export function sessionMatchesCapture(
  status: { running: false } | { running: true; exeName: string; sceneId?: string },
  capture: ActiveCapture | null,
) {
  if (!status.running) return true;
  if (status.sceneId && status.sceneId !== capture?.sceneId) return false;
  return Boolean(capture?.exeName && capture.exeName.toLowerCase() === status.exeName?.toLowerCase());
}

/** The target and its saved hook are separate desktop reads. A slower poll
 * must never replace a different game's selection or a just-completed edit. */
export function useTextHookTarget(inspectLoadedHooks: boolean) {
  const [capture, setCapture] = useState<ActiveCapture | null>(null);
  const [savedProfile, setSavedProfile] = useState<SavedProfile | null>(null);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const currentKey = useRef("");
  const writing = useRef(false);
  const key = captureKey(capture);

  const refresh = useCallback(async () => {
    const revision = ++request.current;
    try {
      const next = await invokeIpc<ActiveCapture | null>("texthook.getActiveCapture", { inspectLoadedHooks });
      if (revision !== request.current) return;
      const nextKey = captureKey(next);
      if (currentKey.current !== nextKey) {
        currentKey.current = nextKey;
        setSavedProfile(null);
        setLoadState("loading");
      }
      setCapture(next);
      if (writing.current) return;
      const profile = next?.exeName ? await invokeIpc<SavedProfile | null>("texthook.getProfile", {
        exeName: next.exeName, sceneId: next.sceneId,
      }) : null;
      if (revision !== request.current) return;
      setSavedProfile(profile ?? null);
      setLoadState("ready");
    } catch {
      if (revision === request.current) setLoadState("failed");
    }
  }, [inspectLoadedHooks]);

  const isCurrent = useCallback(() => key === currentKey.current, [key]);
  const update = useCallback(async (patch: ProfilePatch | null) => {
    if (writing.current || !isCurrent() || loadState !== "ready") return;
    writing.current = true;
    setSaving(true);
    ++request.current;
    try {
      // A legacy profile can be shared by executable. Delete using the
      // identity returned by getProfile, never an inferred scene ID.
      if (patch) {
        const result = await invokeIpc<{ success: boolean; profile?: SavedProfile }>("texthook.saveProfile", patch);
        if (!isCurrent()) return;
        if (!result?.success || !result.profile) return false;
        setSavedProfile(result.profile);
      } else {
        if (!savedProfile) return;
        const result = await invokeIpc<{ success: boolean }>("texthook.deleteProfile", {
          exeName: savedProfile.exeName, sceneId: savedProfile.sceneId,
        });
        if (!isCurrent()) return;
        if (!result?.success) return false;
        setSavedProfile(null);
      }
      return true;
    } catch {
      if (isCurrent()) return false;
    } finally {
      writing.current = false;
      setSaving(false);
      if (!isCurrent()) void refresh();
    }
  }, [isCurrent, loadState, refresh, savedProfile]);

  return { capture, key, isCurrent, savedProfile, loadState, saving, update, refresh };
}
