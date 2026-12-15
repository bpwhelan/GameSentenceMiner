import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  APP_UPDATE_DIALOG_OPEN_CHANNEL,
  APP_UPDATE_STATUS_CHANNEL,
  type AppUpdateStatus
} from "../../../shared/app_update";
import type { DesktopUpdateChangelogSnapshot } from "../../../shared/changelog";
import { useTranslation } from "../i18n";
import { WhatsChangedDialog, type UpdateOfferStage } from "./WhatsChangedDialog";

type UpdateOffer = {
  status: AppUpdateStatus;
  changelog: DesktopUpdateChangelogSnapshot;
};

function getTargetVersion(status: AppUpdateStatus | null): string | null {
  if (!status) return null;
  if (status.downloaded) {
    return status.downloadedVersion ?? status.latestVersion ?? null;
  }
  return status.latestVersion ?? null;
}

export function AppUpdateNotice() {
  const t = useTranslation();
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [offer, setOffer] = useState<UpdateOffer | null>(null);
  const [startingDownload, setStartingDownload] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [actionError, setActionError] = useState<string | boolean>(false);
  const requestId = useRef(0);
  const downloadRef = useRef(false);
  const installRef = useRef(false);
  const statusRef = useRef<AppUpdateStatus | null>(null);
  statusRef.current = status;

  const loadNotes = useCallback(async (reviewedStatus: AppUpdateStatus) => {
    const version = getTargetVersion(reviewedStatus);
    if (!version) return;
    const currentRequest = ++requestId.current;
    const loading: DesktopUpdateChangelogSnapshot = {
      fromVersion: reviewedStatus.currentVersion,
      toVersion: version,
      status: "loading",
      source: null,
      title: "",
      markdown: "",
      assetBaseUrl: "",
      error: null
    };
    setOffer({ status: reviewedStatus, changelog: loading });
    try {
      const changelog = await window.ipcRenderer.invoke<DesktopUpdateChangelogSnapshot | null>(
        "settings.getAppUpdateChangelog"
      );
      if (!changelog || changelog.fromVersion !== loading.fromVersion || changelog.toVersion !== loading.toVersion) {
        throw new Error("The release notes no longer match the selected update.");
      }
      if (requestId.current === currentRequest) setOffer({ status: reviewedStatus, changelog });
    } catch {
      if (requestId.current === currentRequest) {
        setOffer({ status: reviewedStatus, changelog: { ...loading, status: "failed" } });
      }
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const refresh = () => {
      const currentRevision = ++revision;
      void window.ipcRenderer.invoke<AppUpdateStatus | null>("settings.getAppUpdateStatus")
        .then((snapshot) => {
          if (!disposed && revision === currentRevision) setStatus(snapshot);
        })
        .catch(() => { /* Keep the last known status if the bridge is temporarily unavailable. */ });
    };
    const offStatus = window.ipcRenderer.on(APP_UPDATE_STATUS_CHANNEL, (_event, payload) => {
      revision += 1;
      const next = payload as AppUpdateStatus;
      setStatus(next);
      if (next?.downloading || next?.downloaded) {
        setActionError(false);
      }
    });
    const offOpenDialog = window.ipcRenderer.on(APP_UPDATE_DIALOG_OPEN_CHANNEL, () => {
      const current = statusRef.current;
      if (current && getTargetVersion(current) && (current.updateAvailable || current.downloading || current.downloaded)) {
        setActionError(false);
        void loadNotes(current);
        return;
      }
      void window.ipcRenderer.invoke<AppUpdateStatus | null>("settings.getAppUpdateStatus")
        .then((snapshot) => {
          if (disposed || !snapshot) return;
          setStatus(snapshot);
          if (getTargetVersion(snapshot) && (snapshot.updateAvailable || snapshot.downloading || snapshot.downloaded)) {
            setActionError(false);
            void loadNotes(snapshot);
          }
        })
        .catch(() => {});
    });
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      requestId.current += 1;
      offStatus();
      offOpenDialog();
      window.removeEventListener("focus", refresh);
    };
  }, [loadNotes]);

  const targetVersion = getTargetVersion(status);
  const stage: UpdateOfferStage =
    installing || status?.installing === true
      ? "installing"
      : status?.downloaded === true
        ? "downloaded"
        : startingDownload || status?.downloading === true
          ? "downloading"
          : "available";

  const offerVersion = offer ? getTargetVersion(offer.status) : null;
  const offerChanged = Boolean(offer && (
    (!status?.updateAvailable && !status?.downloaded && !status?.downloading && !status?.installing) ||
    targetVersion !== offerVersion ||
    status?.channel !== offer.status.channel ||
    Boolean(status?.preview) !== Boolean(offer.status.preview)
  ));

  const closeOffer = useCallback(() => {
    if (stage === "installing") return;
    requestId.current += 1;
    setOffer(null);
    setActionError(false);
  }, [stage]);

  const startDownload = async () => {
    if (!offer || !offerVersion || offer.status.preview || stage !== "available" || offerChanged || downloadRef.current || status?.checking) return;
    downloadRef.current = true;
    setStartingDownload(true);
    setActionError(false);
    try {
      const nextStatus = await window.ipcRenderer.invoke<AppUpdateStatus | null>(
        "settings.downloadAppUpdate",
        offerVersion
      );
      if (!nextStatus) throw new Error("No update status was returned.");
      setStatus(nextStatus);
      setActionError(nextStatus.error || false);
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : true);
    } finally {
      downloadRef.current = false;
      setStartingDownload(false);
    }
  };

  const installUpdate = async (sourceStatus: AppUpdateStatus | null, openDialogOnError: boolean) => {
    const version = getTargetVersion(sourceStatus);
    if (!sourceStatus || !version || sourceStatus.preview || installRef.current || stage === "installing" || stage === "downloading" || status?.checking) {
      return;
    }
    if (offer && offerChanged) return;
    installRef.current = true;
    setInstalling(true);
    setActionError(false);
    try {
      const nextStatus = await window.ipcRenderer.invoke<AppUpdateStatus | null>(
        "settings.installAppUpdate",
        version
      );
      if (!nextStatus) throw new Error("No update status was returned.");
      setStatus(nextStatus);
      if (nextStatus.error) {
        setActionError(nextStatus.error);
        if (openDialogOnError) void loadNotes(nextStatus);
      }
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : true;
      setActionError(message);
      if (openDialogOnError) void loadNotes(sourceStatus);
    } finally {
      installRef.current = false;
      setInstalling(false);
    }
  };

  const showPill = Boolean(
    targetVersion &&
      (status?.updateAvailable || status?.downloading || status?.downloaded || status?.installing)
  );
  const progressPct =
    typeof status?.downloadProgress === "number" && Number.isFinite(status.downloadProgress)
      ? Math.max(0, Math.min(100, Math.round(status.downloadProgress)))
      : null;

  const pillLabel =
    stage === "installing"
      ? t("app.update.restarting")
      : stage === "downloaded"
        ? t("app.update.restartToUpdate")
        : stage === "downloading"
          ? progressPct !== null
            ? t("app.update.downloadingShort", { percent: String(progressPct) })
            : t("app.update.downloading")
          : t("app.update.available");

  const pillTooltip =
    !targetVersion
      ? undefined
      : stage === "downloaded"
        ? t("app.update.readyTooltip", { version: targetVersion })
        : stage === "downloading"
          ? t("app.update.downloadingTooltip", { version: targetVersion })
          : stage === "available"
            ? t("app.update.availableVersion", { version: targetVersion })
            : undefined;

  const pillClassName = [
    "icon-link",
    "app-update-notice",
    stage === "downloading" ? "app-update-notice--downloading" : "",
    stage === "downloaded" || stage === "installing" ? "app-update-notice--ready" : ""
  ]
    .filter(Boolean)
    .join(" ");

  const pillStyle =
    stage === "downloading" && progressPct !== null
      ? ({ "--update-progress": `${progressPct}%` } as CSSProperties)
      : undefined;

  return (
    <>
      {showPill && status ? (
        <button
          type="button"
          className={pillClassName}
          style={pillStyle}
          aria-label={pillLabel}
          aria-haspopup={stage === "downloaded" || stage === "installing" ? undefined : "dialog"}
          data-tip={pillTooltip}
          disabled={stage === "installing"}
          onClick={() => {
            if (stage === "downloaded") {
              void installUpdate(status, true);
              return;
            }
            setActionError(false);
            void loadNotes(status);
          }}
        >
          {stage === "downloaded" || stage === "installing" ? (
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4" />
            </svg>
          )}
          <span>{pillLabel}</span>
        </button>
      ) : null}
      {offer ? createPortal(
        <WhatsChangedDialog
          changelog={offer.changelog}
          installSession={null}
          backendStatus="completed"
          requiresBackendSync={false}
          onContinue={closeOffer}
          onRetry={() => void loadNotes(offer.status)}
          onOpenLogs={() => void window.ipcRenderer.invoke("logs.openFolder")}
          onQuit={() => window.ipcRenderer.send("app-close")}
          updateOffer={{
            stage,
            downloadProgress: progressPct,
            downloadedBytes: status?.downloadedBytes ?? null,
            totalBytes: status?.totalBytes ?? null,
            disabled: offerChanged || status?.checking === true || offer.status.preview === true,
            changed: offerChanged,
            preview: offer.status.preview,
            error: Boolean(actionError || status?.error),
            errorMessage: typeof actionError === "string" ? actionError : status?.error ?? null,
            onDownload: () => void startDownload(),
            onInstall: () => void installUpdate(status ?? offer.status, false)
          }}
        />,
        document.body
      ) : null}
    </>
  );
}
