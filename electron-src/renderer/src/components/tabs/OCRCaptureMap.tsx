import { createPortal } from "react-dom";
import { useSelectorAutoRefresh } from "./useSelectorAutoRefresh";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "../../i18n";
import type { ObsScene } from "../../types/models";
import { useOCRPreview } from "./useOCRPreview";
import type { OcrAreaConfig } from "../../../../shared/ocr_areas";
import type { OcrPreviewFrame } from "../../../../shared/ocr_preview";
import { InlineAreaSelector } from "./InlineAreaSelector";

export interface CaptureMapConfig {
  coordinate_system?: string;
  rectangles?: unknown[];
  window_geometry?: { width?: number; height?: number } | null;
}

type AreaKind = "normal" | "secondary" | "excluded" | "black-hole" | "exclusive";
interface CaptureArea {
  number: number;
  kind: AreaKind;
  x: number;
  y: number;
  width: number;
  height: number;
}

const tipMode = {
  normal: "normal",
  secondary: "secondary",
  excluded: "exclusion",
  "black-hole": "blackHole",
  exclusive: "exclusive"
} as const;

const AREA_KINDS: AreaKind[] = ["normal", "secondary", "excluded", "black-hole", "exclusive"];

// Saved selector coordinates are fractions of the source, not pixel positions.
// Legacy pixel configurations remain editable in the selector without guessing a source size.
export function buildCaptureMap(config: CaptureMapConfig | null) {
  const areas: CaptureArea[] = [];
  const rectangles = Array.isArray(config?.rectangles) ? config.rectangles : [];
  if (config?.coordinate_system !== "percentage" || !rectangles.length) {
    return { areas, available: false };
  }
  for (const [index, value] of rectangles.entries()) {
    if (!value || typeof value !== "object") continue;
    const area = value as Record<string, unknown>;
    const coordinates = area.coordinates;
    if (
      !Array.isArray(coordinates) ||
      coordinates.length !== 4 ||
      !coordinates.every((n) => typeof n === "number" && Number.isFinite(n))
    )
      continue;
    const [x, y, width, height] = coordinates as number[];
    if (width <= 0 || height <= 0) continue;
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(1, x + width);
    const bottom = Math.min(1, y + height);
    if (right <= left || bottom <= top) continue;
    areas.push({
      number: index + 1,
      kind: area.is_excluded
        ? "excluded"
        : area.is_black_hole
          ? "black-hole"
          : area.is_exclusive
            ? "exclusive"
            : area.is_secondary
              ? "secondary"
              : "normal",
      x: left * 100,
      y: top * 100,
      width: (right - left) * 100,
      height: (bottom - top) * 100
    });
  }
  return { areas, available: areas.length === rectangles.length };
}

export function OCRCaptureMap({
  config,
  disabled,
  onSaved,
  onFeedTarget,
  workspace,
  active,
  scene,
  ocrRunning,
  areaActions
}: {
  workspace?: HTMLElement | null;
  config: CaptureMapConfig | null;
  disabled: boolean;
  onSaved: (config: OcrAreaConfig) => void;
  onFeedTarget?: (target: HTMLDivElement | null) => void;
  active: boolean;
  scene: ObsScene | null;
  ocrRunning: boolean;
  areaActions?: ReactNode;
}) {
  const t = useTranslation();
  const [showBoxes, setShowBoxes] = useState(true);
  const [editing, setEditing] = useState<OcrPreviewFrame | null>(null);
  const [autoRefresh, setAutoRefresh] = useSelectorAutoRefresh();
  const editButton = useRef<HTMLButtonElement>(null);
  const { frame, unavailable, refreshing, refresh } = useOCRPreview({
    active,
    retainFrameWhileInactive: Boolean(editing),
    sceneId: scene?.id ?? "",
    sceneName: scene?.name ?? "",
    refreshMode: !editing ? "focus-aware" : autoRefresh ? "live" : "manual",
    includeBoxes: showBoxes && ocrRunning
  });
  const { areas, available } = buildCaptureMap(config);
  // Only the enlarged image needs updates while editing.
  const mapFrame = editing ?? frame;
  const detectedBoxes = showBoxes && ocrRunning ? (mapFrame?.boxes ?? []) : [];
  const areaCount = config?.rectangles?.length ?? 0;
  const editLabel = t(areaCount ? "ocr.desk.editAreas" : "ocr.desk.drawAreas");
  const canEdit = !disabled && active && frame && !unavailable;
  const geometry = config?.window_geometry;
  const aspectRatio = mapFrame
    ? mapFrame.width / mapFrame.height
    : geometry?.width &&
        geometry?.height &&
        Number.isFinite(geometry.width) &&
        Number.isFinite(geometry.height) &&
        geometry.width > 0 &&
        geometry.height > 0
      ? geometry.width / geometry.height
      : 16 / 9;

  const closeEditor = useCallback(() => {
    setEditing(null);
    requestAnimationFrame(() => editButton.current?.focus({preventScroll: true}));
  }, []);
  useEffect(() => {
    if (frame && editing && editing.sourceName !== frame.sourceName) closeEditor();
  }, [frame?.sourceName, editing, closeEditor]);

  const editor = editing && (
    <InlineAreaSelector docked active={active} initial={editing} preview={frame ?? editing}
      onClose={closeEditor} onSaved={onSaved} refresh={refresh} onFeedTarget={onFeedTarget}
      autoRefresh={autoRefresh} onAutoRefreshChange={setAutoRefresh} />
  );
  return (
    <div className="desk-map">
      {workspace && editor ? createPortal(editor, workspace) : editor}
      <div className="desk-map-heading">
        <h2 title={t("ocr.desk.captureAreaScope")}>{t("ocr.desk.captureAreas")}</h2>
        <span>{t(areaCount === 1 ? "ocr.sceneAndAreas.areaCount" : "ocr.sceneAndAreas.areaCountPlural", { count: areaCount })}</span>
        {available ? (
          <div className="desk-map-legend">
            {AREA_KINDS.filter((kind) => areas.some((area) => area.kind === kind)).map((kind) => (
              <span
                key={kind}
                title={t("nativeDialogs.area.tips." + tipMode[kind])}
                className={"desk-map-key desk-map-key--" + kind}
              >
                <i aria-hidden="true" />
                {t("ocr.desk.areaKinds." + kind)}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <button type="button" ref={editButton}
        className={"desk-map-canvas" + (frame ? " desk-map-canvas--preview" : "")}
        disabled={!canEdit}
        aria-label={editLabel} aria-expanded={Boolean(editing)}
        onClick={() => { if (frame) setEditing(frame); }}
      >
        <span
          className="desk-map-crosshair"
          aria-hidden="true"
        />
        {available || mapFrame ? (
          <svg
            className="desk-map-source"
            viewBox={`0 0 1000 ${1000 / aspectRatio}`}
            aria-hidden="true"
          >
            <rect
              className="desk-map-source-border"
              x="1"
              y="1"
              width="998"
              height={1000 / aspectRatio - 2}
              rx="5"
            />
            {mapFrame ? (
              <image
                href={mapFrame.imageData}
                x="0"
                y="0"
                width="1000"
                height={1000 / aspectRatio}
              />
            ) : null}
            {(available ? areas : []).map((area) => (
              <g
                key={area.number}
                className={"desk-map-area desk-map-area--" + area.kind}
              >
                <rect
                  x={area.x * 10}
                  y={(area.y * 10) / aspectRatio}
                  width={area.width * 10}
                  height={(area.height * 10) / aspectRatio}
                  rx="3"
                />
                <text
                  x={area.x * 10 + 8}
                  y={(area.y * 10) / aspectRatio + 22}
                >
                  {area.number}
                </text>
              </g>
            ))}
            {detectedBoxes.map((box, index) => (
              <polygon
                key={index}
                className="desk-preview-box"
                points={box.points
                  .map(([x, y]) => `${x * 1000},${(y * 1000) / aspectRatio}`)
                  .join(" ")}
              >
                {box.text ? <title>{box.text}</title> : null}
              </polygon>
            ))}
          </svg>
        ) : (
          <span className="desk-map-empty">
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 12h8m-4-4v8" />
            </svg>
            <strong>{t(areaCount ? "ocr.desk.savedLayout" : "ocr.desk.wholeWindow")}</strong>
            <span>{t(areaCount ? "ocr.desk.savedLayoutHint" : "ocr.desk.wholeWindowHint")}</span>
          </span>
        )}
        {canEdit && (
          <span className="desk-map-edit" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path d="m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15z" />
            </svg>
            {editLabel}
          </span>
        )}
      </button>
      <div className="desk-preview-controls">
        <span
          title={frame?.sourceName}
          className={"desk-preview-state" + (frame && !unavailable ? " is-live" : "")}
        >
          <i aria-hidden="true" />
          {t(
            !scene
              ? "ocr.footer.noSceneSelected"
              : refreshing
                ? "ocr.desk.preview.loading"
                : unavailable
                  ? frame
                    ? "ocr.desk.preview.stale"
                    : "ocr.desk.preview.unavailable"
                  : frame
                      ? "ocr.desk.preview.live"
                      : "ocr.desk.preview.loading"
          )}
        </span>
        <div className="desk-preview-actions">
          {areaActions}
          <label className="desk-preview-box-toggle">
            <input
              type="checkbox"
              checked={showBoxes}
              onChange={(event) => setShowBoxes(event.target.checked)}
            />
            <span>{t("ocr.desk.preview.textBoxes")}{detectedBoxes.length > 0 && ` (${detectedBoxes.length})`}</span>
          </label>
          <button
            type="button"
            className="desk-preview-refresh"
            disabled={!scene || disabled || !active || refreshing}
            onClick={refresh}
          >
            {t(refreshing ? "ocr.desk.preview.refreshing" : "ocr.desk.preview.refresh")}
          </button>
        </div>
      </div>
    </div>
  );
}
