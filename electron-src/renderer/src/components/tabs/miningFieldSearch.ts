import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from '../../i18n';
import { invokeIpc } from '../../lib/ipc';
import { useFieldLabels } from './miningFieldLabels';
import { categories, fieldPage } from './miningSettingsLayout';
import { isFieldVisible } from './miningSettingsRules';
import { normalizeSettingsCatalogQuery } from './settingsCatalog';

/** Search the same labels, help and paths in both the directory and the editor. */
export function miningFieldMatcher(
    query: string,
    label: ReturnType<typeof useFieldLabels>,
    t: ReturnType<typeof useTranslation>,
) {
    const tokens = normalizeSettingsCatalogQuery(query).split(' ').filter(Boolean);
    return (path: string) => {
        const { name, help } = label(path);
        const text = normalizeSettingsCatalogQuery([
            path, name, help, ...fieldPage(path).filter(Boolean).map(key => t('mining.sections.' + key)),
        ].join(' '));
        return tokens.length > 0 && tokens.every(token => text.includes(token));
    };
}

export function useMatchingMiningFields(query: string, enabled: boolean) {
    const [paths, setPaths] = useState<string[]>();
    const t = useTranslation();
    const searching = enabled && Boolean(normalizeSettingsCatalogQuery(query));
    const label = useFieldLabels(searching);
    useEffect(() => {
        if (!searching || paths) return;
        let live = true;
        // Only retain field names. User values (which can include credentials)
        // are never part of the search index or the result descriptions.
        void invokeIpc<{ fields: { path: string }[] }>('settings.mining.read', { view: 'mining' })
            .then(snapshot => {
                if (!live || !Array.isArray(snapshot?.fields)) return;
                const searchable = snapshot.fields.map(field => field.path).filter(path => {
                    const [group] = fieldPage(path);
                    return group !== 'obs' && group in categories && isFieldVisible(path, {}, {
                        isSearch: true, isGlobalScope: false, confirmationEnabled: false, afterSession: false,
                    });
                });
                setPaths(searchable);
            })
            .catch(() => { /* The section directory remains available while the editor is offline. */ });
        return () => { live = false; };
    }, [searching, paths]);
    return useMemo(() => {
        if (!searching || !paths) return [];
        return paths.filter(miningFieldMatcher(query, label, t)).map(path => ({ path, name: label(path).name }));
    }, [paths, query, searching, label, t]);
}
