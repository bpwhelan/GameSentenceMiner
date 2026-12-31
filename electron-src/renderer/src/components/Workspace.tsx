import type { KeyboardEvent } from "react";
import "./Workspace.css";

export function WorkspaceIcon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    settings:
      "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm-2-5h4l1 3 3 1 3 3v4l-3 1-1 3-3 3h-4l-1-3-3-1-3-3v-4l3-1 1-3 3-3Z",
    dictionary:
      "M12 5c-3-2-7-2-9-1v15c3-1 6-1 9 1 3-2 6-2 9-1V4c-3-1-6-1-9 1Zm0 0v15",
    general: "M4 4h16v12H4V4Zm4 16h8M12 16v4",
    reader: "M5 3h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-7l-6 4v-4H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM7 8h10M7 12h6",
    ocr: "M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3M3 16v3q0 2 2 2h3m8 0h3q2 0 2-2v-3M8 9V8h8v1m-4-1v8m-2 0h4",
    texthook: "M9 5a2 2 0 1 0 0-.1M11 7v9a5 5 0 0 0 10 0v-5l-3 3M3 10h4m-4 4h4m-4 4h4",
    stats: "M4 3v17h17M9 15v-4m5 4V5m5 10V8",
    overlay: "M3 5h16v11H3zM7 16v4h15V9h-3M7 9h6M7 12h3",
    mining: "M8 4h13v13H8zM5 7H3v13h14v-1m-5-9h5m-2.5-2.5v5",
    "external-sources": "M10 4h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-9M3 12h12m-5-5 5 5-5 5",
    external: "M14 4h6v6m0-6L9 15m2-10H5v14h14v-6",
    close: "m6 6 12 12M18 6 6 18",
    chevron: "m6 9 6 6 6-6",
    add: "M12 5v14M5 12h14",
    layout: "M4 4h16v16H4V4Zm5 0v16M9 10h11",
    notifications: "M9 18h6m-3-15a6 6 0 0 1 6 6v4l2 3H4l2-3V9a6 6 0 0 1 6-6Zm-2 16a2 2 0 0 0 4 0",
    updates: "M20 7v5h-5M4 17v-5h5m-4-4a8 8 0 0 1 13-3l2 2M4 17l2 2a8 8 0 0 0 13-3",
    backups: "M4 6h16v14H4V6Zm2-3h12M9 10h6M12 10v6m-3-3 3 3 3-3",
    storage: "M3 6h7l2 2h9v12H3V6Z",
    speech: "M9 4a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0V4Zm-4 6v1a7 7 0 0 0 14 0v-1M12 18v4m-4 0h8",
    capture: "M4 9v6m4-10v14m4-17v20m4-17v14m4-10v6",
    advanced: "M4 7h10m4 0h2M4 17h2m4 0h10M14 4v6M10 14v6",
    activity: "m5 6 5 5-5 5m8 0h6",
    search: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6",
    arrow: "M4 12h16m-6-6 6 6-6 6",
    play: "m8 4 12 8-12 8V4Z",
    stop: "M6 6h12v12H6z",
    save: "M5 3h12l4 4v14H3V3h2Zm2 0v6h9V3M7 21v-8h10v8",
    preview: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Zm13 0a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z",
    check: "m5 12 4 4L19 6",
    copy: "M8 8h12v13H8ZM4 16H3V3h12v1",
    link: "m10 14 4-4m-5 1-3 3a4 4 0 0 0 6 6l3-3m0-4 3-3a4 4 0 0 0-6-6L9 7",
    translate: "M3 5h12M9 2v3M6 5c0 6 4 9 8 11M12 5c0 6-4 9-9 11m12 5 4-12 4 12m-6-4h4",
    camera: "M3 6h4l2-3h6l2 3h4v15H3V6Zm9 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
    clip: "m13 7-7 7a3 3 0 0 0 4 4l9-9a5 5 0 0 0-7-7L3 11a7 7 0 0 0 10 10l8-8",
    edit: "M4 16 16 4a3 3 0 0 1 4 4L8 20l-5 1 1-5Zm10-10 4 4",
    remove: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
    exclude: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM6 6l12 12",
    bottom: "M12 3v13m-6-6 6 6 6-6M5 21h14",
    theme: "M12 3a9 9 0 1 0 0 18c2 0 2-2 1-3s-1-3 1-3h3c6 0 5-12-5-12Zm-5 9h.1M9 8h.1M13 7h.1M17 10h.1",
    keyboard: "M2 5h20v14H2zM6 9h.1m3 0h.1m3 0h.1m3 0h.1m3 0h.1M6 12h.1m3 0h.1m3 0h.1m3 0h.1m3 0h.1M8 15h8",
  };
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.general} />
    </svg>
  );
}

export interface WorkspaceNavigationItem<T extends string> {
  id: T;
  label: string;
  dirty?: boolean;
}

export function WorkspaceNavigation<T extends string>({
  prefix,
  items,
  value,
  onChange,
  label,
  panelId,
}: {
  prefix: string;
  items: readonly WorkspaceNavigationItem<T>[];
  value: T | null;
  onChange: (value: T) => void;
  label: string;
  panelId?: string;
}) {
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % items.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    onChange(items[next].id);
    document.getElementById(prefix + "-nav-" + items[next].id)?.focus();
  };
  return (
    <nav
      className="ws-tabs"
      role="tablist"
      aria-orientation="horizontal"
      aria-label={label}
    >
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          id={prefix + "-nav-" + item.id}
          aria-selected={value === item.id}
          aria-controls={panelId ?? prefix + "-view-" + item.id}
          tabIndex={value === item.id || (value === null && index === 0) ? 0 : -1}
          onClick={() => onChange(item.id)}
          onKeyDown={(event) => navigate(event, index)}
        >
          <span>{item.label}</span>
          {item.dirty && <span className="ws-tab-dirty" aria-hidden="true" />}
        </button>
      ))}
    </nav>
  );
}
