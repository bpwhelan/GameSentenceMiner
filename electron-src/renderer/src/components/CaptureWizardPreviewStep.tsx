import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import { startVisiblePolling } from "../lib/visiblePolling";
import type { ObsCaptureMode, ObsScene } from "../types/models";
import { NativeCapturePreview } from "./tabs/NativeCapturePreview";

interface Props {
  scene: ObsScene | null;
  exeName: string | null;
  nativeCapture: boolean | null;
  contextLoading: boolean;
  refreshContext: () => Promise<void>;
}

interface ObsPreview {
  imageData: string | null;
  captureMode: ObsCaptureMode | null;
}

function captureMode(value: unknown): ObsCaptureMode | null {
  return value === "window_capture" || value === "game_capture" ? value : null;
}

export function CaptureWizardPreviewStep({ scene, exeName, nativeCapture, contextLoading, refreshContext }: Props) {
  const t = useTranslation();
  const [image, setImage] = useState<string | null>(null);
  const [mode, setMode] = useState<ObsCaptureMode | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [switchFailed, setSwitchFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const sceneId = scene?.id;

  useEffect(() => {
    if (nativeCapture !== false || !sceneId || switching) return;
    let current = true;
    const stop = startVisiblePolling(async () => {
      const [snapshot, sceneMode] = await Promise.all([
        invokeIpc<ObsPreview | null>("obs.getScenePreviewSnapshot", sceneId).catch(() => null),
        invokeIpc<ObsCaptureMode | null>("obs.getSceneCaptureMode", sceneId).catch(() => null),
      ]);
      if (!current) return;
      setImage(snapshot?.imageData ?? null);
      setMode(captureMode(snapshot?.captureMode) ?? captureMode(sceneMode));
      setLoading(false);
    }, 1000);
    return () => { current = false; stop(); };
  }, [nativeCapture, sceneId, revision, switching]);

  async function switchCaptureMode() {
    if (nativeCapture !== false || !sceneId || !mode || switching) return;
    setSwitching(true);
    setSwitchFailed(false);
    const targetMode = mode === "window_capture" ? "game_capture" : "window_capture";
    try {
      const result = await invokeIpc<ObsCaptureMode | null>("obs.switchSceneCaptureMode", { sceneUuid: sceneId, targetMode });
      setMode(captureMode(result) ?? targetMode);
    } catch {
      setSwitchFailed(true);
    } finally {
      setSwitching(false);
    }
  }

  async function refresh() {
    setSwitchFailed(false);
    await refreshContext();
    setRevision(value => value + 1);
  }

  const waiting = nativeCapture === null || (scene && loading);
  const typeLabel = nativeCapture ? "nativeReplay.title"
    : mode === "game_capture" ? "captureWizard.preview.gameCapture"
    : mode === "window_capture" ? "captureWizard.preview.windowCapture" : "captureWizard.preview.unknown";

  return (
    <section className="capture-wizard-step-panel capture-wizard-step-panel--preview">
      <div className="capture-wizard-copy">
        <h3>{t("captureWizard.preview.title")}</h3>
        <p>{t(mode ? "captureWizard.preview.description" : "captureWizard.preview.checkFrame")}</p>
      </div>
      <div className="capture-wizard-preview-shell">
        {nativeCapture && scene ? (
          <NativeCapturePreview key={revision} inline game={scene.id} name={scene.name} />
        ) : image ? (
          <img src={image} alt={t("captureWizard.preview.imageAlt")} className="capture-wizard-preview-image" />
        ) : (
          <div className="capture-wizard-preview-empty">
            {t(waiting ? "captureWizard.preview.loading" : !scene ? "captureWizard.guided.noScene" : "captureWizard.preview.noPreview")}
          </div>
        )}
      </div>
      <div className="capture-wizard-meta-grid">
        <div>
          <span>{t("captureWizard.preview.scene")}</span>
          <strong>{scene?.name ?? t("captureWizard.preview.unknown")}</strong>
        </div>
        <div>
          <span>{t("captureWizard.preview.executable")}</span>
          <strong>{exeName ?? t("captureWizard.preview.unknown")}</strong>
        </div>
        <div>
          <span>{t("captureWizard.preview.captureType")}</span>
          <strong>{t(typeLabel)}</strong>
        </div>
      </div>
      <div className="capture-wizard-action-row">
        <button type="button" className="secondary" disabled={contextLoading || switching} onClick={() => void refresh()}>
          {t("captureWizard.preview.refresh")}
        </button>
        {nativeCapture === false && mode && (
          <button type="button" className="secondary" disabled={switching} onClick={() => void switchCaptureMode()}>
            {t(mode === "window_capture" ? "captureWizard.preview.switchToGame" : "captureWizard.preview.switchToWindow")}
          </button>
        )}
        {switchFailed && <span role="alert">{t("captureWizard.preview.switchFailed")}</span>}
      </div>
    </section>
  );
}
