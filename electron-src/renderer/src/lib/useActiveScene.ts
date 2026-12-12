import { useEffect, useState } from "react";
import type { ObsScene } from "../types/models";
import { invokeIpc, onIpc } from "./ipc";
import { startVisiblePolling } from "./visiblePolling";

/** Undefined while loading, null when capture has no active scene. */
export function useActiveScene(active: boolean) {
  const [scene, setScene] = useState<ObsScene | null>();

  useEffect(() => {
    let revision = 0;
    const update = (value: unknown) => {
      const next = value as Partial<ObsScene> | null;
      if (typeof next?.id !== "string" || !next.id || typeof next.name !== "string" || !next.name) {
        setScene(null);
        return;
      }
      const { id, name } = next;
      setScene(current => current?.id === id && current.name === name ? current : { id, name });
    };
    const off = onIpc("obs.sceneChanged", (_event, value) => {
      ++revision;
      update(value);
    });
    const poll = async () => {
      const requested = revision;
      const current = await invokeIpc<ObsScene | null>("obs.getActiveScene").catch(() => null);
      if (requested === revision) update(current);
    };
    const stop = active ? startVisiblePolling(poll, 5000) : undefined;

    return () => {
      ++revision;
      off();
      stop?.();
    };
  }, [active]);

  return scene;
}
