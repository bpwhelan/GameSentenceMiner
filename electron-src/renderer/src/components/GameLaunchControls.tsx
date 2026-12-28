import { type RefObject, useEffect, useRef, useState } from 'react';
import {
    normalizeGameLaunchOptions,
    type GameLaunchOptions,
    type GameLaunchResult,
    type GameLaunchStatus,
} from '../../../shared/game_launcher';
import { useTranslation } from '../i18n';
import { invokeIpc } from '../lib/ipc';
import { WorkspaceIcon } from './Workspace';
import { retainEqual, startVisiblePolling } from '../lib/visiblePolling';

const OPTIONS_POLL_MS = 5000;
const STATUS_POLL_MS = 1500;

export type GameLaunchDrafts = Map<string, { baseline: GameLaunchOptions; draft: GameLaunchOptions }>;

function sameOptions(a: GameLaunchOptions, b: GameLaunchOptions) {
    return (Object.keys(a) as (keyof GameLaunchOptions)[]).every(key => a[key] === b[key]);
}

export function GameLaunchControls({ sceneId, active, drafts }: {
    sceneId: string;
    active: boolean;
    drafts?: RefObject<GameLaunchDrafts>;
}) {
    const t = useTranslation();
    const [options, setOptions] = useState(() => normalizeGameLaunchOptions(null));
    const [draft, setDraft] = useState(options);
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(true);
    const [running, setRunning] = useState<boolean | null>(null);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState('');
    const [error, setError] = useState<GameLaunchResult | null>(null);
    const dirty = useRef(false);
    const working = useRef(false);
    const generation = useRef(0);
    const previousSceneId = useRef(sceneId);
    const refreshStatusRef = useRef<() => Promise<void>>(async () => {});
    const executableInput = useRef<HTMLInputElement>(null);
    const romInput = useRef<HTMLInputElement>(null);
    const controls = useRef<HTMLElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const advanced = useRef<HTMLDetailsElement>(null);
    const restoreFocus = useRef(false);
    const hasEdits = !sameOptions(draft, options);

    function closeOptions() {
        restoreFocus.current = true;
        setOpen(false);
    }

    useEffect(() => {
        if (!active) {
            restoreFocus.current = false;
            setOpen(false);
            return;
        }
        if (!open) {
            if (restoreFocus.current && !busy) {
                trigger.current?.focus();
                restoreFocus.current = false;
            }
            return;
        }
        const outside = (event: Event) => {
            if (!controls.current?.contains(event.target as Node)) setOpen(false);
        };
        document.addEventListener('pointerdown', outside);
        document.addEventListener('focusin', outside);
        return () => {
            document.removeEventListener('pointerdown', outside);
            document.removeEventListener('focusin', outside);
        };
    }, [active, open, busy]);

    useEffect(() => {
        if (open || !message) return;
        const timer = window.setTimeout(() => setMessage(''), 4500);
        return () => window.clearTimeout(timer);
    }, [message, open]);

    useEffect(() => {
        const current = ++generation.current;
        if (previousSceneId.current !== sceneId) {
            previousSceneId.current = sceneId;
            setRunning(null);
        }
        if (!active) return;
        working.current = false;
        setBusy(false);
        const refreshStatus = async () => {
            try {
                const status = await invokeIpc<GameLaunchStatus | null>('game-launcher.getStatus', sceneId);
                if (current === generation.current) {
                    const nextRunning = status?.running === true;
                    setRunning(nextRunning);
                    if (nextRunning) setMessage(prev => prev === 'gameLauncher.launched' ? '' : prev);
                }
            } catch {
                if (current === generation.current) {
                    setRunning(prev => prev ?? false);
                }
            }
        };
        refreshStatusRef.current = refreshStatus;
        let lastExecutablePath: string | null = null;
        const refresh = async () => {
            if (!dirty.current && !working.current) {
                try {
                    const next = normalizeGameLaunchOptions(await invokeIpc('game-launcher.getOptions', sceneId));
                    if (current === generation.current && !dirty.current && !working.current) {
                        const executableChanged = lastExecutablePath !== null && next.executablePath !== lastExecutablePath;
                        lastExecutablePath = next.executablePath;
                        setOptions(before => retainEqual(before, next));
                        const pending = drafts?.current.get(sceneId);
                        // Another window or game detection may have changed the saved launch path.
                        if (pending && sameOptions(pending.baseline, next)) {
                            dirty.current = true;
                            setDraft(pending.draft);
                        } else {
                            if (pending) {
                                drafts?.current.delete(sceneId);
                                setMessage('gameLauncher.reloaded');
                            }
                            setDraft(before => retainEqual(before, next));
                        }
                        setLoading(false);
                        if (executableChanged) void refreshStatus();
                    }
                } catch {
                    if (current === generation.current) {
                        setLoading(false);
                        setError({ success: false, code: 'failed' });
                    }
                }
            }
        };
        const stopOptions = startVisiblePolling(refresh, OPTIONS_POLL_MS);
        const stopStatus = startVisiblePolling(refreshStatus, STATUS_POLL_MS);
        return () => {
            ++generation.current;
            refreshStatusRef.current = async () => {};
            stopOptions();
            stopStatus();
        };
    }, [sceneId, active, drafts]);

    useEffect(() => {
        if (!open || loading) return;
        if (advanced.current) advanced.current.open = !!(draft.arguments || draft.launcherPath || draft.workingDirectory);
        (draft.executablePath && draft.mode === 'yuzu' && !draft.romPath ? romInput : executableInput).current?.focus();
    }, [open, loading]);

    function remember(next: GameLaunchOptions) {
        dirty.current = !sameOptions(next, options);
        if (dirty.current) drafts?.current.set(sceneId, { baseline: options, draft: next });
        else drafts?.current.delete(sceneId);
        setDraft(next);
    }

    const edit = (patch: Partial<GameLaunchOptions>) => {
        remember({ ...draft, ...patch });
        setMessage('');
        setError(null);
    };

    const perform = async (work: (current: number) => Promise<void>) => {
        if (working.current || !active) return;
        const current = generation.current;
        working.current = true;
        setBusy(true);
        setMessage('');
        setError(null);
        try { await work(current); }
        catch (problem) {
            if (current === generation.current) setError({ success: false, code: 'failed', error: String(problem) });
        } finally {
            if (current === generation.current) { working.current = false; setBusy(false); }
        }
    };

    const save = async (current: number): Promise<boolean> => {
        const result = await invokeIpc<GameLaunchResult>('game-launcher.save', sceneId, draft);
        if (current !== generation.current) return false;
        if (!result?.success) { setError(result ?? { success: false, code: 'failed' }); return false; }
        const saved = normalizeGameLaunchOptions(draft);
        dirty.current = false;
        drafts?.current.delete(sceneId);
        setOptions(saved);
        setDraft(saved);
        setLoading(false);
        setMessage('gameLauncher.saved');
        void refreshStatusRef.current();
        return true;
    };

    const launch = () => {
        if (!draft.executablePath.trim() || (draft.mode === 'yuzu' && !draft.romPath.trim())) {
            setError(null);
            setOpen(true);
            (draft.executablePath && draft.mode === 'yuzu' ? romInput : executableInput).current?.focus();
            setMessage(draft.executablePath ? 'gameLauncher.chooseRom' : 'gameLauncher.chooseExecutable');
            return;
        }
        // Never save and run a command the user hasn't had a chance to review.
        if (!open && dirty.current) {
            setOpen(true);
            return;
        }
        void perform(async current => {
            if (dirty.current && !await save(current)) return;
            if (current !== generation.current) return;
            const result = await invokeIpc<GameLaunchResult>('game-launcher.launch', sceneId);
            if (current !== generation.current) return;
            setError(result?.success ? null : result ?? { success: false, code: 'failed' });
            setMessage(result?.success ? 'gameLauncher.launched' : '');
            if (result?.success) {
                if (open) closeOptions();
                void refreshStatusRef.current();
            }
        });
    };

    const browse = (field: 'executablePath' | 'launcherPath' | 'workingDirectory' | 'romPath') => void perform(async current => {
        const selected = await invokeIpc<string | null>('game-launcher.browse', field === 'workingDirectory' ? 'directory' : field === 'romPath' ? 'rom' : 'executable');
        if (current === generation.current && selected) edit({ [field]: selected });
    });

    const fieldLabel = (name: string) => t(`gameLauncher.${name === 'executablePath' && draft.mode === 'yuzu' ? 'yuzuPath' : name}`);
    const field = (name: 'executablePath' | 'launcherPath' | 'workingDirectory' | 'romPath', id: string) => <div className="home-row">
        <label className="home-row__label" htmlFor={id}>{fieldLabel(name)}</label>
        <div className="home-row__controls">
            <input ref={name === 'executablePath' ? executableInput : name === 'romPath' ? romInput : undefined} className="home-input" id={id}
                type="text" autoComplete="off" spellCheck={false} value={draft[name]}
                placeholder={name === 'workingDirectory' ? t('gameLauncher.gameFolder') : undefined}
                onChange={event => edit({ [name]: event.target.value })} />
            <button type="button" className="home-text-btn" data-browse={name} onClick={() => browse(name)}
                aria-label={t('gameLauncher.browseField', { field: fieldLabel(name) })}>{t('gameLauncher.browse')}</button>
        </div>
    </div>;

    const feedback = error
        ? <p className="home-game-launch__error" role="alert">
            {t(`gameLauncher.errors.${error.code ?? 'failed'}`, { error: error.error ?? '' })}
        </p>
        : message ? <p className="home-section-hint" role="status">{t(message)}</p> : null;

    return <section className="home-game-launch" ref={controls} aria-label={t('gameLauncher.title')}
        onKeyDown={event => {
            if (!open || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            closeOptions();
        }}>
        <div className="home-game-launch__actions">
            {running === false && <button type="button" className="ws-primary" disabled={loading || busy || !active} onClick={launch}>
                <WorkspaceIcon name="play" />{t(busy ? 'gameLauncher.working' : 'gameLauncher.launch')}
            </button>}
            <button type="button" ref={trigger} className="home-text-btn" aria-expanded={open}
                aria-controls={open ? 'home-game-launch-options' : undefined}
                aria-label={t('gameLauncher.options')} aria-describedby={hasEdits ? 'launch-edits' : undefined}
                disabled={busy || !active} onClick={() => setOpen(value => !value)}>
                <WorkspaceIcon name={running === false ? "chevron" : "play"} />
                <span>{t('gameLauncher.options')}</span>
                {hasEdits && <i id="launch-edits" className="launch-edits" role="img" aria-label={t('gameLauncher.unsaved')} />}
            </button>
        </div>
        {open ? <form id="home-game-launch-options" className="home-game-launch__options"
            aria-labelledby="home-launch-title" onSubmit={event => {
                event.preventDefault();
                void perform(async current => { if (await save(current)) closeOptions(); });
            }}>
            <header>
                <strong id="home-launch-title">{t('gameLauncher.options')}</strong>
                <button type="button" className="home-icon-btn" aria-label={t('reader.close')} onClick={closeOptions}>
                    <WorkspaceIcon name="close" />
                </button>
            </header>
            <fieldset disabled={busy || loading || !active}>
                <div className="home-row">
                    <label className="home-row__label" htmlFor="game-launch-mode">{t('gameLauncher.mode')}</label>
                    <div className="home-row__controls">
                        <select className="home-select" id="game-launch-mode" value={draft.mode}
                            onChange={event => edit({ mode: event.target.value as GameLaunchOptions['mode'] })}>
                            <option value="executable">{t('gameLauncher.modeExecutable')}</option>
                            <option value="yuzu">{t('gameLauncher.modeYuzu')}</option>
                        </select>
                    </div>
                </div>
                {draft.mode === 'yuzu' && <p className="home-section-hint">{t('gameLauncher.yuzuHelp')}</p>}
                {field('executablePath', 'game-launch-executable')}
                {draft.mode === 'yuzu' && field('romPath', 'game-launch-rom')}
                <div className="home-row">
                    <span className="home-row__label" />
                    <div className="home-row__controls">
                        <button type="button" className="home-text-btn" onClick={() => void perform(async current => {
                            const detected = await invokeIpc<string | null>('game-launcher.detect', sceneId);
                            if (current !== generation.current) return;
                            if (detected) edit({ executablePath: detected });
                            else setMessage('gameLauncher.notDetected');
                        })}>{t('gameLauncher.detect')}</button>
                    </div>
                </div>
                <p className="home-section-hint">{t('gameLauncher.help')}</p>
                <details ref={advanced}>
                    <summary>{t('gameLauncher.advanced')}</summary>
                    <div className="home-game-launch__extra">
                        <div className="home-row">
                            <label className="home-row__label" htmlFor="game-launch-arguments">{t(draft.mode === 'yuzu' ? 'gameLauncher.yuzuArguments' : 'gameLauncher.arguments')}</label>
                            <div className="home-row__controls">
                                <input className="home-input" id="game-launch-arguments" type="text" autoComplete="off" spellCheck={false}
                                    value={draft.arguments} onChange={event => edit({ arguments: event.target.value })} />
                            </div>
                        </div>
                        {field('workingDirectory', 'game-launch-directory')}
                        <div className="home-game-launch__custom">
                            {field('launcherPath', 'game-launch-launcher')}
                            <p className="home-section-hint">{t('gameLauncher.launcherHelp')}</p>
                            {draft.launcherPath && <>
                                <div className="home-row">
                                    <label className="home-row__label" htmlFor="game-launch-launcher-arguments">{t('gameLauncher.launcherArguments')}</label>
                                    <div className="home-row__controls">
                                        <input className="home-input" id="game-launch-launcher-arguments" type="text" autoComplete="off" spellCheck={false}
                                            aria-describedby="game-launch-template-hint" value={draft.launcherArguments}
                                            onChange={event => edit({ launcherArguments: event.target.value })} />
                                    </div>
                                </div>
                                <p id="game-launch-template-hint" className="home-section-hint">{t('gameLauncher.templateHelp')}</p>
                            </>}
                        </div>
                        <p className="home-section-hint">{t('gameLauncher.userLaunchHelp')}</p>
                    </div>
                </details>
            </fieldset>
            <footer>
                {feedback}
                <div className="home-game-launch__actions">
                    <button type="button" className="home-text-btn" disabled={busy} onClick={() => {
                        remember(options); closeOptions(); setError(null); setMessage('');
                    }}>{t('gameLauncher.cancel')}</button>
                    <button type="submit" className={running === false ? "home-text-btn" : "ws-primary"}
                        disabled={busy || loading || !active}>{t('gameLauncher.save')}</button>
                    {running === false && <button type="button" className="ws-primary" disabled={busy || loading || !active} onClick={launch}>
                        {t(busy ? 'gameLauncher.working' : hasEdits ? 'gameLauncher.saveAndLaunch' : 'gameLauncher.launch')}
                    </button>}
                </div>
            </footer>
        </form> : feedback && <div className="home-game-launch__feedback">
            {feedback}
            <button type="button" className="home-icon-btn" aria-label={t('reader.dismiss')}
                onClick={() => { setMessage(''); setError(null); trigger.current?.focus(); }}>
                <WorkspaceIcon name="close" />
            </button>
        </div>}
    </section>;
}
