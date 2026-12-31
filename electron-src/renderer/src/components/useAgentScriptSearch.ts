import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  buildAgentScriptCandidateList,
  getHighConfidenceAgentScriptCandidate,
  type AgentScriptCandidate,
  type AgentScriptEntry,
  type AgentScriptSearchContext,
} from "../../../shared/agent_scripts";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import type { ObsScene } from "../types/models";

interface ScriptListing {
  scripts?: string[];
  names?: Record<string, string>;
  message?: string;
}

interface SceneResolution extends AgentScriptSearchContext {
  status?: string;
  path?: string;
  reason?: string;
  candidates?: AgentScriptCandidate[];
}

export interface AgentScriptLibrary {
  entries: AgentScriptEntry[];
  recommendation: AgentScriptEntry | null;
  suggestions: AgentScriptEntry[];
  sceneName: string;
}

interface SearchOptions {
  enabled: boolean;
  automatic?: boolean;
  scene?: ObsScene | null;
  processName?: string | null;
  windowTitle?: string | null;
  path?: string;
  onError?: (message: string) => void;
}

/** One snapshot per search. The reader can browse its automatic matches without
 * another download, and a late reply can never open a picker for a different game. */
export function useAgentScriptSearch({
  enabled, automatic = false, scene, processName, windowTitle, path, onError,
}: SearchOptions) {
  const t = useTranslation();
  const sceneId = scene?.id;
  const sceneName = scene?.name ?? "";
  const exe = processName || scene?.windowMatch?.app;
  const sceneTitle = scene?.windowMatch?.title;
  const [library, setLibrary] = useState<AgentScriptLibrary | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const pending = useRef(false);

  useLayoutEffect(() => {
    setLibrary(null);
    setError("");
    setLoading(false);
    setOpen(false);
    pending.current = false;
    return () => { ++revision.current; };
  }, [enabled, sceneId, sceneName, exe, path]);

  const load = useCallback(async (show: boolean) => {
    if (!enabled) return;
    if (pending.current) {
      // A click during automatic matching should open the same results once ready.
      if (show) setOpen(true);
      return;
    }
    const request = ++revision.current;
    pending.current = true;
    setError("");
    setLibrary(null);
    setOpen(show);
    setLoading(true);
    function report(message: string) {
      setError(message);
      onError?.(message);
    }
    try {
      const [listed, resolved] = await Promise.all([
        invokeIpc<ScriptListing>("settings.listAgentScripts", { path, includeNames: true }),
        sceneId ? invokeIpc<SceneResolution>("settings.resolveAgentScriptForScene", {
          scene: { id: sceneId, name: sceneName }, contextOnly: true,
        }).catch(() => null) : null,
      ]);
      if (request !== revision.current) return;
      const entries = buildAgentScriptCandidateList({
        scripts: Array.isArray(listed?.scripts) ? listed.scripts : [],
        names: listed?.names,
        searchContext: {
          sceneName,
          windowTitle: windowTitle || resolved?.windowTitle || sceneTitle,
          processName: exe || resolved?.processName,
          isSwitchTarget: resolved?.isSwitchTarget,
          titleId: resolved?.titleId,
        },
        resolvedCandidates: Array.isArray(resolved?.candidates) ? resolved.candidates : [],
        resolvedPath: resolved?.status === "success" ? resolved.path : null,
        resolvedReason: resolved?.reason,
      });
      if (!entries.length) {
        report(listed?.message || t("texthook.agent.noScripts"));
        return;
      }
      const recommendation = getHighConfidenceAgentScriptCandidate(entries);
      const suggestions = recommendation ? [recommendation]
        : entries.filter(entry => entry.compatible && entry.score <= 0.32).slice(0, 3);
      setLibrary({ sceneName, entries, recommendation, suggestions });
    } catch {
      if (request === revision.current) report(t("captureWizard.agent.searchFailed"));
    } finally {
      if (request === revision.current) {
        pending.current = false;
        setLoading(false);
      }
    }
  }, [enabled, exe, path, sceneId, sceneName, windowTitle, sceneTitle, t, onError]);

  useEffect(() => {
    if (automatic && !library) void load(false);
  }, [automatic, library, load]);

  return {
    library, loading, error,
    dialog: open ? library : null,
    close: () => setOpen(false),
    search: () => {
      if (automatic && library) setOpen(true);
      else void load(true);
    },
  };
}
