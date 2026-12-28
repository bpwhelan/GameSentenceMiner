import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../i18n';
import { invokeIpc, onIpc } from '../lib/ipc';
import './NativeDialogs.css';

type Fields = [string, string][];
type Preset = { id: string; name: string; gsmFields: Fields; yomitanFields: Fields };
type Reader = 'yomitan' | 'owotan' | 'hachidori';
type SetupOptions = { activeProfile: string; presets: Preset[]; reader: Reader; initialPreset?: string };
type SetupResult = { profileChanged?: string; readerChanged?: Reader; importPending?: boolean; model?: string; profile?: string; yomitanError?: string; yomitanFields?: Fields };
type Status = { key: string; params?: Record<string, string> };

export function RecommendedAnkiSetup() {
    const t = useTranslation();
    const heading = t('nativeDialogs.anki.title');
    const [presets, setPresets] = useState<Preset[]>([]);
    const [activeProfile, setActiveProfile] = useState('');
    const [selected, setSelected] = useState('lapis');
    const [customDeck, setCustomDeck] = useState('GSM');
    const [existingDeck, setExistingDeck] = useState('');
    const deck = existingDeck || customDeck.trim();
    const [decks, setDecks] = useState<string[]>([]);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const [loadFailed, setLoadFailed] = useState(false);
    const [reader, setReader] = useState<Reader>('yomitan');
    const readerName = t(`onboarding.${reader}`);
    const [configureReader, setConfigureReader] = useState(true);
    const [actual, setActual] = useState<Fields>();
    const [phase, setPhase] = useState<'install' | 'finish' | 'again' | 'done'>('install');
    const doneButton = useRef<HTMLButtonElement>(null);
    const complete = phase === 'done';
    const [busy, setBusy] = useState(false);
    const inFlight = useRef(false);
    const [status, setStatus] = useState<Status | null>(null);
    const preset = presets.find((item) => item.id === selected);
    const mapping = actual ?? preset?.yomitanFields ?? [];
    const reportError = (error: unknown) => setStatus({ key: 'error', params: { error: String(error) } });

    useEffect(() => {
        let live = true;
        setLoadFailed(false);
        void invokeIpc<SetupOptions>('recommendedAnki.read').then((data) => {
            if (!live) return;
            if (!data?.presets?.length || !data.activeProfile) { setLoadFailed(true); return; }
            setActiveProfile(data.activeProfile);
            setReader(data.reader);
            setConfigureReader(data.reader !== 'hachidori');
            setPresets(data.presets);
            const preferred = data.initialPreset ?? 'lapis';
            setSelected(data.presets.find(item => item.id === preferred)?.id ?? data.presets[0].id);
        }).catch(() => { if (live) setLoadFailed(true); });
        return () => { live = false; };
    }, [loadAttempt]);
    useEffect(() => { if (complete && !busy) doneButton.current?.focus(); }, [complete, busy]);
    useEffect(() => { void invokeIpc('recommendedAnki.title', heading).catch(() => {}); }, [heading]);
    useEffect(() => onIpc('recommendedAnki.configuringYomitan', () =>
        setStatus({ key: 'configuringYomitan' })), []);

    async function run(work: () => Promise<void>) {
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(true);
        try { await work(); }
        catch (error) { reportError(error); }
        finally {
            inFlight.current = false;
            setBusy(false);
        }
    }

    const close = () => {
        if (!inFlight.current) void invokeIpc('recommendedAnki.close').catch(reportError);
    };

    const check = () => run(async () => {
        setStatus({ key: 'checking' });
        const names = await invokeIpc<string[]>('recommendedAnki.check');
        setDecks(names);
        // Refreshing the list must never silently pick a different deck.
        if (names.includes(deck)) {
            setExistingDeck(deck);
        } else {
            setCustomDeck(deck);
            setExistingDeck('');
        }
        setStatus({ key: phase === 'finish' ? 'pending' : 'connected' });
    });

    const install = () => run(async () => {
        setStatus({ key: phase === 'finish' ? 'checkingImport' : 'preparing' });
        const result = await invokeIpc<SetupResult>('recommendedAnki.install', {
            preset: selected, deck, profile: activeProfile, reader, yomitan: configureReader && reader !== 'hachidori'
        });
        if (result.profileChanged) {
            setActiveProfile(result.profileChanged);
            setExistingDeck('');
            setCustomDeck(deck);
            setDecks([]);
            setActual(undefined);
            setPhase('install');
            setStatus({ key: 'profileChanged', params: { profile: result.profileChanged } });
            return;
        }
        if (result.readerChanged) {
            setReader(result.readerChanged);
            setConfigureReader(false);
            setStatus({ key: 'readerChanged' });
            return;
        }
        if (result.importPending) {
            setPhase('finish');
            setStatus({ key: 'pending' });
            return;
        }
        setPhase(result.yomitanError ? 'again' : 'done');
        setActual(result.yomitanFields);
        if (result.yomitanError) setStatus({ key: 'yomitanError', params: { error: result.yomitanError } });
        else if (result.profile) setStatus({ key: 'complete', params: { profile: result.profile } });
        else setStatus({ key: 'saved', params: { model: result.model ?? '' } });
    });

    const changeChoice = () => setStatus(phase === 'finish' ? { key: 'pending' } : null);

    return (
        <main className="native-dialog recommended-anki" onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) close();
        }}>
            <div className="recommended-anki-content">
                <h1>{complete ? t('nativeDialogs.anki.ready') : heading}</h1>
                {loadFailed ? (
                    <div className="recommended-anki-load" role="alert">
                        {t('nativeDialogs.anki.loadFailed')}
                        <button type="button" onClick={() => setLoadAttempt(value => value + 1)}>{t('onboarding.retry')}</button>
                    </div>
                ) : !preset ? <p role="status">{t('onboarding.loading')}</p> : <>
                    {complete ? <>
                        <dl className="recommended-anki-result">
                            <dt>{t('home.obs.profileLabel')}</dt><dd>{activeProfile}</dd>
                            <dt>{t('nativeDialogs.anki.cardType')}</dt><dd>{preset.name}</dd>
                            <dt>{t('nativeDialogs.anki.deck')}</dt><dd>{deck}</dd>
                        </dl>
                        <section className="recommended-anki-next">
                            <h2>{t('nativeDialogs.anki.tryCard')}</h2>
                            {status?.key === 'complete' ? <>
                                <p>{t('nativeDialogs.anki.lookup', { home: t('app.tabs.home') })}</p>
                                <p>{t('nativeDialogs.anki.add', { deck })}</p>
                            </> : (
                                <p>{t('nativeDialogs.anki.manual', { deck, model: preset.name })}</p>
                            )}
                        </section>
                    </> : <>
                        <p>{t('nativeDialogs.anki.instructions')}</p>
                        <div className="recommended-anki-form">
                            <label htmlFor="anki-preset">{t('nativeDialogs.anki.cardType')}</label>
                            <select id="anki-preset" value={selected} disabled={busy} onChange={(event) => {
                                const id = event.target.value;
                                void run(async () => {
                                    await invokeIpc('recommendedAnki.reset');
                                    setSelected(id);
                                    setActual(undefined);
                                    setPhase('install');
                                    setStatus(null);
                                });
                            }}>
                                {presets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                            </select>
                            <p className="recommended-anki-description">
                                {t(`nativeDialogs.anki.description.${selected}`)}{' '}
                                <button type="button" className="native-dialog-link" disabled={busy}
                                    onClick={() => void invokeIpc('recommendedAnki.guide', selected).catch(reportError)}>
                                    {t('nativeDialogs.anki.guide')}
                                </button>
                            </p>
                            <label htmlFor={decks.length ? 'anki-decks' : 'anki-deck'}>{t('nativeDialogs.anki.deck')}</label>
                            <div className="recommended-anki-deck">
                                {decks.length > 0 && (
                                    <select id="anki-decks" value={existingDeck} disabled={busy}
                                        onChange={event => { setExistingDeck(event.target.value); changeChoice(); }}>
                                        <option value="">{t('nativeDialogs.anki.customDeck')}</option>
                                        {decks.map(name => <option key={name} value={name}>{name}</option>)}
                                    </select>
                                )}
                                {!existingDeck && <input id="anki-deck" type="text" value={customDeck} disabled={busy}
                                    aria-label={t('nativeDialogs.anki.deckName')} aria-invalid={!deck}
                                    onChange={event => { setCustomDeck(event.target.value); changeChoice(); }} />}
                                <button type="button" disabled={busy} onClick={() => void check()}>
                                    {t(decks.length ? 'nativeDialogs.anki.refresh' : 'nativeDialogs.anki.check')}
                                </button>
                            </div>
                            {!existingDeck && <p className="recommended-anki-description">
                                {t(deck ? 'nativeDialogs.anki.createDeck' : 'nativeDialogs.anki.deckRequired')}
                            </p>}
                        </div>
                        {reader === 'hachidori' ? (
                            <p>{t('nativeDialogs.anki.unsupportedReader', { reader: readerName })}</p>
                        ) : (
                            <label className="recommended-anki-check">
                                <input type="checkbox" checked={configureReader} disabled={busy}
                                    onChange={event => { setConfigureReader(event.target.checked); changeChoice(); }} />
                                {t('nativeDialogs.anki.configure', { reader: readerName })}
                            </label>
                        )}
                    </>}
                    <AnkiFieldPreview key={preset.id} preset={preset} mapping={mapping} busy={busy}
                        readerName={reader === 'hachidori' ? '' : readerName} />
                </>}
            </div>
            <footer>
                {preset && !complete && !busy && status?.key !== 'yomitanError' && (
                    <p className="recommended-anki-warning">{t('nativeDialogs.anki.overwrite', { profile: activeProfile })}</p>
                )}
                {status && <div role="status" className={`recommended-anki-status is-${status.key}`}>
                    {status.key === 'pending'
                        ? t('nativeDialogs.anki.status.pending', { action: t('nativeDialogs.anki.finish') })
                        : t(`nativeDialogs.anki.status.${status.key}`, { ...status.params, reader: readerName })}
                </div>}
                <div className="recommended-anki-actions">
                    {complete ? <>
                        <button type="button" disabled={busy} onClick={() => { setPhase('again'); setStatus(null); }}>
                            {t('nativeDialogs.anki.edit')}
                        </button>
                        <button type="button" className="anki-primary" disabled={busy} ref={doneButton} onClick={close}>
                            {t('nativeDialogs.anki.done')}
                        </button>
                    </> : <>
                        <button type="button" disabled={busy} onClick={close}>{t('nativeDialogs.close')}</button>
                        {preset && <button type="button" className="anki-primary" disabled={busy || !deck}
                            onClick={() => void install()}>{t(`nativeDialogs.anki.${phase}`)}</button>}
                    </>}
                </div>
            </footer>
        </main>
    );
}

function AnkiFieldPreview({ preset, mapping, busy, readerName }: {
    preset: Preset; mapping: Fields; busy: boolean; readerName: string;
}) {
    const t = useTranslation();
    const [tab, setTab] = useState<'gsm' | 'yomitan'>('gsm');
    const [copy, setCopy] = useState<Status | null>(null);
    useEffect(() => { setCopy(null); }, [mapping]);

    async function copyTable() {
        try {
            await invokeIpc('recommendedAnki.copy', mapping.map(([name, value]) => `${name}\t${value}`).join('\n'));
            setCopy({ key: 'copied' });
        } catch (error) {
            setCopy({ key: 'error', params: { error: String(error) } });
        }
    }

    return (
        <details className="recommended-anki-fields">
            <summary>{t('nativeDialogs.anki.review')}</summary>
            <p>{t('nativeDialogs.anki.details')}</p>
            {readerName && <p>{t('nativeDialogs.anki.yomitanDetails', { reader: readerName })}</p>}
            <div className="recommended-anki-tabs" role="group" aria-label={t('nativeDialogs.anki.review')}>
                {(['gsm', 'yomitan'] as const).map(id => (
                    <button key={id} type="button" aria-controls="recommended-anki-table"
                        aria-pressed={tab === id} onClick={() => setTab(id)}>{t(`nativeDialogs.anki.tabs.${id}`)}</button>
                ))}
            </div>
            <div className="recommended-anki-table" id="recommended-anki-table">
                <table aria-label={t(`nativeDialogs.anki.tabs.${tab}`)}>
                    <thead><tr>
                        <th>{t(tab === 'gsm' ? 'nativeDialogs.anki.gsmSetting' : 'nativeDialogs.anki.ankiField')}</th>
                        <th>{t(tab === 'gsm' ? 'nativeDialogs.anki.ankiField' : 'nativeDialogs.anki.yomitanValue')}</th>
                    </tr></thead>
                    <tbody>{(tab === 'gsm' ? preset.gsmFields : mapping).map(([name, value]) => (
                        <tr key={name}><td>{tab === 'gsm' ? t(`nativeDialogs.anki.fields.${name}`) : name}</td><td>{value}</td></tr>
                    ))}</tbody>
                </table>
            </div>
            <button type="button" disabled={busy || !mapping.length} onClick={() => void copyTable()}>{t('nativeDialogs.anki.copy')}</button>
            {copy && <p role="status">{t(`nativeDialogs.anki.status.${copy.key}`, copy.params)}</p>}
        </details>
    );
}
