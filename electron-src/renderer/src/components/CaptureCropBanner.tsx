import { createContext, useCallback, useContext, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "../i18n";
import { invokeIpc } from "../lib/ipc";
import { retainEqual, startVisiblePolling } from "../lib/visiblePolling";
import { AppBanner } from "./AppBanner";

export interface CaptureCrop {
  x: number;
  y: number;
  width: number;
  height: number;
  reference_width: number;
  reference_height: number;
}

interface Suggestion {
  game: string;
  name: string;
  source: string;
  previousCrop: CaptureCrop | null;
  crop: CaptureCrop;
  running: boolean;
}

/** Only the label is rounded to a familiar aspect. The saved rectangle is always exact. */
function aspectLabel({ width, height }: CaptureCrop): string {
  const portrait = height > width;
  const ratio = portrait ? height / width : width / height;
  for (const [w, h] of [[1, 1], [5, 4], [4, 3], [3, 2], [16, 10], [16, 9], [2, 1], [21, 9], [32, 9]]) {
    if (Math.abs(ratio / (w / h) - 1) < (w === 21 ? 0.025 : 0.01)) {
      return portrait ? `${h}:${w}` : `${w}:${h}`;
    }
  }
  return `${width} × ${height}`;
}

function isFullFrame(crop: CaptureCrop) {
  return crop.width >= crop.reference_width && crop.height >= crop.reference_height;
}

function geometryKey(crop: CaptureCrop) {
  return [crop.reference_width, crop.reference_height, crop.x, crop.y, crop.width, crop.height].join(",");
}

function dismissalKey(game: string) { return `gsm.dismissedCaptureCrop.${game}`; }

function sampleGeometry({ crop, previousCrop }: Suggestion) {
  return previousCrop ? geometryKey(previousCrop) + ">" + geometryKey(crop) : geometryKey(crop);
}

function dismissalGeometry({ crop, previousCrop }: Suggestion) {
  const target = isFullFrame(crop) ? "full" : geometryKey(crop);
  return previousCrop ? geometryKey(previousCrop) + ">" + target : target;
}

export function CaptureCropBanner({ game }: { game?: string }) {
  const t = useTranslation();
  const [offer, setOffer] = useState<Suggestion | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const revision = useRef(0);
  const dismissed = useRef("");

  useEffect(() => {
    let previous = "";
    setOffer(null);
    const stop = startVisiblePolling(async () => {
      if (busy.current) return;
      const ticket = revision.current;
      const next = await invokeIpc<Suggestion | null>("obs.native.cropSuggestion", { game }).catch(() => null);
      if (ticket !== revision.current) return;
      const key = next?.crop && (!game || game === next.game)
        ? JSON.stringify([next.game, next.source, sampleGeometry(next)]) : "";
      const dismissedKey = next?.crop && (!game || game === next.game)
        ? JSON.stringify([next.game, next.source, dismissalGeometry(next)]) : "";
      let hidden = dismissedKey !== "" && dismissedKey === dismissed.current;
      if (next?.crop) {
        try { hidden ||= localStorage.getItem(dismissalKey(next.game)) === dismissalGeometry(next); }
        catch { /* The in-memory dismissal also works with storage disabled. */ }
      }
      // A menu transition or fade must survive a second spaced sample before prompting.
      if (key !== previous) setFailed(false);
      const confirmed = key && previous === key && !hidden ? next : null;
      setOffer(before => retainEqual(before, confirmed));
      previous = key;
    }, 10_000, "resume");
    return () => { ++revision.current; stop(); };
  }, [game]);

  if (!offer) return null;
  const { crop } = offer;
  const sides = crop.width < crop.reference_width;
  const ends = crop.height < crop.reference_height;
  const restore = !sides && !ends;
  const title = restore ? "nativeReplay.pictureFillsFrame" : sides && ends ? "nativeReplay.bordersAround" : sides ? "nativeReplay.sideBars" : "nativeReplay.topBottomBars";

  async function apply(current: Suggestion) {
    if (busy.current) return;
    busy.current = true;
    ++revision.current;
    setSaving(true);
    setFailed(false);
    try {
      await invokeIpc("obs.native.setCrop", {
        game: current.game, source: current.source, previousCrop: current.previousCrop, crop: current.crop, requireDetected: true,
      });
      setOffer(null);
    } catch { setFailed(true); }
    finally { busy.current = false; setSaving(false); }
  }

  function dismiss(current: Suggestion) {
    const geometry = dismissalGeometry(current);
    dismissed.current = JSON.stringify([current.game, current.source, geometry]);
    try { localStorage.setItem(dismissalKey(current.game), geometry); } catch { /* Keep the session dismissal. */ }
    ++revision.current;
    setOffer(null);
  }

  return <AppBanner title={t(title, { game: offer.name })} actions={<>
    <button type="button" disabled={saving} onClick={() => void apply(offer)}>
      {t(restore ? "nativeReplay.restoreFullAspect" : "nativeReplay.cropToAspect", { aspect: aspectLabel(crop) })}
    </button>
    <button type="button" className="secondary" disabled={saving} onClick={() => dismiss(offer)}>
      {t(offer.previousCrop ? "nativeReplay.keepCurrentCrop" : "nativeReplay.keepFullFrame")}
    </button>
  </>}>
    <p>{t("nativeReplay.dimensions", { width: crop.width, height: crop.height })}{offer.running && ` · ${t("nativeReplay.cropRestart")}`}</p>
    {failed && <p role="alert">{t("nativeReplay.cropSuggestionFailed")}</p>}
  </AppBanner>;
}

// Move the desktop's single observer into the active preview, where a modal's
// focus trap can reach its actions. A stopped game is sampled only in a preview.
export interface CropBannerLocation { game: string; element: HTMLElement }
export const CropBannerLocationContext = createContext<Dispatch<SetStateAction<CropBannerLocation | null>> | null>(null);

export function PreviewCropBanner({ game }: { game: string }) {
  const setLocation = useContext(CropBannerLocationContext);
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (!setLocation || !element) return;
    setLocation({ game, element });
    return () => setLocation(current => current?.element === element ? null : current);
  }, [game, setLocation]);
  return setLocation ? <div className="crop-banner-location" ref={attach} /> : <CaptureCropBanner key={game} game={game} />;
}

export function DesktopCropBanner({ location }: { location: CropBannerLocation | null }) {
  return location ? createPortal(<CaptureCropBanner key={location.game} game={location.game} />, location.element)
    : <CaptureCropBanner />;
}
