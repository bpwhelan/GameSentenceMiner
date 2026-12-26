import { useLayoutEffect, useRef } from "react";

/** A conditionally mounted dialog. Let the browser contain focus and restore it on close. */
export function useModalDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return ref;
}
