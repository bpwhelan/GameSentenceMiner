export type SeasonalEvent = 'halloween' | 'christmas';

/** Seasonal effects follow the user's local calendar and never change saved preferences. */
export function getSeasonalEvent(disabled: boolean, date = new Date()): SeasonalEvent | null {
    if (disabled || !Number.isFinite(date.getTime())) return null;
    const month = date.getMonth();
    const day = date.getDate();
    if (month === 11) return 'christmas';
    // Launch-year extension: Oct 24–Nov 7, 2026. Thereafter: Oct 15–Nov 1.
    // Both end dates are inclusive in the user's local calendar.
    const launchYear = date.getFullYear() === 2026;
    const inHalloween = (month === 9 && day >= (launchYear ? 24 : 15))
        || (month === 10 && day <= (launchYear ? 7 : 1));
    return inHalloween ? 'halloween' : null;
}

export function resolveSeasonalIconStyle(style: string, event: SeasonalEvent | null): string {
    if (style !== 'gsm' || !event) return style;
    return event === 'christmas' ? 'gsm-christmas' : 'gsm-halloween';
}
