import { useCallback, useEffect, useRef, useState } from "react";
import { StarterDictionary } from "../StarterDictionary";
import { useTranslation } from "../../i18n";
import { invokeIpc, onIpc } from "../../lib/ipc";

export const DICTIONARY_READERS = ["yomitan", "owotan", "hachidori"] as const;
export type DictionaryReader = (typeof DICTIONARY_READERS)[number];

type BrowserSource = {
  browser: string;
  profile: string;
  directory: string;
  id: string;
  reader: DictionaryReader;
  direct: boolean;
};

export type DictionaryState = {
  reader: DictionaryReader;
  browserImport: {
    supported: boolean;
    selection: Partial<Record<DictionaryReader, string>>;
  };
};

function isDictionaryReader(value: unknown): value is DictionaryReader {
  return value === "yomitan" || value === "owotan" || value === "hachidori";
}

export function useDictionaryReader(active: boolean) {
  const [settings, setSettings] = useState<DictionaryState>();
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++revision.current;
    const next = await invokeIpc<DictionaryState | null>("dictionary.settings");
    if (request === revision.current && next && isDictionaryReader(next.reader)) {
      setSettings(next);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const report = (reason: unknown) => setError(String(reason));
    const offSwitch = onIpc("dictionary-reader-switching", (_event, value) => {
      setSwitching(value === true);
      if (value === false) void refresh().catch(report);
    });
    const offError = onIpc("dictionary-reader-error", (_event, value) => report(value));
    setSwitching(false);
    void refresh().catch(report);
    return () => {
      ++revision.current;
      offSwitch();
      offError();
    };
  }, [active, refresh]);

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }, []);

  const reader: DictionaryReader = settings?.reader ?? "yomitan";
  const unavailable = busy || switching || !settings;

  const selectReader = useCallback((next: DictionaryReader) => {
    if (next === settings?.reader) return;
    setSwitching(true);
    void run(async () => {
      try {
        await invokeIpc("dictionary.select", next);
        await refresh();
      } catch (reason) {
        setSwitching(false);
        throw reason;
      }
    });
  }, [refresh, run, settings?.reader]);

  const openReaderSettings = useCallback(() => {
    void run(async () => {
      await invokeIpc("dictionary.openSettings");
    });
  }, [run]);

  return {
    settings,
    reader,
    busy,
    switching,
    unavailable,
    error,
    refresh,
    run,
    selectReader,
    openReaderSettings,
  };
}

export function DictionarySettings({ active }: { active: boolean }) {
  const t = useTranslation();
  const readerName = (reader: DictionaryReader) => t(`onboarding.${reader}`);
  const {
    settings,
    reader,
    switching,
    unavailable,
    error,
    refresh,
    run,
    selectReader,
    openReaderSettings,
  } = useDictionaryReader(active);
  const [sources, setSources] = useState<BrowserSource[]>();
  const [source, setSource] = useState<BrowserSource>();

  async function scan(channel: "dictionary.browserSources" | "dictionary.browseProfile") {
    const found = await invokeIpc<BrowserSource[] | null>(channel);
    if (!found) return;
    setSources(found);
    setSource(undefined);
  }

  return <div className="settings-form-width dictionary-preferences">
    {!switching && settings && <section className="ws-section">
      <StarterDictionary key={reader} active={active} />
    </section>}
    <section className="ws-section dictionary-reader">
      <label className="input-group">
        <span>{t("settings.dictionary.reader")}</span>
        <select className="select" value={reader} disabled={unavailable} onChange={event => {
          selectReader(event.currentTarget.value as DictionaryReader);
        }}>
          {DICTIONARY_READERS.map(name => (
            <option key={name} value={name}>{readerName(name)}</option>
          ))}
        </select>
      </label>
      <p>{t(`onboarding.${reader}Hint`)}</p>
      <div className="ws-header-actions">
        <button className="btn btn-sm" disabled={unavailable} onClick={openReaderSettings}>
          {t("settings.dictionary.openReader", { name: readerName(reader) })}
        </button>
        <button className="btn btn-sm" disabled={unavailable} onClick={() => void run(async () => {
          await invokeIpc("dictionary.openJitenSettings");
        })}>{t("settings.dictionary.openJiten")}</button>
      </div>
      {reader === "owotan" && <p>{t("settings.dictionary.owotanImport")}</p>}
      {switching && <p role="status">{t("onboarding.switching")}</p>}
    </section>
    {settings?.browserImport?.supported && <section className="ws-section">
      <h2>{t("settings.dictionary.browserImport")}</h2>
      <p>{t("settings.dictionary.browserHint")}</p>
      <div className="ws-header-actions">
        <button className="btn btn-sm" disabled={unavailable} onClick={() => void run(() => scan("dictionary.browserSources"))}>
          {t("settings.dictionary.scan")}
        </button>
        <button className="btn btn-sm" disabled={unavailable} onClick={() => void run(() => scan("dictionary.browseProfile"))}>
          {t("settings.dictionary.browse")}
        </button>
      </div>
      {sources?.length === 0 && <p role="status">{t("settings.dictionary.noSources")}</p>}
      {sources && sources.length > 0 && <label className="input-group">
        <span>{t("settings.dictionary.source")}</span>
        <select className="select" disabled={unavailable} value={source ? sources.indexOf(source) : ""}
          onChange={event => setSource(event.currentTarget.value === "" ? undefined : sources[Number(event.currentTarget.value)])}>
          <option value="">{t("settings.dictionary.chooseSource")}</option>
          {sources.map((item, index) => <option key={`${item.directory}|${item.id}`} value={index}>
            {t("settings.dictionary.sourceLabel", {
              browser: item.browser || t("settings.dictionary.customProfile"),
              profile: item.profile,
              name: readerName(item.reader),
            })}
          </option>)}
        </select>
      </label>}
      {source && (source.direct ? <>
        <p>{t("settings.dictionary.importHint", { name: readerName(source.reader) })}</p>
        <button className="btn btn-sm btn-primary" disabled={unavailable} onClick={() => void run(async () => {
          await invokeIpc("dictionary.importBrowser", { directory: source.directory, id: source.id });
          await refresh();
        })}>{t("settings.dictionary.importAction")}</button>
      </> : <p>{t("settings.dictionary.firefoxHint")}</p>)}
      {(["yomitan", "hachidori"] as const).filter(name => settings.browserImport.selection[name]).map(name =>
        <button key={name} className="btn btn-sm" disabled={unavailable} onClick={() => void run(async () => {
          await invokeIpc("dictionary.useOriginal", name);
          await refresh();
        })}>{t("settings.dictionary.useOriginal", { name: readerName(name) })}</button>
      )}
    </section>}
    {error && <p className="alert alert-error" role="alert">{t("settings.dictionary.error", { message: error })}</p>}
  </div>;
}
