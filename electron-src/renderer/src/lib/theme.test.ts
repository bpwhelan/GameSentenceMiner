import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CYCLE_THEMES,
  DEFAULT_THEME,
  getNextQuickTheme,
  getShowTitlebarThemeButton,
  getThemeLabel,
  setShowTitlebarThemeButton,
  THEMES,
} from './theme';

describe('shared app and overlay palettes', () => {
  it('ships the current theme definitions for every desktop theme', async () => {
    const generator = await import(pathToFileURL(resolve('scripts/sync-overlay-theme.mjs')).href);
    const shipped = await readFile(resolve('GSM_Overlay/settings/app-theme.css'), 'utf8');
    expect(shipped).toBe(await generator.buildOverlayTheme());
    for (const theme of THEMES) {
      expect(shipped).toMatch(new RegExp(`\\[data-theme="?${theme.id}"?\\]`));
    }
  });

  it('cycles through every available theme starting with featured themes', () => {
    expect(CYCLE_THEMES).toHaveLength(THEMES.length);
    expect(new Set(CYCLE_THEMES)).toEqual(new Set(THEMES.map((theme) => theme.id)));
    expect(CYCLE_THEMES.slice(0, 6)).toEqual([
      DEFAULT_THEME,
      'catppuccin-mocha',
      'dracula',
      'black',
      'nord',
      'light',
    ]);

    let current = CYCLE_THEMES[0];
    const visited = [current];
    for (let i = 0; i < CYCLE_THEMES.length; i++) {
      current = getNextQuickTheme(current);
      visited.push(current);
    }
    expect(visited).toEqual([...CYCLE_THEMES, CYCLE_THEMES[0]]);
    expect(getNextQuickTheme('unknown-theme')).toBe(CYCLE_THEMES[1]);
  });

  it('resolves labels for curated and built-in themes and tracks button visibility', () => {
    const translate = (key: string) => (key === 'settings.desktop.themeGsmDark' ? 'GSM Dark (Default)' : key);
    expect(getThemeLabel('gsm-dark', translate)).toBe('GSM Dark (Default)');
    expect(getThemeLabel('dracula', translate)).toBe('Dracula');
    expect(getThemeLabel('nord', translate)).toBe('Nord');

    expect(getShowTitlebarThemeButton()).toBe(true);
    setShowTitlebarThemeButton(false);
    expect(getShowTitlebarThemeButton()).toBe(false);
    setShowTitlebarThemeButton(true);
    expect(getShowTitlebarThemeButton()).toBe(true);
  });
});
