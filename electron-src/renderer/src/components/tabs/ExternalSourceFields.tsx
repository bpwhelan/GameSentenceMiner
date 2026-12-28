import type { ReactNode } from 'react';
import { useTranslation } from '../../i18n';
import type { ExternalSourceField } from './miningSettingsLayout';
import { WebSocketSources, type Source } from './WebSocketSources';

type Props = {
    values: Record<string, unknown>;
    defaults?: Source[];
    disabled: boolean;
    onChangeSources: (sources: Source[]) => void;
    renderField: (path: ExternalSourceField) => ReactNode;
};

export function ExternalSourceFields({ values, defaults, disabled, onChangeSources, renderField }: Props) {
    const t = useTranslation();
    const clipboard = Boolean(values['general.use_clipboard']);
    const pauseClipboard = clipboard && !values['general.use_both_clipboard_and_websocket'];
    const sources = values['general.websocket_sources'];

    return (
        <div className="mining-dashboard external-source-fields">
            <section className="mining-card">
                <div className="mining-card-head">
                    <h2>{t('mining.sections.input')}</h2>
                </div>
                <div className="mining-card-body mining-key-toggles">
                    {renderField('general.use_websocket')}
                    {renderField('general.use_clipboard')}
                    {clipboard && renderField('general.use_both_clipboard_and_websocket')}
                    <p className="mining-card-desc">
                        {t(pauseClipboard ? 'mining.clipboardHint' : 'mining.inputHint')}
                    </p>
                </div>
            </section>
            <section className="mining-card external-websocket-sources">
                <div className="mining-card-head">
                    <h2>{t('mining.cards.websocketSources')}</h2>
                    <span className="mining-global" data-tip={t('mining.globalHint')}>{t('mining.global')}</span>
                </div>
                <div className="mining-card-body">
                    <WebSocketSources
                        id="mining-field-general.websocket_sources"
                        label={t('mining.fields.general_websocket_sources')}
                        sources={Array.isArray(sources) ? sources : []}
                        defaults={defaults}
                        outputPorts={[Number(values['general.single_port']), Number(values['advanced.direct_websocket_port'])]}
                        disabled={disabled}
                        onChange={onChangeSources}
                    />
                </div>
            </section>
            <section className="mining-card">
                <div className="mining-card-head">
                    <h2>{t('mining.cards.unifiedPort')}</h2>
                </div>
                <div className="mining-card-body">{renderField('general.single_port')}</div>
            </section>
        </div>
    );
}
