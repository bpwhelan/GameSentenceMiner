import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildOverlayTheme } from '../../scripts/sync-overlay-theme.mjs';
import { buildQtThemePalettes } from '../../scripts/qt-theme-palettes.mjs';
import { contrastRatio } from '../../scripts/theme-contrast.mjs';
import { THEMES } from '../../electron-src/renderer/src/lib/theme.js';

describe('Qt palettes shared with the desktop', () => {
    it('converts OKLCH colors and sRGB mixes into native Qt colors', () => {
        const palettes = buildQtThemePalettes(`
            :root {
                --gsm-surface-0: var(--color-base-100);
                --gsm-surface-1: var(--color-base-200);
                --gsm-accent: var(--color-primary);
                --gsm-accent-soft: color-mix(in srgb, var(--color-primary) 15%, var(--color-base-100));
            }
            [data-theme=gsm-dark] {
                color-scheme: dark;
                --color-base-100: oklch(0% 0 0);
                --color-base-200: oklch(50% 0 0);
                --color-primary: oklch(100% 0 0);
            }
        `);
        expect(palettes['gsm-dark']).toMatchObject({
            'surface-0': '#000000', 'surface-1': '#636363', accent: '#ffffff', 'accent-soft': '#262626',
        });
    });

    it('shares readable text across desktop, overlay settings and Qt, including light themes', async () => {
        const css = await buildOverlayTheme();
        const desktop = await fs.readFile('electron-src/renderer/src/theme-contrast.css', 'utf8');
        expect(desktop).toContain('--gsm-text-muted:');
        expect(css.endsWith(desktop)).toBe(true);
        expect(contrastRatio('#000000', '#ffffff')).toBe(21);
        expect(contrastRatio('#abcdef', '#abcdef')).toBe(1);
        const palettes = buildQtThemePalettes(css);
        for (const theme of THEMES) {
            const palette = palettes[theme.id];
            const check = (label: string, surface: string, minimum = 4.5) => {
                const ratio = contrastRatio(palette[label], palette[surface]);
                expect(ratio, [theme.id, label, surface].join(' ')).toBeGreaterThanOrEqual(minimum);
            };
            const surfaces = ['surface-0', 'surface-1', 'surface-2'];
            const accents = ['accent', 'success', 'warning', 'danger'];
            for (const surface of [...surfaces, ...accents.map(role => role + '-soft')]) {
                for (const role of ['primary', 'secondary', 'muted', 'faint']) {
                    check('text-' + role, surface, theme.id === 'high-contrast' ? 7 : 4.5);
                }
            }
            for (const role of accents) {
                for (const surface of [...surfaces, role + '-soft']) check(role + '-text', surface);
            }
            check('on-accent-dark', 'accent');
            check('on-accent-dark', 'accent-hover');
        }
    });

    it('exports every theme in the desktop picker from the compiled theme source', async () => {
        const palettes = buildQtThemePalettes(await buildOverlayTheme());
        for (const theme of THEMES) {
            expect(palettes[theme.id], theme.id).toBeDefined();
        }
        expect(palettes['gsm-dark']['surface-0']).toBe('#1a1a1a');
        expect(palettes['gsm-dark'].accent).toBe('#7aa2ff');
        expect(palettes['solarized-light']['surface-0']).toBe('#fdf6e3');
        expect(palettes['high-contrast'].accent).toBe('#ffe000');
        for (const palette of Object.values(palettes) as Array<Record<string, string>>) {
            for (const [key, value] of Object.entries(palette)) {
                if (key !== 'scheme' && key !== 'id') expect(value).toMatch(/^#[0-9a-f]{6}$/);
            }
        }
        expect(JSON.parse(await fs.readFile('resources/assets/qt_themes.json', 'utf8'))).toEqual(palettes);
    });
});
