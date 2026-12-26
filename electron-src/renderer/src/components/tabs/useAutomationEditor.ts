import { useEffect, useMemo, useSyncExternalStore } from "react";

type EditorStatus = "loading" | "ready" | "saving" | "saved" | "loadFailed" | "saveFailed";

interface AutomationSource<T> {
  load: () => Promise<T>;
  write: (changes: Partial<T>) => Promise<{ success: boolean }>;
}

interface Snapshot<T> {
  value: T | null;
  status: EditorStatus;
}

// Each game and the shared preferences have separate queues. A late IPC reply
// can only update the editor that issued it, even after another game opens.
function createEditor<T extends object>(source: AutomationSource<T> | null) {
  let snapshot: Snapshot<T> = { value: null, status: "loading" };
  const listeners = new Set<() => void>();
  let revision = 0;
  let pending: Partial<T> | null = null;
  let writing = false;

  function publish(change: Partial<Snapshot<T>>) {
    snapshot = { ...snapshot, ...change };
    for (const listener of listeners) listener();
  }

  async function load() {
    if (!source || writing || pending) return;
    const request = ++revision;
    publish({ value: null, status: "loading" });
    try {
      const value = await source.load();
      if (request === revision) publish({ value, status: "ready" });
    } catch {
      if (request === revision) publish({ status: "loadFailed" });
    }
  }

  async function flush() {
    if (!source || writing) return;
    writing = true;
    try {
      publish({ status: "saving" });
      while (pending) {
        const patch = pending;
        pending = null;
        try {
          const result = await source.write(patch);
          if (!result?.success) throw new Error("Automation settings were not saved");
        } catch {
          pending = Object.assign({}, patch, pending);
          publish({ status: "saveFailed" });
          return;
        }
      }
      publish({ status: "saved" });
    } finally {
      writing = false;
    }
  }

  function edit(changes: Partial<T>) {
    if (!snapshot.value) return;
    publish({
      value: { ...snapshot.value, ...changes },
      status: snapshot.status === "saved" ? "ready" : snapshot.status
    });
  }

  function save(changes: Partial<T>) {
    if (!snapshot.value) return;
    edit(changes);
    pending = { ...pending, ...changes };
    void flush();
  }

  return {
    load, edit, save,
    retry: () => { void (pending ? flush() : load()); },
    read: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function useAutomationEditor<T extends object>(active: boolean, source: AutomationSource<T> | null) {
  const editor = useMemo(() => createEditor(source), [source]);
  const snapshot = useSyncExternalStore(editor.subscribe, editor.read);
  useEffect(() => { if (active) void editor.load(); }, [active, editor]);
  return { ...snapshot, edit: editor.edit, save: editor.save, retry: editor.retry };
}
