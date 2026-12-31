import { Fragment, useCallback, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../i18n";
import { WorkspaceIcon } from "./Workspace";
import "./ContextMenu.css";

export interface MenuTarget<T extends HTMLElement = HTMLElement> {
  anchor: T;
  point?: { x: number; y: number };
}

export interface MenuAction {
  label: string;
  icon: string;
  run: () => unknown;
  failureLabel?: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  opensDialog?: boolean;
  className?: string;
}

export type MenuGroup = Array<MenuAction | false | null | undefined>;

/** Keep native editing, spellcheck, media controls and existing custom menus intact. */
export function handlesOwnMenu(event: MouseEvent | ReactMouseEvent) {
  if (event.defaultPrevented || !(event.target instanceof Element)) return true;
  return !!event.target.closest(
    'textarea, select, input:not([type="checkbox"], [type="radio"], [type="range"], [type="button"]), ' +
    '[contenteditable]:not([contenteditable="false"]), [role="textbox"], audio, video, [role="menu"]',
  );
}

/** Capture the selection before focusing the menu. Ignore selections elsewhere on the page. */
export function menuSelection(element: Element): string {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return "";
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(element)) return "";
  return selection.toString();
}

export function menuTarget<T extends HTMLElement>(event: MouseEvent | ReactMouseEvent, anchor: T): MenuTarget<T> {
  event.preventDefault();
  // Context Menu / Shift+F10 may provide no pointer coordinates.
  const point = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined;
  return { anchor, point };
}

type MenuProps = {
  target: MenuTarget;
  groups: MenuGroup[];
  onClose: () => void;
  label?: string;
  heading?: string;
  id?: string;
  error?: string;
  failureLabel?: string;
  placement?: "right" | "below";
};

/** For menus whose actions are fully determined at the time of the click. */
export function useContextMenu(active = true) {
  type Options = Omit<MenuProps, "onClose">;
  const [current, setCurrent] = useState<{ id: number; options: Options } | null>(null);
  const sequence = useRef(0);
  // A pending action from a previous menu must not disable or dismiss its replacement.
  const showMenu = useCallback((options: Options) => setCurrent({ id: ++sequence.current, options }), []);
  const close = useCallback(() => setCurrent(null), []);
  useLayoutEffect(() => { if (!active) close(); }, [active, close]);
  return { showMenu, menu: active && current && <ContextMenu key={current.id} {...current.options} onClose={close} /> };
}

const enabledItems = 'button[role="menuitem"]:enabled';

export function ContextMenu({
  target, groups, onClose, label, heading, id, error, failureLabel, placement = "below",
}: MenuProps) {
  const t = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const restoringFocus = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const { anchor, point } = target;
  const sections = groups.map(group => group.filter((item): item is MenuAction => !!item))
    .filter(group => group.length);

  useLayoutEffect(() => {
    const menu = ref.current!;
    // A top-layer menu also works inside native dialogs with clipped/scrolling content.
    if (!menu.isConnected) return;
    menu.showPopover?.();
    menu.querySelector<HTMLElement>(enabledItems)?.focus({ preventScroll: true });
    const origin = anchor.getBoundingClientRect();
    const outside = (event: Event) => {
      if (restoringFocus.current) return;
      if (event.target instanceof Node) {
        if (menu.contains(event.target)) return;
        // Ignore background feeds and queued scroll events from bringing the trigger into view.
        if (event.type === "scroll") {
          if (!event.target.contains(anchor)) return;
          const current = anchor.getBoundingClientRect();
          if (current.width && current.height && current.left === origin.left && current.top === origin.top) return;
        }
        if (event.type !== "scroll" && anchor.contains(event.target) && anchor.matches('[aria-haspopup="menu"]')) return;
      }
      onClose();
    };
    const events = ["pointerdown", "focusin", "scroll"] as const;
    for (const name of events) document.addEventListener(name, outside, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      for (const name of events) document.removeEventListener(name, outside, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [anchor, onClose]);

  // Reposition after an async action becomes available, or an error changes the menu size.
  useLayoutEffect(() => {
    if (!anchor.isConnected || anchor.closest("[hidden], [inert]")) {
      onClose();
      return;
    }
    const menu = ref.current!;
    const bounds = menu.getBoundingClientRect();
    const source = anchor.getBoundingClientRect();
    const gap = 8;
    const x = point?.x ?? (placement === "right" ? source.right + gap : source.left);
    const y = point?.y ?? (placement === "right" ? source.top : source.bottom + 4);
    const right = window.innerWidth - gap - bounds.width;
    const bottom = window.innerHeight - gap - bounds.height;
    const above = (point?.y ?? source.top) - bounds.height - 4;
    menu.style.left = Math.max(gap, Math.min(x, right)) + "px";
    menu.style.top = Math.max(gap, y > bottom && above >= gap ? above : Math.min(y, bottom)) + "px";
  });

  function dismiss() {
    if (anchor.isConnected && ref.current?.contains(document.activeElement)) {
      restoringFocus.current = true;
      anchor.focus({ preventScroll: true });
      restoringFocus.current = false;
    }
    onClose();
  }

  async function activate(item: MenuAction) {
    if (busy || item.disabled) return;
    const menu = ref.current;
    try {
      const result = item.run();
      if (result instanceof Promise) {
        setBusy(true);
        setFailure("");
        const response = await result;
        if (response?.success === false) throw new Error();
      }
      if (menu && ref.current === menu) dismiss();
    } catch {
      if (!menu || ref.current !== menu) return;
      setBusy(false);
      setFailure(item.failureLabel || failureLabel || t("reader.actionFailed"));
      menu.querySelector<HTMLElement>(enabledItems)?.focus({ preventScroll: true });
    }
  }

  return createPortal(
    <div ref={ref} id={id} popover="manual" className="gsm-context-menu" role="menu"
      aria-label={label ?? t("app.titlebar.menu")} aria-busy={busy}
      onClick={event => event.stopPropagation()}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          dismiss();
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(enabledItems));
        const index = items.findIndex(item => item === document.activeElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next]?.focus();
      }}>
      {heading && <div className="gsm-context-heading" dir="auto">{heading}</div>}
      {sections.map((group, index) => (
        <Fragment key={index}>
          {index > 0 && <div role="separator" />}
          {group.map(item => (
            <button key={item.label} type="button" role="menuitem" tabIndex={-1}
              className={item.className} data-danger={item.danger || undefined}
              aria-haspopup={item.opensDialog ? "dialog" : undefined}
              disabled={item.disabled} aria-disabled={busy || item.disabled || undefined}
              onPointerMove={event => {
                if (event.pointerType === "mouse" && document.activeElement !== event.currentTarget) {
                  event.currentTarget.focus({ preventScroll: true });
                }
              }}
              onClick={() => void activate(item)}>
              <WorkspaceIcon name={item.icon} />
              <span>{item.label}</span>
              {item.shortcut && <kbd aria-hidden="true">{item.shortcut}</kbd>}
            </button>
          ))}
        </Fragment>
      ))}
      {(failure || error) && <div role="alert">{failure || error}</div>}
    </div>,
    anchor.closest("dialog") ?? document.body,
  );
}
