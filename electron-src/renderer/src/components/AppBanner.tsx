import { useId, type ReactNode } from "react";

/** Full-width notices below the desktop tabs and at the top of dialogs. */
export function AppBanner({ title, children, actions, tone = "info", role = "status", className = "", label }: {
  title?: string;
  children?: ReactNode;
  actions?: ReactNode;
  tone?: "info" | "warning" | "error";
  role?: "status" | "alert" | "region";
  className?: string;
  label?: string;
}) {
  const titleId = useId();
  return <aside className={`app-banner app-banner--${tone} ${className}`} role={role} aria-label={label} aria-labelledby={title && !label ? titleId : undefined}>
    <div className="app-banner__body">
      {title && <strong id={titleId}>{title}</strong>}
      {children}
    </div>
    {actions && <div className="app-banner__actions">{actions}</div>}
  </aside>;
}
