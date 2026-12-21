import { LOCALE_CODES, ensureLocaleLoaded } from '../electron-src/renderer/src/i18n/catalog';

// jsdom exposes HTMLDialogElement but does not implement its modal lifecycle.
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.open = false; };
}

// Production Vite builds lazily split non-English locale chunks; preload all
// locales once for synchronous test assertions in Vitest.
await Promise.all(LOCALE_CODES.map((code) => ensureLocaleLoaded(code)));
