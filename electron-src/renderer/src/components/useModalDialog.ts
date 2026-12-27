import { useLayoutEffect, useRef, type RefObject } from "react";

/** A conditionally mounted dialog. Let the browser contain focus and restore it on close. */
export function useModalDialog(initialFocus?: RefObject<HTMLElement | null>) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    initialFocus?.current?.focus();
    return () => dialog.close();
  }, [initialFocus]);
  return ref;
}
