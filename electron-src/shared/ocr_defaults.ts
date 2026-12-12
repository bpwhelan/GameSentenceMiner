export type OcrPlatform = 'win32' | 'darwin' | 'linux' | string;

export const DEFAULT_LOCAL_OCR = 'screenai';
export const DEFAULT_ADVANCED_MAIN_OCR = 'glens';

export const BASIC_OCR_ENGINES = [
    'screenai',
    'glens',
    'oneocr',
    'meikiocr',
    'mida_vocr',
] as const;

export type BasicOcrEngine = (typeof BASIC_OCR_ENGINES)[number];

const BASIC_OCR_ENGINE_SET = new Set<string>(BASIC_OCR_ENGINES);

const RETIRED_OCR_ENGINES = new Set([
    'mlkitocr', 'local_llm_ocr', 'gemini', 'ocrspace', 'azure', 'easyocr', 'rapidocr',
    'groq', 'paddleocr', 'paddle_text_detector', 'opencv_east_text_detector', 'mangaocr', 'mangaocrs',
]);

export function replaceRetiredOcrEngine(engine: string): string {
    return typeof engine === 'string' && RETIRED_OCR_ENGINES.has(engine.trim().toLowerCase())
        ? DEFAULT_LOCAL_OCR : engine;
}

export function getDefaultStabilityOcr(_platform: OcrPlatform): string {
    return DEFAULT_LOCAL_OCR;
}

export function resolveBasicOcrEngine(
    basicOcrEngine?: string | null,
    useOnlineOcr = false,
): BasicOcrEngine {
    if (typeof basicOcrEngine === 'string') {
        const normalized = basicOcrEngine.trim().toLowerCase();
        if (BASIC_OCR_ENGINE_SET.has(normalized)) {
            return normalized as BasicOcrEngine;
        }
    }
    return useOnlineOcr === true ? 'glens' : DEFAULT_LOCAL_OCR;
}

export function getBasicMainOcr(
    useOnlineOcr = false,
    basicOcrEngine?: string | null,
): BasicOcrEngine {
    return resolveBasicOcrEngine(basicOcrEngine, useOnlineOcr);
}

export function getBasicStabilityOcr(basicMainOcr: BasicOcrEngine): BasicOcrEngine {
    return basicMainOcr === 'glens' ? DEFAULT_LOCAL_OCR : basicMainOcr;
}

export function withBasicOcrPlatformDefaults<
    T extends {
        advancedMode?: boolean;
        useOnlineOcr?: boolean;
        basicOcrEngine?: string;
        ocr1: string;
        ocr2: string;
    },
>(config: T, _platform: OcrPlatform): T {
    if (config.advancedMode) {
        const ocr1 = replaceRetiredOcrEngine(config.ocr1);
        const ocr2 = replaceRetiredOcrEngine(config.ocr2);
        return ocr1 === config.ocr1 && ocr2 === config.ocr2 ? config : { ...config, ocr1, ocr2 };
    }
    const mainOcr = resolveBasicOcrEngine(config.basicOcrEngine, config.useOnlineOcr);
    const stabilityOcr = getBasicStabilityOcr(mainOcr);
    return {
        ...config,
        ocr1: stabilityOcr,
        ocr2: mainOcr,
    };
}
