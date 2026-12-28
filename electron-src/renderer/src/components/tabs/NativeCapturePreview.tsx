import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useTranslation } from "../../i18n";
import { invokeIpc } from "../../lib/ipc";
import { startVisiblePolling } from "../../lib/visiblePolling";
import { PreviewCropBanner, type CaptureCrop as Crop } from "../CaptureCropBanner";
import "./NativeCapturePreview.css";

interface Preview {
  image: string;
  width: number;
  height: number;
  source: string;
  crop: Crop | null;
  suggestedCrop?: Crop | null;
  clientCrop?: Crop;
}

const fullFrame = { left: 0, top: 0, right: 0, bottom: 0 };
type Edges = typeof fullFrame;
const edgeNames = ["left", "right", "top", "bottom"] as const;
const corners = [["left", "top"], ["right", "top"], ["left", "bottom"], ["right", "bottom"]] as const;
type Corner = typeof corners[number];

interface CornerDrag {
  corner: Corner;
  edges: Edges;
  pointerId: number;
  clientX: number;
  clientY: number;
}

function savedEdges({ width, height }: Preview, crop: Crop | null): Edges {
  if (!crop) return fullFrame;
  return {
    left: Math.floor(crop.x * width / crop.reference_width),
    top: Math.floor(crop.y * height / crop.reference_height),
    right: width - Math.ceil((crop.x + crop.width) * width / crop.reference_width),
    bottom: height - Math.ceil((crop.y + crop.height) * height / crop.reference_height),
  };
}

function CropEditor({ frame, game, showRestartNotice, onDone, saving, setSaving }: {
  frame: Preview; game: string; showRestartNotice: boolean; onDone: () => void;
  saving: boolean; setSaving: (value: boolean) => void;
}) {
  const t = useTranslation();
  const automatic = savedEdges(frame, frame.clientCrop ?? null);
  const original = savedEdges(frame, frame.crop ?? frame.clientCrop ?? null);
  const [manual, setEdges] = useState<Edges | null>(() => {
    const crop = frame.suggestedCrop ?? frame.crop;
    return crop ? savedEdges(frame, crop) : null;
  });
  const edges = manual ?? automatic;
  const [error, setError] = useState("");
  const drag = useRef<CornerDrag | null>(null);
  const { width, height } = frame;
  const w = width - edges.left - edges.right;
  const h = height - edges.top - edges.bottom;
  const valid = edgeNames.every(key => Number.isInteger(edges[key]) && edges[key] >= 0) && w >= 2 && h >= 2;
  const changed = edgeNames.some(key => edges[key] !== original[key]) || (!manual && !!frame.crop);
  const suggested = frame.suggestedCrop ? savedEdges(frame, frame.suggestedCrop) : null;
  const matchesSuggested = suggested !== null && edgeNames.every(key => edges[key] === suggested[key]);
  const selectionStyle = {
    left: edges.left / width * 100 + "%", top: edges.top / height * 100 + "%",
    width: w / width * 100 + "%", height: h / height * 100 + "%",
  };

  function startResize(event: PointerEvent<HTMLSpanElement>, corner: Corner) {
    if (saving || drag.current || event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { corner, edges, pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
  }

  function resize(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const [horizontal, vertical] = start.corner;
    const bounds = event.currentTarget.getBoundingClientRect();
    const dx = Math.round((event.clientX - start.clientX) * width / bounds.width);
    const dy = Math.round((event.clientY - start.clientY) * height / bounds.height);
    const left = horizontal === "left";
    const top = vertical === "top";
    const maxX = width - start.edges[left ? "right" : "left"] - 2;
    const maxY = height - start.edges[top ? "bottom" : "top"] - 2;
    setEdges({
      ...start.edges,
      [horizontal]: Math.max(0, Math.min(maxX, start.edges[horizontal] + (left ? dx : -dx))),
      [vertical]: Math.max(0, Math.min(maxY, start.edges[vertical] + (top ? dy : -dy))),
    });
  }

  function endResize(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  }

  async function apply() {
    if (saving || !changed || !valid) return;
    setSaving(true);
    setError("");
    // On decorated windows null follows the client, while a full rectangle
    // explicitly keeps the decorations. Both use the untouched source as reference.
    const crop: Crop | null = (frame.clientCrop ? !manual : w === width && h === height) ? null : {
      x: edges.left, y: edges.top, width: w, height: h, reference_width: width, reference_height: height,
    };
    try {
      await invokeIpc("obs.native.setCrop", {
        game, source: frame.source, previousCrop: frame.crop, crop,
        ...(crop && matchesSuggested && { blackBars: true }),
      });
      onDone();
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  }

  return <>
    <p>{t("nativeReplay.resizeCrop")}</p>
    {frame.suggestedCrop === null && <p role="status">{t("nativeReplay.noBlackBars")}</p>}
    <div className="native-preview-stage native-crop-stage">
      <div className="native-crop-image" style={{
        width: `min(100%, ${width}px, calc(max(180px, min(66vh, 94vh - 280px)) * ${width / height}))`,
        aspectRatio: `${width} / ${height}`,
      }} onPointerMove={resize} onPointerUp={event => { resize(event); endResize(event); }}
        onPointerCancel={endResize} onLostPointerCapture={endResize}>
        <img src={frame.image} draggable={false} alt={t("nativeReplay.fullSource")} />
        {valid && <div className="native-crop-mask" aria-hidden="true"><div style={selectionStyle} /></div>}
        {valid && <div className="native-crop-outline" style={selectionStyle}>
          {corners.map(corner => {
            const [horizontal, vertical] = corner;
            const name = `${vertical}-${horizontal}`;
            return <span key={name} data-corner={name} className="native-crop-handle" aria-hidden="true"
              onPointerDown={event => startResize(event, corner)} />;
          })}
        </div>}
      </div>
    </div>
    <div className="native-crop-edges">
      {edgeNames.map(key => <label key={key}>
        {t("nativeReplay." + key)}
        <input type="number" min={0} max={(key === "left" || key === "right" ? width : height) - 2}
          step={1} disabled={saving} value={Number.isNaN(edges[key]) ? "" : edges[key]}
          onChange={event => setEdges({ ...edges, [key]: event.target.valueAsNumber })} />
      </label>)}
    </div>
    <div className="native-preview-caption">
      <span>{valid ? t("nativeReplay.dimensions", { width: w, height: h }) : t("nativeReplay.invalidCrop")}</span>
      <div className="native-preview-actions">
        {frame.clientCrop && <button type="button" disabled={saving || !manual}
          onClick={() => setEdges(null)}>{t("nativeReplay.autoCropTitleBar")}</button>}
        <button type="button" disabled={saving || edgeNames.every(key => edges[key] === 0)}
          onClick={() => setEdges(fullFrame)}>{t("nativeReplay.resetCrop")}</button>
      </div>
    </div>
    {showRestartNotice && <p className="muted">{t("nativeReplay.cropRestart")}</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={saving} onClick={onDone}>{t("nativeDialogs.cancel")}</button>
      <button type="button" className="ws-primary" disabled={!valid || !changed || saving}
        onClick={() => void apply()}>{t("nativeReplay.applyCrop")}</button>
    </footer>
  </>;
}

type NativeCapturePreviewProps = { game: string; name: string } & (
  | { inline: true; running?: never; onClose?: never }
  | { inline?: false; running: boolean; onClose: () => void }
);

export function NativeCapturePreview({ game, name, running, inline, onClose }: NativeCapturePreviewProps) {
  const t = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<"preview" | "manual" | "bars">("preview");
  const editing = mode !== "preview";
  const [saving, setSaving] = useState(false);
  const [frame, setFrame] = useState<Preview | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const showDialog = !inline || editing;

  useEffect(() => {
    if (!showDialog) return;
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, [showDialog]);

  useEffect(() => {
    let current = true;
    const stop = startVisiblePolling(async () => {
      try {
        const next = await invokeIpc<Preview>("obs.native.capturePreview", {
          game, fullSource: editing, ...(mode === "bars" && { detectBlackBars: true }),
        });
        if (!current) return;
        setFrame(next);
        setUnavailable(false);
        if (editing) stop();
      } catch {
        if (current) { setFrame(null); setUnavailable(true); }
      }
    }, 1000);
    return () => { current = false; stop(); };
  }, [game, editing, mode]);

  function changeMode(next: typeof mode) {
    setFrame(null);
    setUnavailable(false);
    setMode(next);
  }

  const content = !frame ? <p role="status">{t(unavailable ? "nativeReplay.unavailable" : "nativeReplay.loading")}</p>
    : editing ? <CropEditor key={frame.source} frame={frame} game={game} showRestartNotice={inline || running} onDone={() => changeMode("preview")}
        saving={saving} setSaving={setSaving} />
    : <>
        <div className="native-preview-stage"><img src={frame.image} alt={t("nativeReplay.preview")} /></div>
        <div className="native-preview-caption">
          <span>{t("nativeReplay.dimensions", { width: frame.width, height: frame.height })}</span>
          {!frame.source.startsWith("android:") && <div className="native-preview-actions">
            <button type="button" aria-haspopup={inline ? "dialog" : undefined} onClick={() => changeMode("bars")}>{t("nativeReplay.cropBlackBars")}</button>
            <button type="button" aria-haspopup={inline ? "dialog" : undefined} onClick={() => changeMode("manual")}>{t("nativeReplay.editCrop")}</button>
          </div>}
        </div>
      </>;

  if (!showDialog) return <div className="native-preview-inline">{content}</div>;

  const close = inline ? () => changeMode("preview") : onClose;
  return <dialog ref={dialog} className="native-capture-preview" aria-label={t(editing ? "nativeReplay.editCrop" : "nativeReplay.preview")}
    onCancel={event => { event.preventDefault(); if (!saving) close(); }}>
    <header>
      <div>
        <h2>{t(editing ? "nativeReplay.editCrop" : "nativeReplay.preview")}</h2>
        <span className="muted">{name}</span>
        {running === false && <p className="muted">{t("nativeReplay.stopped")}</p>}
      </div>
      <button type="button" disabled={saving} onClick={close}>{t("nativeDialogs.close")}</button>
    </header>
    {!inline && !editing && <PreviewCropBanner game={game} />}
    {content}
  </dialog>;
}
