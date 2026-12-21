import { intlLocale, useLocale, useTranslation } from "../../i18n";
import { HelpTip } from "../Tooltip";

export interface OcrLoadedModel {
  id: string;
  category: string;
  name: string;
  detail: string | null;
  instances: number;
  fileBytes: number;
  estimatedRamBytes: number | null;
  idleSeconds: number;
  unloadsOnIdle: boolean;
  storage: string;
}

export interface OcrTelemetrySnapshot {
  running: boolean;
  paused: boolean;
  mode: string;
  twoPass: boolean;
  autoActivity: string | null;
  intervalMs: number;
  overBudget: boolean;
  firstEngine: string;
  secondEngine: string;
  lastEngine: string | null;
  lastOutcome: string | null;
  lastFrameSize: [number, number] | null;
  lastCropSize: [number, number] | null;
  lastScanAtMs: number | null;
  sampleCount: number;
  timings: {
    lastScanMs: number | null;
    avgScanMs: number | null;
    lastCaptureMs: number | null;
    avgCaptureMs: number | null;
    lastFirstPassMs: number | null;
    avgFirstPassMs: number | null;
    lastSecondPassMs: number | null;
    avgSecondPassMs: number | null;
    lastOcrMs: number | null;
    avgOcrMs: number | null;
  };
  activity: {
    activeDutyPercent: number;
    scansPerSec: number;
    inferencesPerSec: number;
    capturedFrames: number;
    unchangedFrames: number;
    unchangedSkipPercent: number | null;
    inferenceCalls: number;
    deliveredResults: number;
    skippedDuplicates: number;
    skippedBlackHole: number;
  };
  resources: {
    cpuPercent: number | null;
    ocrWorkerCpuPercent: number | null;
    hostCpuPercent: number | null;
    screenaiCpuPercent: number | null;
    hostRamBytes: number | null;
    screenaiRamBytes: number | null;
    totalRamBytes: number | null;
    ocrModelsRamBytes: number | null;
    ocrModelsFileBytes: number;
    logicalCores: number;
    models: OcrLoadedModel[];
  };
}

const numberFormatCache = new Map<string, Intl.NumberFormat>();

function getNumberFormat(
  tag: string,
  minFractionDigits: number,
  maxFractionDigits: number
): Intl.NumberFormat {
  const key = `${tag}:${minFractionDigits}:${maxFractionDigits}`;
  let fmt = numberFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(tag, {
      minimumFractionDigits: minFractionDigits,
      maximumFractionDigits: maxFractionDigits
    });
    numberFormatCache.set(key, fmt);
  }
  return fmt;
}

export function formatDurationMs(
  ms: number | null | undefined,
  locale: string,
  t: (key: string, vars?: Record<string, string | number>) => string
): string {
  if (ms == null || !Number.isFinite(ms)) {
    return t("ocr.telemetry.unavailable");
  }
  const tag = intlLocale(locale);
  if (ms >= 1000) {
    const formatted = getNumberFormat(tag, 2, 2).format(ms / 1000);
    return t("ocr.telemetry.secondsValue", { value: formatted });
  }
  const digits = ms < 10 ? 1 : 0;
  const formatted = getNumberFormat(tag, 0, digits).format(ms);
  return t("ocr.telemetry.msValue", { value: formatted });
}

export function formatPercent(
  value: number | null | undefined,
  locale: string,
  t: (key: string, vars?: Record<string, string | number>) => string
): string {
  if (value == null || !Number.isFinite(value)) {
    return t("ocr.telemetry.unavailable");
  }
  const formatted = getNumberFormat(intlLocale(locale), 0, 1).format(value);
  return t("ocr.telemetry.percentValue", { value: formatted });
}

export function formatMiB(
  bytes: number | null | undefined,
  locale: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
  decimals = 0
): string {
  if (bytes == null || !Number.isFinite(bytes)) {
    return t("ocr.telemetry.unavailable");
  }
  const formatted = getNumberFormat(intlLocale(locale), 0, decimals).format(
    bytes / 2 ** 20
  );
  return t("ocr.telemetry.mibValue", { value: formatted });
}

interface OCRPerformancePanelProps {
  telemetry: OcrTelemetrySnapshot | null;
  getEngineLabel: (engineKey: string) => string;
}

export function OCRPerformancePanel({
  telemetry,
  getEngineLabel
}: OCRPerformancePanelProps) {
  const t = useTranslation();
  const [locale] = useLocale();
  const tag = intlLocale(locale);
  const intFmt = getNumberFormat(tag, 0, 0);
  const rateFmt = getNumberFormat(tag, 0, 1);

  const timings = telemetry?.timings;
  const activity = telemetry?.activity;
  const resources = telemetry?.resources;
  const models = resources?.models ?? [];

  const avgScanMs = timings?.avgScanMs ?? timings?.lastScanMs ?? null;
  const hasModelsRam =
    resources?.ocrModelsRamBytes != null && models.length > 0;
  const primaryRamBytes = hasModelsRam
    ? resources.ocrModelsRamBytes
    : resources?.totalRamBytes ?? null;

  const statusTone = telemetry?.overBudget
    ? "warning"
    : telemetry?.running
      ? telemetry.paused
        ? "paused"
        : "running"
      : "idle";

  const statusLabel = telemetry?.overBudget
    ? t("ocr.telemetry.overBudget")
    : telemetry?.running
      ? telemetry.paused
        ? t("ocr.console.paused")
        : t("ocr.console.active")
      : t("ocr.console.idle");

  const firstEngineLabel = telemetry?.firstEngine
    ? getEngineLabel(telemetry.firstEngine)
    : "";
  const secondEngineLabel = telemetry?.secondEngine
    ? getEngineLabel(telemetry.secondEngine)
    : firstEngineLabel;

  const showBreakdown = Boolean(
    activity &&
      (activity.capturedFrames > 0 ||
        timings?.avgScanMs != null ||
        timings?.lastCaptureMs != null)
  );

  return (
    <section
      className="desk-telemetry-panel"
      aria-labelledby="ocr-telemetry-heading"
    >
      <div className="desk-telemetry-header">
        <div>
          <h3 id="ocr-telemetry-heading">{t("ocr.telemetry.title")}</h3>
          <p className="desk-card-subtitle">{t("ocr.telemetry.subtitle")}</p>
        </div>
        <span className={`desk-telemetry-badge desk-telemetry-badge--${statusTone}`}>
          <i aria-hidden="true" />
          {statusLabel}
        </span>
      </div>

      <div className="desk-telemetry-cards">
        <div
          className={
            "desk-telemetry-card" + (telemetry?.overBudget ? " is-warning" : "")
          }
        >
          <div className="desk-telemetry-card-head">
            <span>{t("ocr.telemetry.scanSpeed")}</span>
            <HelpTip
              label={t("ocr.telemetry.scanSpeed")}
              text={t("ocr.telemetry.scanSpeedHelp")}
            />
          </div>
          <strong className="desk-telemetry-value">
            {formatDurationMs(avgScanMs, locale, t)}
          </strong>
          <small className="desk-telemetry-meta">
            {timings?.lastScanMs != null
              ? t("ocr.telemetry.lastAndTarget", {
                  last: formatDurationMs(timings.lastScanMs, locale, t),
                  target: formatDurationMs(telemetry?.intervalMs ?? null, locale, t)
                })
              : telemetry?.running
                ? t("ocr.telemetry.waitingForScan")
                : t("ocr.telemetry.startOcrHint")}
          </small>
        </div>

        <div className="desk-telemetry-card">
          <div className="desk-telemetry-card-head">
            <span>{t("ocr.telemetry.activeDuty")}</span>
            <HelpTip
              label={t("ocr.telemetry.activeDuty")}
              text={t("ocr.telemetry.activeDutyHelp")}
            />
          </div>
          <strong className="desk-telemetry-value">
            {telemetry
              ? formatPercent(activity?.activeDutyPercent ?? 0, locale, t)
              : t("ocr.telemetry.unavailable")}
          </strong>
          <small className="desk-telemetry-meta">
            {activity && activity.capturedFrames > 0
              ? activity.unchangedSkipPercent != null
                ? t("ocr.telemetry.rateAndSkipped", {
                    rate: rateFmt.format(activity.scansPerSec),
                    skipped: formatPercent(activity.unchangedSkipPercent, locale, t)
                  })
                : t("ocr.telemetry.rateOnly", {
                    rate: rateFmt.format(activity.scansPerSec)
                  })
              : t("ocr.telemetry.noFramesYet")}
          </small>
        </div>

        <div className="desk-telemetry-card">
          <div className="desk-telemetry-card-head">
            <span>{t("ocr.telemetry.cpuUsage")}</span>
            <HelpTip
              label={t("ocr.telemetry.cpuUsage")}
              text={t("ocr.telemetry.cpuUsageHelp")}
            />
          </div>
          <strong className="desk-telemetry-value">
            {formatPercent(resources?.cpuPercent, locale, t)}
          </strong>
          <small className="desk-telemetry-meta">
            {resources?.screenaiCpuPercent != null
              ? t("ocr.telemetry.screenaiCpuDetail", {
                  value: formatPercent(resources.screenaiCpuPercent, locale, t)
                })
              : resources?.ocrWorkerCpuPercent != null
                ? t("ocr.telemetry.ocrThreadCpuDetail", {
                    value: formatPercent(resources.ocrWorkerCpuPercent, locale, t)
                  })
                : t("ocr.telemetry.sampling")}
          </small>
        </div>

        <div className="desk-telemetry-card">
          <div className="desk-telemetry-card-head">
            <span>
              {hasModelsRam
                ? t("ocr.telemetry.ocrModelsRam")
                : t("ocr.telemetry.memoryUsage")}
            </span>
            <HelpTip
              label={t("ocr.telemetry.memoryUsage")}
              text={t("ocr.telemetry.memoryUsageHelp")}
            />
          </div>
          <strong className="desk-telemetry-value">
            {formatMiB(primaryRamBytes, locale, t, 1)}
          </strong>
          <small className="desk-telemetry-meta">
            {hasModelsRam && resources?.totalRamBytes != null
              ? t("ocr.telemetry.totalAppRamDetail", {
                  value: formatMiB(resources.totalRamBytes, locale, t, 0)
                })
              : models.length === 0
                ? t("ocr.telemetry.noLocalModels")
                : t("ocr.telemetry.modelCount", {
                    count: intFmt.format(models.length)
                  })}
          </small>
        </div>
      </div>

      {showBreakdown && timings && activity ? (
        <div className="desk-telemetry-breakdown">
          <div className="desk-telemetry-stages">
            <span>
              {t("ocr.telemetry.stageCapture", {
                value: formatDurationMs(
                  timings.avgCaptureMs ?? timings.lastCaptureMs,
                  locale,
                  t
                )
              })}
            </span>
            {timings.avgFirstPassMs != null ? (
              <span>
                {t("ocr.telemetry.stagePass1", {
                  engine: firstEngineLabel,
                  value: formatDurationMs(timings.avgFirstPassMs, locale, t)
                })}
              </span>
            ) : null}
            {timings.avgSecondPassMs != null ? (
              <span>
                {t("ocr.telemetry.stagePass2", {
                  engine: secondEngineLabel,
                  value: formatDurationMs(timings.avgSecondPassMs, locale, t)
                })}
              </span>
            ) : null}
            {telemetry?.lastCropSize ? (
              <span>
                {t("ocr.telemetry.cropSize", {
                  width: intFmt.format(telemetry.lastCropSize[0]),
                  height: intFmt.format(telemetry.lastCropSize[1])
                })}
              </span>
            ) : null}
          </div>
          <div className="desk-telemetry-counters">
            <span>
              {t("ocr.telemetry.counterFrames", {
                count: intFmt.format(activity.capturedFrames)
              })}
            </span>
            <span>
              {t("ocr.telemetry.counterSkipped", {
                count: intFmt.format(activity.unchangedFrames)
              })}
            </span>
            <span>
              {t("ocr.telemetry.counterInferences", {
                count: intFmt.format(activity.inferenceCalls)
              })}
            </span>
            <span>
              {t("ocr.telemetry.counterDelivered", {
                count: intFmt.format(activity.deliveredResults)
              })}
            </span>
            {activity.skippedDuplicates > 0 ? (
              <span>
                {t("ocr.telemetry.counterDuplicates", {
                  count: intFmt.format(activity.skippedDuplicates)
                })}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {models.length > 0 ? (
        <table
          className="desk-telemetry-models"
          aria-label={t("ocr.telemetry.loadedModelsTitle")}
        >
          <thead>
            <tr>
              <th scope="col">{t("ocr.telemetry.modelColumn")}</th>
              <th scope="col">{t("ocr.telemetry.modelRamColumn")}</th>
              <th scope="col">{t("ocr.telemetry.modelFilesColumn")}</th>
              <th scope="col">{t("ocr.telemetry.modelIdleColumn")}</th>
            </tr>
          </thead>
          <tbody>
            {models.map((model) => (
              <tr key={model.id}>
                <th scope="row">
                  <span>{model.name}</span>
                  {model.detail ? <small>{model.detail}</small> : null}
                  {model.instances > 1 ? (
                    <small>
                      {t("ocr.telemetry.modelInstances", {
                        count: intFmt.format(model.instances)
                      })}
                    </small>
                  ) : null}
                </th>
                <td>{formatMiB(model.estimatedRamBytes, locale, t, 1)}</td>
                <td>{formatMiB(model.fileBytes || null, locale, t, 1)}</td>
                <td>
                  {t("ocr.telemetry.modelIdleSeconds", {
                    value: intFmt.format(model.idleSeconds)
                  })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
