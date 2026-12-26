import { useId, useLayoutEffect, useState } from 'react';
import { useTranslation } from '../../i18n';
import { useModalDialog } from '../useModalDialog';
import { ConfirmDangerDialog, MiningIcon } from './MiningControls';

export type Source = { name: string; uri: string; enabled: boolean };

// Match text_intake/sources.rs, including host:port shorthand and the local output ports.
function address(input: string) {
    const raw = input.trim();
    const authority = raw.replace(/^wss?:\/\//i, '').split(/[/?#]/, 1)[0];
    if (!authority || authority.endsWith(':')) return null;
    try {
        const url = new URL(raw.includes('://') ? raw : 'ws://' + raw);
        return url.protocol === 'ws:' || url.protocol === 'wss:' ? url : null;
    } catch {
        return null;
    }
}

type Props = {
    id: string;
    label: string;
    sources: Source[];
    defaults?: Source[];
    outputPorts: number[];
    disabled: boolean;
    onChange: (next: Source[]) => void;
};

function SourceEditor({ sources, index, outputPorts, disabled, onChange, close }:
    Pick<Props, 'sources' | 'outputPorts' | 'disabled' | 'onChange'> & { index: number; close: () => void }) {
    const t = useTranslation();
    const ref = useModalDialog();
    const id = useId();
    const current = sources[index];
    const [name, setName] = useState(current?.name ?? '');
    const [uri, setUri] = useState(current?.uri ?? '');
    const [enabled, setEnabled] = useState(current?.enabled ?? true);
    const [submitted, setSubmitted] = useState(false);
    const url = address(uri);
    const port = url && Number(url.port || (url.protocol === 'wss:' ? 443 : 80));
    const error = !url || !port ? t('mining.invalidSource')
        : outputPorts.includes(port) ? t('mining.outputPort', { port })
        : sources.some((other, i) => i !== index && address(other.uri)?.href === url.href)
            ? t('mining.duplicateSource') : '';
    const title = current ? t('mining.editSource') : t('mining.addSource');

    return (
        <dialog ref={ref} className="mining-modal mining-source-dialog" aria-labelledby={id} onCancel={close}>
            <form onSubmit={event => {
                event.preventDefault();
                if (disabled) return;
                if (error) {
                    setSubmitted(true);
                    ref.current?.querySelector<HTMLInputElement>('input[name="uri"]')?.focus();
                    return;
                }
                const next = [...sources];
                next[index] = { ...current, name: name.trim(), uri: uri.trim(), enabled };
                onChange(next);
                close();
            }}>
                <div className="mining-modal-head"><h3 id={id}>{title}</h3><span className="mining-global">{t('mining.global')}</span></div>
                <div className="mining-modal-body">
                    <label>
                        {t('mining.uri')}
                        <input name="uri" value={uri} autoComplete="off" spellCheck={false}
                            placeholder="localhost:9001" onChange={e => setUri(e.target.value)}
                            aria-invalid={submitted && !!error} aria-describedby={id + '-hint'} />
                    </label>
                    <p id={id + '-hint'} role="status" className={submitted && error ? 'mining-source-error' : undefined}>
                        {submitted && error ? error : t('mining.sourceExample')}
                    </p>
                    <label>
                        {t('mining.sourceName')}
                        <input name="name" value={name} onChange={e => setName(e.target.value)} />
                    </label>
                    <label className="mining-source-enabled">
                        <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
                        {t('mining.enabled')}
                    </label>
                </div>
                <div className="mining-modal-foot">
                    <button type="button" onClick={close}>{t('mining.cancel')}</button>
                    <button type="submit" className="ws-primary" disabled={disabled}>
                        {current ? t('mining.saveSource') : t('mining.addSource')}
                    </button>
                </div>
            </form>
        </dialog>
    );
}

type Action = { kind: 'edit' | 'remove'; index: number } | { kind: 'reset' };

export function WebSocketSources({ id, label, sources, defaults, outputPorts, disabled, onChange }: Props) {
    const t = useTranslation();
    const [action, setAction] = useState<Action | null>(null);
    const close = () => setAction(null);
    // Close stale editors if a reload replaces or reorders the list. Other edits
    // can refresh the snapshot with an identical list while the user is typing.
    const snapshot = JSON.stringify(sources);
    useLayoutEffect(() => setAction(null), [snapshot]);
    const labelFor = (source: Source) => source.name || source.uri;
    return (
        <div className="mining-sources" role="group" aria-label={label} id={id}>
            {sources.map((source, index) => (
                <div className="mining-source-row" key={index}>
                    <label>
                        <input type="checkbox" disabled={disabled} checked={source.enabled}
                            onChange={e => onChange(sources.map((row, i) =>
                                index === i ? { ...row, enabled: e.target.checked } : row))} />
                        <span>
                            {source.name && <strong>{source.name}</strong>}
                            <span>{source.uri}</span>
                        </span>
                    </label>
                    <button type="button" className="mining-icon-btn" disabled={disabled}
                        aria-label={t('mining.editSource') + ' · ' + labelFor(source)}
                        onClick={() => setAction({ kind: 'edit', index })}>
                        <MiningIcon name="rename" size={15} />
                    </button>
                    <button type="button" className="mining-icon-btn danger" disabled={disabled}
                        aria-label={t('mining.remove') + ' ' + labelFor(source)}
                        onClick={() => setAction({ kind: 'remove', index })}>
                        <MiningIcon name="delete" size={15} />
                    </button>
                </div>
            ))}
            <div className="mining-source-footer">
                <button type="button" disabled={disabled}
                    onClick={() => setAction({ kind: 'edit', index: sources.length })}>
                    <MiningIcon name="plus" size={15} />{t('mining.addSource')}
                </button>
                {defaults && (
                    <button type="button" disabled={disabled} onClick={() => setAction({ kind: 'reset' })}>
                        {t('mining.resetSources')}
                    </button>
                )}
            </div>
            {action?.kind === 'edit' && (
                <SourceEditor index={action.index} sources={sources} outputPorts={outputPorts}
                    disabled={disabled} onChange={onChange} close={close} />
            )}
            {action?.kind === 'remove' && sources[action.index] && (
                <ConfirmDangerDialog title={t('mining.removeSource', { name: labelFor(sources[action.index]) })}
                    message={sources[action.index].uri + ' · ' + t('mining.globalHint')} cancelLabel={t('mining.cancel')} confirmLabel={t('mining.remove')}
                    onCancel={close} onConfirm={() => {
                        if (!disabled) onChange(sources.filter((_, i) => i !== action.index));
                        close();
                    }} />
            )}
            {action?.kind === 'reset' && defaults && (
                <ConfirmDangerDialog title={t('mining.resetSources')}
                    message={t('mining.replaceSources', { names: defaults.map(labelFor).join(', ') }) + ' ' + t('mining.globalHint')}
                    cancelLabel={t('mining.cancel')} confirmLabel={t('mining.resetSources')} onCancel={close}
                    onConfirm={() => {
                        if (!disabled) onChange(defaults);
                        close();
                    }} />
            )}
        </div>
    );
}
