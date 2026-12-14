import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { invokeIpc, onIpc } from "../lib/ipc";
import { AppBanner } from "./AppBanner";

interface TexthookStatusBannerPayload {
  running?: boolean;
  engine?: string;
  pid?: number;
  exeName?: string;
  sessionId?: string;
  lunaAlreadyInjected?: boolean;
  preloadedHookModules?: string[] | null;
}

export interface LunaAlreadyAttachedNoticeProps {
  showOpenTextHook?: boolean;
  onOpenTextHook?: () => void;
}

function normalizeStatus(value: unknown): TexthookStatusBannerPayload | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.running !== "boolean") return null;
  return record as TexthookStatusBannerPayload;
}

export function LunaAlreadyAttachedNotice({
  showOpenTextHook = false,
  onOpenTextHook,
}: LunaAlreadyAttachedNoticeProps) {
  const t = useTranslation();
  const [status, setStatus] = useState<TexthookStatusBannerPayload | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    let revision = 0;

    const applyStatus = (next: TexthookStatusBannerPayload | null) => {
      setStatus(next);
      if (!next?.running || next.engine !== "luna") {
        setDismissedKey(null);
      }
    };

    const off = onIpc("texthook.status", (_event, value) => {
      revision += 1;
      applyStatus(normalizeStatus(value));
    });

    const initialRevision = revision;
    void invokeIpc<unknown>("texthook.getStatus")
      .then((value) => {
        if (!disposed && revision === initialRevision) {
          applyStatus(normalizeStatus(value));
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      off();
    };
  }, []);

  const isLunaRunning = status?.running === true && status?.engine === "luna";
  const preloaded = Array.isArray(status?.preloadedHookModules)
    ? status.preloadedHookModules.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const lunaAlreadyInjected = isLunaRunning && status?.lunaAlreadyInjected === true;
  const hasPreloadedHooks = isLunaRunning && preloaded.length > 0;

  if (!lunaAlreadyInjected && !hasPreloadedHooks) {
    return null;
  }

  const sessionKey = `${status?.sessionId ?? ""}:${status?.pid ?? ""}:${status?.exeName ?? ""}`;
  if (dismissedKey === sessionKey) {
    return null;
  }

  const game = status?.exeName?.trim() || t("texthook.capture.unknown");
  const hasPreloadedLuna = preloaded.some((name) =>
    name.toLowerCase().startsWith("lunahook"),
  );
  const title = lunaAlreadyInjected || hasPreloadedLuna
    ? t("lunaAlreadyAttached.title", { game })
    : t("lunaAlreadyAttached.titlePreloaded", { game });
  const description = lunaAlreadyInjected
    ? t("lunaAlreadyAttached.description", { game })
    : t("lunaAlreadyAttached.descriptionPreloaded", {
        game,
        modules: preloaded.join(", "),
      });

  return (
    <AppBanner
      tone="warning"
      role="alert"
      title={title}
      actions={
        <>
          {showOpenTextHook && onOpenTextHook ? (
            <button type="button" onClick={onOpenTextHook}>
              {t("lunaAlreadyAttached.openTextHook")}
            </button>
          ) : null}
          <button
            type="button"
            className="secondary"
            onClick={() => setDismissedKey(sessionKey)}
          >
            {t("lunaAlreadyAttached.dismiss")}
          </button>
        </>
      }
    >
      <p>{description}</p>
    </AppBanner>
  );
}
