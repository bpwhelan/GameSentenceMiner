import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import { startVisiblePolling } from "../lib/visiblePolling";
import type { ObsCaptureMode, ObsScene } from "../types/models";
import { NativeCapturePreview } from "./tabs/NativeCapturePreview";

interface Props {
  scene: ObsScene | null;
  onChangeWindow?: (scene: ObsScene, trigger: HTMLButtonElement, kind: string) => void;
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

export function ReaderCapturePreview({ scene, onChangeWindow, nativeCapture, contextLoading, refreshContext }: Props) {
  const t = useTranslation();
  const [image, setImage] = useState<string | null>(null);
  const [windowKind, setWindowKind] = useState<string | null>(null);
  const [mode, setMode] = useState<ObsCaptureMode | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [switchFailed, setSwitchFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const sceneId = scene?.id;

  useEffect(() => {
    if (!sceneId || !onChangeWindow || nativeCapture === null) return;
    let current = true;
    void invokeIpc<string | null>("obs.getSceneWindowKind", sceneId)
      .then(kind => { if (current) setWindowKind(kind); })
      .catch(() => { if (current) setWindowKind(null); });
    return () => { current = false; };
  }, [sceneId, onChangeWindow, nativeCapture, revision]);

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
    <section className="reader-capture-preview" aria-label={t("captureWizard.preview.title")}>
      <div className="capture-wizard-preview-shell" aria-label={t(typeLabel)}>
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
      <div className="reader-source-actions">
        <button type="button" disabled={contextLoading || switching} onClick={() => void refresh()}>
          {t("captureWizard.preview.refresh")}
        </button>
        {onChangeWindow && scene && (windowKind || mode) && (
          <button type="button" disabled={contextLoading || switching}
            onClick={event => onChangeWindow(scene, event.currentTarget, (windowKind || mode)!)}>
            {t("home.workspace.changeWindow")}
          </button>
        )}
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
