import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "../i18n";
import "./CloseBehaviorDialog.css";

export type ClosePromptChoice = "tray" | "quit";

export function CloseBehaviorDialog({
  onSelect,
  onCancel,
}: {
  onSelect: (action: ClosePromptChoice, remember: boolean) => Promise<void> | void;
  onCancel: () => void;
}) {
  const t = useTranslation();
  const titleId = useId();
  const descriptionId = useId();
  const rememberId = useId();
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const [remember, setRemember] = useState(true);
  const [submitting, setSubmitting] = useState<ClosePromptChoice | null>(null);

  useEffect(() => {
    const previousFocus = document.activeElement;
    primaryButtonRef.current?.focus();
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && submitting === null) {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onCancel, submitting]);

  const choose = useCallback(
    async (action: ClosePromptChoice) => {
      if (submitting !== null) {
        return;
      }
      setSubmitting(action);
      try {
        await onSelect(action, remember);
      } catch {
        setSubmitting(null);
      }
    },
    [onSelect, remember, submitting]
  );

  return (
    <div
      className="close-behavior-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && submitting === null) {
          onCancel();
        }
      }}
    >
      <div
        className="close-behavior-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
      >
        <div className="close-behavior-modal__header">
          <h2 id={titleId}>{t("app.closePrompt.title")}</h2>
          <button
            type="button"
            className="close-behavior-modal__dismiss"
            aria-label={t("app.closePrompt.cancel")}
            disabled={submitting !== null}
            onClick={onCancel}
          >
            <svg width="11" height="11" viewBox="0 0 10 10" aria-hidden="true">
              <path
                d="M1.5 1.5l7 7M8.5 1.5l-7 7"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <p id={descriptionId} className="close-behavior-modal__desc">
          {t("app.closePrompt.description")}
        </p>

        <div className="close-behavior-modal__remember-wrap">
          <label className="close-behavior-modal__remember" htmlFor={rememberId}>
            <input
              id={rememberId}
              type="checkbox"
              checked={remember}
              disabled={submitting !== null}
              onChange={(event) => setRemember(event.target.checked)}
            />
            <span>{t("app.closePrompt.remember")}</span>
          </label>
          <p className="close-behavior-modal__hint">{t("app.closePrompt.changeLater")}</p>
        </div>

        <div className="close-behavior-modal__actions">
          <button
            type="button"
            className="close-behavior-btn close-behavior-btn--ghost"
            disabled={submitting !== null}
            onClick={onCancel}
          >
            {t("app.closePrompt.cancel")}
          </button>
          <div className="close-behavior-modal__primary-actions">
            <button
              type="button"
              className="close-behavior-btn close-behavior-btn--exit"
              disabled={submitting !== null}
              onClick={() => void choose("quit")}
            >
              {t("app.closePrompt.exitGsm")}
            </button>
            <button
              ref={primaryButtonRef}
              type="button"
              className="close-behavior-btn close-behavior-btn--primary"
              disabled={submitting !== null}
              onClick={() => void choose("tray")}
            >
              {t("app.closePrompt.minimizeToTray")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
