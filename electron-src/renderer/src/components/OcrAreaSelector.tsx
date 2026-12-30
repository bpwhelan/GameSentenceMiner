import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from '../i18n';
import { invokeIpc, onIpc } from '../lib/ipc';
import { startVisiblePolling } from '../lib/visiblePolling';
import './OcrAreaSelector.css';

type Point = [number, number];
type Bounds = [number, number, number, number];
const modes = ['normal', 'exclusion', 'secondary', 'blackHole'] as const;
type Mode = typeof modes[number];
type Flags = { excluded?: boolean; secondary?: boolean; blackHole?: boolean };
export type SelectorArea = Flags & { xywh: Bounds; monitor?: number; priority?: number };
type Area = SelectorArea;
export type SelectorLayout = { rects: Area[]; priorityEnabled: boolean };
type Frame = SelectorLayout & { image: string; width: number; height: number; monitor?: number; scene?: string };
type Options = { obs: boolean; single: boolean; monitorOnly: boolean; overlay?: boolean; live: boolean; help: boolean };
type Action = { index: number; before?: Area[]; after?: Area[] } | { priorityEnabled: boolean };
type Menu = { x: number; y: number; hits: number[] };
const modeFlags: Record<Mode, Flags> = {
    normal: {}, exclusion: { excluded: true }, secondary: { secondary: true }, blackHole: { blackHole: true },
};
const glyphs: Record<Mode, string> = { normal: '🟢', exclusion: '🟠', secondary: '🟣', blackHole: '⬛' };
const colors: Record<Mode, string> = { normal: '#0f0', exclusion: '#ffa500', secondary: '#800080', blackHole: '#000' };

function kind(area: Flags): Mode {
    if (area.blackHole) return 'blackHole';
    if (area.excluded) return 'exclusion';
    if (area.secondary) return 'secondary';
    return 'normal';
}

function bounds([x, y]: Point, [endX, endY]: Point): Bounds {
    return [Math.min(x, endX), Math.min(y, endY), Math.abs(x - endX), Math.abs(y - endY)];
}

function hits(areas: Area[], [x, y]: Point) {
    return areas.flatMap(({ xywh: [left, top, w, h] }, i) => (
        x >= left && y >= top && x <= left + w && y <= top + h ? [i] : []
    ));
}

function flagsForDrag(options: Options, mode: Mode | null, event: ReactPointerEvent): Flags {
    if (mode) return modeFlags[mode];
    if (options.overlay) return { excluded: event.shiftKey };
    if (options.monitorOnly) return {};
    if (event.ctrlKey && event.altKey) return { blackHole: true };
    return { secondary: event.ctrlKey, excluded: event.shiftKey };
}

function apply(layout: SelectorLayout, action: Action, reverse = false): SelectorLayout {
    if ('priorityEnabled' in action) {
        return { ...layout, priorityEnabled: reverse ? !action.priorityEnabled : action.priorityEnabled };
    }
    const remove = reverse ? action.after : action.before;
    const insert = reverse ? action.before : action.after;
    const rects = [...layout.rects];
    rects.splice(action.index, remove?.length ?? 0, ...(insert ?? []));
    return { ...layout, rects };
}

export class AreaSaveConflict extends Error {
    constructor(message: string, readonly revision: string) {
        super(message);
    }
}

export interface InlineSelectorHost {
    load: () => Promise<{help: boolean; capture: Frame}>;
    save: (layout: SelectorLayout, overwriteRevision?: string) => Promise<void>;
    close: (saved: boolean) => void;
    refresh: () => void;
}

export function OcrAreaSelector({ active = true, host, preview, autoRefresh: viewerAutoRefresh, onAutoRefreshChange }: {
    active?: boolean;
    host?: InlineSelectorHost;
    autoRefresh?: boolean;
    onAutoRefreshChange?: (enabled: boolean) => void;
    preview?: {imageData: string; width: number; height: number};
} = {}) {
    const t = useTranslation();
    const [options, setOptions] = useState<Options>();
    const [frame, setFrame] = useState<Frame>();
    const [image, setImage] = useState('');
    const [captureNonce, retry] = useState(0);
    const [layout, setLayout] = useState<SelectorLayout>({ rects: [], priorityEnabled: false });
    const { rects: areas, priorityEnabled } = layout;
    const canPrioritize = options && !options.overlay && !options.monitorOnly && !options.single;
    const [draft, setDraft] = useState<Area>();
    const [mode, setMode] = useState<Mode | null>(null);
    const [menu, setMenu] = useState<Menu>();
    const [highlight, setHighlight] = useState(-1);
    const [help, setHelp] = useState(true);
    const [dimHelp, setDimHelp] = useState(false);
    const [live, setLive] = useState(Boolean(host));
    const [autoRefresh, setAutoRefresh] = useState(false);
    const [error, setError] = useState<Error>();
    const conflict = error instanceof AreaSaveConflict ? error : undefined;
    const [closing, setClosing] = useState(false);
    const [stageSize, setStageSize] = useState<Point>([0, 0]);
    const stage = useRef<HTMLDivElement>(null);
    const imageBox = useRef<HTMLDivElement>(null);
    const priorityList = useRef<HTMLDivElement>(null);
    const menuBox = useRef<HTMLDivElement>(null);
    const helpBox = useRef<HTMLElement>(null);
    const undo = useRef<Action[]>([]);
    const redo = useRef<Action[]>([]);
    const drag = useRef<{ start: Point; origin: Point; flags: Flags; id: number } | undefined>(undefined);
    const longPress = useRef<number | undefined>(undefined);
    const liveTimer = useRef<number | undefined>(undefined);
    const refreshing = useRef(false);
    const finishing = useRef(false);
    const initialLayout = useRef(layout);
    const layoutRef = useRef(layout);
    const modeLabel = (id: Mode) => options?.overlay && id === 'normal'
        ? t('nativeDialogs.area.overlayInclude') : t(`nativeDialogs.area.modes.${id}`);
    const areaLabel = (area: Area) => priorityEnabled && area.priority
        ? t('nativeDialogs.area.priority', { priority: area.priority }) : modeLabel(kind(area));
    const report = useCallback((e: unknown) => setError(e instanceof Error ? e : new Error(String(e))), []);
    const reportSaveError = useCallback((e: unknown) => {
        // Close and Escape normally flush Auto-Send. After a failed write they
        // must let the user discard the draft without retrying that same save.
        if (host) {
            window.clearTimeout(liveTimer.current);
            setLive(false);
        }
        report(e);
    }, [host, report]);
    const requestedTitle = options?.overlay && frame?.scene
        ? t('nativeDialogs.area.overlayTitle', { scene: frame.scene })
        : t(options?.single ? 'nativeDialogs.area.addTitle' : 'nativeDialogs.area.title');

    useEffect(() => {
        let active = true;
        setError(undefined);
        const load = async () => {
            let capture: Frame;
            if (host) {
                const layout = await host.load();
                if (!active) return;
                setOptions({obs:true, single:false, monitorOnly:false, live:false, help:layout.help});
                setHelp(layout.help);
                capture = layout.capture;
            } else {
                const next = await invokeIpc<Options>('ocrArea.options');
                if (!active) return;
                setOptions(next);
                setLive(next.live);
                setHelp(next.help);
                capture = await invokeIpc<Frame>('ocrArea.capture');
                if (!active) return;
            }
            undo.current = capture.rects.map((area, index) => ({ index, after: [area] }));
            redo.current = [];
            initialLayout.current = { rects: capture.rects, priorityEnabled: capture.priorityEnabled === true };
            layoutRef.current = initialLayout.current;
            setLayout(initialLayout.current);
            setImage(capture.image);
            setFrame(capture);
        };
        void load().catch((e) => { if (active) report(e); });
        return () => { active = false; };
    }, [captureNonce, host, report]);
    useEffect(() => {
        if (!host) void invokeIpc('ocrArea.title', requestedTitle).catch(() => {});
    }, [host, requestedTitle]);
    useEffect(() => {
        if (!stage.current) return;
        const observer = new ResizeObserver(([entry]) => {
            setStageSize([entry.contentRect.width, entry.contentRect.height]);
        });
        observer.observe(stage.current);
        return () => observer.disconnect();
    }, []);
    useLayoutEffect(() => {
        if (!menu || !menuBox.current) return;
        const element = menuBox.current;
        const bounds = element.parentElement!.getBoundingClientRect();
        element.style.left = `${Math.max(0, Math.min(menu.x - bounds.left, bounds.width - element.offsetWidth))}px`;
        element.style.top = `${Math.max(0, Math.min(menu.y - bounds.top, bounds.height - element.offsetHeight))}px`;
        element.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    }, [menu]);
    useEffect(() => () => {
        window.clearTimeout(longPress.current);
        window.clearTimeout(liveTimer.current);
    }, []);

    const refresh = useCallback(async (manual: boolean) => {
        if (host) { host.refresh(); return; }
        if (refreshing.current || finishing.current) return;
        refreshing.current = true;
        try {
            const url = await invokeIpc<string>('ocrArea.refresh');
            const next = new Image();
            next.src = url;
            await next.decode();
            setImage(url);
            if (manual) setError(undefined);
        } catch (e) {
            if (manual) report(e);
        } finally {
            refreshing.current = false;
        }
    }, [host, report]);
    useEffect(() => {
        if (host || !frame || !autoRefresh) return;
        return startVisiblePolling(() => refresh(false), 1000, 'refresh', false);
    }, [autoRefresh, frame, refresh, host]);

    const liveSave = useCallback(() => {
        window.clearTimeout(liveTimer.current);
        if (finishing.current) return;
        if (host) void host.save(layoutRef.current).then(() => setError(undefined), reportSaveError);
        else void invokeIpc('ocrArea.save', layoutRef.current).catch(report);
    }, [host, report, reportSaveError]);

    const finish = useCallback(async (save: boolean, single?: Area, overwriteRevision?: string) => {
        if (finishing.current) return;
        if (save && conflict && !overwriteRevision) return;
        finishing.current = true;
        window.clearTimeout(liveTimer.current);
        setClosing(true);
        const current = layoutRef.current;
        try {
            if (host) {
                const applyAreas = Boolean(frame && (save || (live && current !== initialLayout.current)));
                if (applyAreas) await host.save(current, overwriteRevision);
                host.close(applyAreas);
            } else if (!frame || (options?.single && !single)) await invokeIpc('ocrArea.cancel');
            else await invokeIpc(save || live ? 'ocrArea.finish' : 'ocrArea.dismiss', single ? { rects: [single] } : current);
        } catch (e) {
            reportSaveError(e);
            finishing.current = false;
            setClosing(false);
        }
    }, [host, frame, live, options?.single, conflict, reportSaveError]);

    useEffect(() => host ? undefined : onIpc('ocrArea.requestClose', () => void finish(false)), [finish, host]);

    function update(next: SelectorLayout) {
        if (!next.priorityEnabled) setHighlight(-1);
        layoutRef.current = next;
        setLayout(next);
        if (!live) return;
        window.clearTimeout(liveTimer.current);
        liveTimer.current = window.setTimeout(liveSave, 300);
    }

    function record(action: Action) {
        undo.current.push(action);
        redo.current = [];
        update(apply(layoutRef.current, action));
    }

    function history(back: boolean) {
        const from = back ? undo.current : redo.current;
        const to = back ? redo.current : undo.current;
        const action = from.pop();
        if (!action) return;
        to.push(action);
        update(apply(layoutRef.current, action, back));
    }

    function changePriority(index: number, level: number) {
        const before = areas[index];
        const after = { ...before };
        if (level > 0) after.priority = level;
        else delete after.priority;
        record({ index, before: [before], after: [after] });
    }

    function all() {
        // Replace base areas as one edit so Undo restores the whole layout, including any hidden levels.
        const { rects, priorityEnabled } = layoutRef.current;
        const kept = rects.filter(area => kind(area) !== 'normal' || (priorityEnabled && area.priority));
        kept.push({ xywh: [0, 0, 1, 1], monitor: frame?.monitor ?? 0 });
        record({ index: 0, before: rects, after: kept });
    }

    function toggleHelp() {
        const show = !help;
        setHelp(show);
        if (!host) void invokeIpc('ocrArea.help', show).catch(report);
    }

    function closeMenu() {
        setMenu(undefined);
        setHighlight(-1);
    }

    useEffect(() => {
        if (!active) return;
        const workspace = stage.current?.closest(".ocr-selector-workspace");
        function key(event: KeyboardEvent) {
            if (workspace && event.target instanceof Node && !workspace.contains(event.target)) return;
            if (event.defaultPrevented || closing) return;
            const control = event.ctrlKey || event.metaKey;
            const code = event.key.toLowerCase();
            if (code !== 'escape' && event.target instanceof Element && event.target.closest('.ocr-selector-feed, .ocr-line-menu')) return;
            if (code === 'escape') {
                if (menu) closeMenu();
                else void finish(false);
            } else if (frame && code === 'r' && !control && options?.obs) void refresh(true);
            else if (frame && code === 'i' && !control) toggleHelp();
            else if (frame && control && !options?.single) {
                if (code === 'a') all();
                else if (code === 'z') history(!event.shiftKey);
                else if (code === 'y') history(false);
                else if (code === 's') void finish(true);
                else return;
            } else return;
            event.preventDefault();
        }
        window.addEventListener('keydown', key);
        return () => window.removeEventListener('keydown', key);
    });

    function point(x: number, y: number, clampToImage = true): Point {
        const rect = imageBox.current!.getBoundingClientRect();
        const fx = (x - rect.left) / rect.width;
        const fy = (y - rect.top) / rect.height;
        const clamp = (value: number) => Math.max(0, Math.min(1, value));
        return clampToImage ? [clamp(fx), clamp(fy)] : [fx, fy];
    }

    function pointerDown(event: ReactPointerEvent) {
        if (!frame || !options || closing || !imageBox.current || drag.current) return;
        event.preventDefault();
        // A pointer press on the canvas should return keyboard shortcuts to the editor.
        event.currentTarget.closest<HTMLElement>('.ocr-selector-workspace')?.focus({preventScroll: true});
        if (menu) { closeMenu(); return; }
        if (event.button === 1 && !options.single) { void finish(true); return; }
        const start = point(event.clientX, event.clientY, event.button === 0);
        if (event.button === 2 && !options.single) {
            const candidates = hits(areas, start);
            if (candidates.length === 1) {
                const index = candidates[0];
                record({ index, before: [areas[index]] });
            } else {
                setMenu({ x: event.clientX, y: event.clientY, hits: candidates });
            }
            return;
        }
        if (event.button !== 0) return;
        const flags = flagsForDrag(options, mode, event);
        drag.current = { start, origin: [event.clientX, event.clientY], flags, id: event.pointerId };
        event.currentTarget.setPointerCapture(event.pointerId);
        setDraft({ xywh: [...start, 0, 0], ...flags });
        if (!options.single && !hits(areas, start).length) {
            longPress.current = window.setTimeout(() => {
                const drawing = drag.current;
                if (!drawing) return;
                drag.current = undefined;
                setDraft(undefined);
                setMenu({ x: drawing.origin[0], y: drawing.origin[1], hits: [] });
            }, 1000);
        }
    }

    function pointerMove(event: ReactPointerEvent) {
        const instructions = helpBox.current?.getBoundingClientRect();
        if (instructions) setDimHelp(event.clientX >= instructions.left && event.clientX <= instructions.right
            && event.clientY >= instructions.top && event.clientY <= instructions.bottom);
        const drawing = drag.current;
        if (!drawing || drawing.id !== event.pointerId) return;
        if (Math.abs(event.clientX - drawing.origin[0]) + Math.abs(event.clientY - drawing.origin[1]) > 10)
            window.clearTimeout(longPress.current);
        setDraft({ xywh: bounds(drawing.start, point(event.clientX, event.clientY)), ...drawing.flags });
    }

    function pointerUp(event: ReactPointerEvent) {
        const drawing = drag.current;
        if (!drawing || drawing.id !== event.pointerId || !frame) return;
        clearDrag();
        const xywh = bounds(drawing.start, point(event.clientX, event.clientY));
        if (priorityList.current && Math.hypot(event.clientX - drawing.origin[0], event.clientY - drawing.origin[1]) < 4) {
            // A full-screen base area may be drawn over smaller choice or popup areas.
            const size = (i: number) => areas[i].xywh[2] * areas[i].xywh[3];
            const index = hits(areas, drawing.start).reverse()
                .filter(i => kind(areas[i]) === 'normal').sort((a, b) => size(a) - size(b))[0];
            if (index != null) {
                priorityList.current.querySelector<HTMLButtonElement>(`[data-area-index="${index}"] button:not(:disabled)`)?.focus();
                return;
            }
        }
        if (xywh[2] * frame.width < 25 || xywh[3] * frame.height < 25) return;
        const area: Area = { xywh, ...drawing.flags };
        if (options?.single) void finish(true, area);
        else record({ index: areas.length, after: [area] });
    }

    function clearDrag() {
        window.clearTimeout(longPress.current);
        drag.current = undefined;
        setDraft(undefined);
    }

    const availableModes = options?.overlay ? modes.slice(0, 2) : options?.monitorOnly ? modes.slice(0, 1) : modes;
    const display = preview ?? frame;
    const fit = display ? Math.min(stageSize[0] / display.width, stageSize[1] / display.height) : 0;
    const instructionMode = options?.single ? 'single' : options?.monitorOnly ? 'monitor' : 'standard';
    const menuAction = (callback: () => void) => { closeMenu(); callback(); };
    const putBox = (area: Area, index: number) => {
        const [x, y, w, h] = area.xywh;
        return (
            <div key={index} className={`ocr-selector-box${index === highlight ? ' highlighted' : ''}`} style={{
                left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`,
                '--area-color': colors[kind(area)],
            } as CSSProperties}>
                {canPrioritize && priorityEnabled && index >= 0 && kind(area) === 'normal' && <>
                    {!menu && <span className="ocr-selector-badge">{index + 1}</span>}
                    {!!area.priority && <span className="ocr-selector-priority">{areaLabel(area)}</span>}
                </>}
                {menu && menu.hits.includes(index) && <span className="ocr-selector-badge">{menu.hits.indexOf(index) + 1}</span>}
            </div>
        );
    };

    return (
        <main className="ocr-selector" onContextMenu={(e) => e.preventDefault()}>
            {frame && options && <header className="ocr-selector-toolbar">
                {availableModes.map((id) => <button type="button" key={id} disabled={closing}
                    title={options.overlay ? modeLabel(id) : t('nativeDialogs.area.tips.' + id)}
                    aria-pressed={(mode ?? 'normal') === id} onClick={() => setMode(mode === id ? null : id)}>{glyphs[id]} {modeLabel(id)}</button>)}
                {canPrioritize && <label className="ocr-selector-priority-toggle">
                    <input type="checkbox" checked={priorityEnabled} disabled={closing}
                        onChange={event => record({ priorityEnabled: event.currentTarget.checked })} />
                    {t('nativeDialogs.area.usePriorities')}
                </label>}
                <i />
                {options.single ? <span>{t('nativeDialogs.area.singleHint')}</span> : <>
                    <button type="button" disabled={closing} onClick={() => history(true)}>{t('nativeDialogs.area.undo')}</button>
                    <button type="button" disabled={closing} onClick={() => history(false)}>{t('nativeDialogs.area.redo')}</button>
                    <button type="button" disabled={closing} onClick={all}>{t('nativeDialogs.area.all')}</button>
                </>}
                {options.obs && <button type="button" disabled={closing} onClick={() => void refresh(true)}>{t('nativeDialogs.area.refresh')}</button>}
                <button type="button" disabled={closing} onClick={toggleHelp}>{t('nativeDialogs.area.help')}</button>
                {!options.single && !options.overlay && <>
                    <i />
                    <button type="button" className="live" disabled={closing || !!conflict} aria-pressed={live}
                        title={t('nativeDialogs.area.autoSendTip')} onClick={() => {
                            if (live) window.clearTimeout(liveTimer.current);
                            else liveSave();
                            setLive(!live);
                        }}>{t('nativeDialogs.area.autoSend')}</button>
                    {options.obs && <button type="button" className="live" disabled={closing} aria-pressed={viewerAutoRefresh ?? autoRefresh}
                        title={t('nativeDialogs.area.autoRefreshTip')} onClick={() => onAutoRefreshChange ? onAutoRefreshChange(!viewerAutoRefresh) : setAutoRefresh(!autoRefresh)}>
                        {t('nativeDialogs.area.autoRefresh')}
                    </button>}
                </>}
                <div className="ocr-selector-space" />
                {(host || options.overlay) && <button type="button" disabled={closing} onClick={() => void finish(false)}>
                    {t(live ? 'nativeDialogs.close' : 'nativeDialogs.cancel')}
                </button>}
                <button type="button" disabled={closing || !!conflict} onClick={() => void finish(!options.single)}>
                    {t(options.single ? 'nativeDialogs.cancel' : host ? 'ocr.desk.editor.save' : 'nativeDialogs.area.save')}
                </button>
            </header>}
            {frame && canPrioritize && priorityEnabled && <section className="ocr-selector-priorities">
                <p>{t('nativeDialogs.area.priorityHelp')}</p>
                <div ref={priorityList} className="ocr-selector-priority-list">
                    {areas.map((area, index) => {
                        if (kind(area) !== 'normal') return null;
                        const level = area.priority ?? 0;
                        const number = index + 1;
                        return <div key={index} data-area-index={index} className="ocr-selector-priority-control"
                            onPointerEnter={() => setHighlight(index)} onPointerLeave={() => setHighlight(-1)}
                            onFocus={() => setHighlight(index)} onBlur={() => setHighlight(-1)}>
                            <strong>#{number}</strong>
                            <button type="button" disabled={closing || level === 0}
                                aria-label={t('nativeDialogs.area.decreasePriority', { number })}
                                onClick={() => changePriority(index, level - 1)}>−</button>
                            <output>{areaLabel(area)}</output>
                            <button type="button" disabled={closing || level === 255}
                                aria-label={t('nativeDialogs.area.increasePriority', { number })}
                                onClick={() => changePriority(index, level + 1)}>+</button>
                        </div>;
                    })}
                </div>
            </section>}
            <div ref={stage} className="ocr-selector-stage" onPointerDown={pointerDown} onPointerMove={pointerMove}
                onPointerUp={pointerUp} onPointerCancel={clearDrag} onLostPointerCapture={clearDrag}
                onDoubleClick={(e) => {
                    if (frame && !options?.single && !hits(areas, point(e.clientX, e.clientY, false)).length) void finish(true);
                }}>
                {frame ? <>
                    <div ref={imageBox} className="ocr-selector-image" style={{ width: (display?.width ?? 0) * fit, height: (display?.height ?? 0) * fit }}>
                        <img src={preview?.imageData ?? image} alt={t('nativeDialogs.preview.screenshot')} draggable={false} />
                        <div className="ocr-selector-image-border" />
                        {areas.map(putBox)}
                        {draft && putBox(draft, -2)}
                    </div>
                    {help && <aside ref={helpBox} className={`ocr-selector-help${dimHelp ? ' dimmed' : ''}`}>
                        <strong>{requestedTitle}</strong>
                        <p>{options?.overlay ? t('nativeDialogs.area.overlayHelp')
                            : t(`nativeDialogs.area.instructions.${instructionMode}`, { monitor: frame.monitor ?? 0 })}</p>
                    </aside>}
                </> : <div className="ocr-selector-progress">
                    <p role="status">{error?.message || t('nativeDialogs.area.capturing')}</p>
                    <div>
                        {error && <button type="button" onClick={() => retry((n) => n + 1)}>{t('nativeDialogs.area.retry')}</button>}
                        <button type="button" onClick={() => void finish(false)}>{t('nativeDialogs.cancel')}</button>
                    </div>
                </div>}
            </div>
            {frame && error && <div className="ocr-selector-error" role="alert">
                {error.message}
                {conflict && <button type="button" disabled={closing} onClick={() => void finish(true, undefined, conflict.revision)}>
                    {t('ocr.desk.editor.overwrite')}
                </button>}
            </div>}
            {menu && <div className="ocr-selector-menu-dismiss" onPointerDown={closeMenu}>
                <div className="ocr-selector-menu" ref={menuBox} role="menu" onPointerDown={(e) => e.stopPropagation()}>
                    {menu.hits.length ? menu.hits.map((index, order) => <button type="button" role="menuitem" key={index}
                        onFocus={() => setHighlight(index)} onPointerEnter={() => setHighlight(index)}
                        onClick={() => menuAction(() => record({ index, before: [areas[index]] }))}>
                        {t('nativeDialogs.area.delete', { number: order + 1, type: areaLabel(areas[index]) })}
                    </button>) : <>
                        {availableModes.map((id) => <button type="button" role="menuitem" key={id} onClick={() => menuAction(() => setMode(id))}>
                            {glyphs[id]} {options?.overlay ? modeLabel(id) : t(`nativeDialogs.area.draw.${id}`)}
                        </button>)}
                        <hr />
                        <button type="button" role="menuitem" disabled={!!conflict} onClick={() => menuAction(() => void finish(true))}>{t('nativeDialogs.area.save')}</button>
                        <hr />
                        <button type="button" role="menuitem" disabled={!undo.current.length} onClick={() => menuAction(() => history(true))}>{t('nativeDialogs.area.undo')}</button>
                        <button type="button" role="menuitem" disabled={!redo.current.length} onClick={() => menuAction(() => history(false))}>{t('nativeDialogs.area.redo')}</button>
                        <hr />
                        <button type="button" role="menuitem" onClick={() => menuAction(toggleHelp)}>{t('nativeDialogs.area.toggleInstructions')}</button>
                        <hr />
                        <button type="button" role="menuitem" onClick={() => menuAction(() => void finish(false))}>{t('nativeDialogs.area.quit')}</button>
                    </>}
                </div>
            </div>}
        </main>
    );
}
