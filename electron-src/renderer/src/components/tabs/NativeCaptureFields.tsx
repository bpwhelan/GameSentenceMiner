import { useTranslation } from "../../i18n";

const presets = [
  { id: "lowPower", labelKey: "nativeReplay.lowPower", fps: 10, height: 720, crf: 28 },
  { id: "balanced", labelKey: "nativeReplay.balanced", fps: 15, height: 0, crf: 23 },
  { id: "animated", labelKey: "nativeReplay.animated", fps: 30, height: 1080, crf: 18 },
] as const;

const qualityChoices = [
  { crf: 18, labelKey: "nativeReplay.highQuality" },
  { crf: 23, labelKey: "nativeReplay.standardQuality" },
  { crf: 28, labelKey: "nativeReplay.compactQuality" },
] as const;

export function NativeCaptureFields({ values, editingDuration, change }: {
  values: Record<string, unknown>;
  editingDuration: boolean;
  change: (path: string, value: unknown, invalid?: boolean) => void;
}) {
  const t = useTranslation();
  const fps = values["native_capture.fps"];
  const height = Number(values["native_capture.max_height"]);
  const crf = Number(values["native_capture.crf"]);
  const preset = presets.find(p => p.fps === fps && p.height === height && p.crf === crf);
  const heights = [...new Set([0, 480, 720, 1080, 1440, 2160, height])].sort((a, b) => a - b);
  const seconds = values["obs.replay_buffer_duration_seconds"];
  const recording = values["obs.replay_buffer_enabled"] === true && values["obs.disable_recording"] !== true;

  function numberInput(path: string, value: unknown, max: number) {
    const number = Number(value);
    return <input type="number" min={1} max={max} step={1} required value={String(value ?? "")}
      aria-invalid={value === "" || !Number.isInteger(number) || number < 1 || number > max}
      onChange={({ currentTarget: input }) =>
        change(path, input.value === "" ? "" : input.valueAsNumber, !input.validity.valid)} />;
  }

  return <div className="native-capture-fields">
    <section className="mining-card">
      <div className="mining-card-head"><h3>{t("nativeReplay.title")}</h3></div>
      <div className="mining-card-body">
        <p>{t("nativeReplay.nextCapture")}</p>
        <label>{t("nativeReplay.videoPreset")}
          <select value={preset?.id ?? "custom"} onChange={event => {
            const selected = presets.find(p => p.id === event.target.value);
            if (!selected) return;
            change("native_capture.fps", selected.fps);
            change("native_capture.max_height", selected.height);
            change("native_capture.crf", selected.crf);
          }}>
            {!preset && <option value="custom">{t("nativeReplay.custom")}</option>}
            {presets.map(p => <option key={p.id} value={p.id}>{t(p.labelKey)}</option>)}
          </select>
        </label>
        <label>{t("nativeReplay.fps")}{numberInput("native_capture.fps", fps, 60)}</label>
        <label>{t("nativeReplay.resolution")}
          <select value={height} onChange={e => change("native_capture.max_height", Number(e.target.value))}>
            {heights.map(h => <option key={h} value={h}>
              {h === 0 ? t("nativeReplay.sourceSize") : t("nativeReplay.heightPixels", { height: h })}
            </option>)}
          </select>
        </label>
        <label>{t("nativeReplay.quality")}
          <select value={crf} onChange={e => change("native_capture.crf", Number(e.target.value))}>
            {!qualityChoices.some(q => q.crf === crf) && <option value={crf}>{t("nativeReplay.customCrf", { crf })}</option>}
            {qualityChoices.map(q => <option key={q.crf} value={q.crf}>{t(q.labelKey)}</option>)}
          </select>
        </label>
        {window.gsmEnv?.platform === "win32" && <label>{t("mining.fields.obs_capture_magpie_output")}
          <input className="mining-switch" type="checkbox" checked={values["obs.capture_magpie_output"] === true}
            onChange={e => change("obs.capture_magpie_output", e.target.checked)} />
        </label>}
        <label>{t("nativeReplay.captureAudio")}
          <input className="mining-switch" type="checkbox" checked={values["native_capture.audio"] === true}
            onChange={e => change("native_capture.audio", e.target.checked)} />
        </label>
      </div>
    </section>
    <section className="mining-card">
      <div className="mining-card-head"><h3>{t("nativeReplay.replayHeading")}</h3></div>
      <div className="mining-card-body">
        <p>{t("nativeReplay.sharedReplay")}</p>
        <label>{t("nativeReplay.enableBuffer")}
          <input className="mining-switch" type="checkbox" checked={recording} onChange={e => {
            change("obs.replay_buffer_enabled", e.target.checked);
            if (e.target.checked && values["obs.disable_recording"]) change("obs.disable_recording", false);
          }} />
        </label>
        <label>{t("nativeReplay.manageBuffer")}
          <input className="mining-switch" type="checkbox" checked={values["obs.automatically_manage_replay_buffer"] === true}
            onChange={e => change("obs.automatically_manage_replay_buffer", e.target.checked)} />
        </label>
        <label>{t("nativeReplay.bufferLength")}
          {numberInput("obs.replay_buffer_duration_seconds", editingDuration ? seconds : Math.min(Number(seconds), 3600), 3600)}
        </label>
      </div>
    </section>
  </div>;
}
