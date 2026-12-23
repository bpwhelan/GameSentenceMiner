import { describe, expect, it } from 'vitest';

import {
    getBasicStabilityOcr,
    getDefaultStabilityOcr,
    replaceRetiredOcrEngine,
    withBasicOcrPlatformDefaults,
} from './ocr_defaults.js';

describe('OCR platform defaults', () => {
    it.each(['win32', 'darwin', 'linux'])('uses local ScreenAI on %s', (platform) => {
        expect(getDefaultStabilityOcr(platform)).toBe('screenai');
    });

    it('migrates retired VOCR engines to MIDA equivalents', () => {
        expect(replaceRetiredOcrEngine('vitaocr', 'main')).toBe('mida_vocr');
        expect(replaceRetiredOcrEngine('vitaocr', 'stability')).toBe('mida_vocr');
        expect(replaceRetiredOcrEngine('vocr_detector', 'stability')).toBe('mida_detector');
        expect(replaceRetiredOcrEngine('vocr_detector', 'main')).toBe('mida_vocr');
        expect(replaceRetiredOcrEngine('vocr_lens', 'main')).toBe('screenai');
        expect(
            withBasicOcrPlatformDefaults(
                { advancedMode: true, ocr1: 'vocr_detector', ocr2: 'vitaocr' },
                'win32'
            )
        ).toEqual({
            advancedMode: true,
            ocr1: 'mida_detector',
            ocr2: 'mida_vocr',
        });
        expect(
            withBasicOcrPlatformDefaults(
                { advancedMode: false, basicOcrEngine: 'vitaocr', ocr1: 'vitaocr', ocr2: 'vitaocr' },
                'win32'
            )
        ).toEqual({
            advancedMode: false,
            basicOcrEngine: 'vitaocr',
            ocr1: 'mida_vocr',
            ocr2: 'mida_vocr',
        });
    });

    it('overrides stored engines in basic mode', () => {
        expect(
            withBasicOcrPlatformDefaults(
                { advancedMode: false, ocr1: 'oneocr', ocr2: 'bing' },
                'win32'
            )
        ).toEqual({
            advancedMode: false,
            ocr1: 'screenai',
            ocr2: 'screenai',
        });
    });

    it('preserves explicitly selected advanced engines', () => {
        const config = { advancedMode: true, ocr1: 'oneocr', ocr2: 'bing' };

        expect(withBasicOcrPlatformDefaults(config, 'win32')).toBe(config);
    });

    it.each(['win32', 'darwin', 'linux'])('migrates legacy online opt-in on %s', (platform) => {
        const config = { advancedMode: false, ocr1: 'oneocr', ocr2: 'glens', useOnlineOcr: true };
        expect(withBasicOcrPlatformDefaults(config, platform)).toEqual({
            ...config, ocr1: 'screenai', ocr2: 'glens',
        });
        expect(withBasicOcrPlatformDefaults({ ...config, useOnlineOcr: false }, platform).ocr2).toBe('screenai');
    });

    it.each([
        ['screenai', 'screenai'],
        ['glens', 'screenai'],
        ['oneocr', 'oneocr'],
        ['meikiocr', 'meikiocr'],
        ['mida_vocr', 'mida_vocr'],
    ] as const)('pairs basic engine %s with stability engine %s', (basicEngine, expectedStability) => {
        expect(getBasicStabilityOcr(basicEngine)).toBe(expectedStability);
        expect(
            withBasicOcrPlatformDefaults(
                {
                    advancedMode: false,
                    basicOcrEngine: basicEngine,
                    useOnlineOcr: basicEngine === 'glens',
                    ocr1: 'bing',
                    ocr2: 'gvision',
                },
                'win32'
            )
        ).toEqual({
            advancedMode: false,
            basicOcrEngine: basicEngine,
            useOnlineOcr: basicEngine === 'glens',
            ocr1: expectedStability,
            ocr2: basicEngine,
        });
    });
});
