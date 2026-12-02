import { LanguageTransformer } from "./yomitan/language/language-transformer.js";
import { japaneseTransforms } from "./yomitan/language/ja/japanese-transforms.js";

const ja = new LanguageTransformer();
ja.addDescriptor(japaneseTransforms);
const tags = Object.keys(japaneseTransforms.conditions);
export function candidates(text) {
    const chars = Array.from(text).slice(0, 20);
    const candidates = [];
    while (chars.length) {
        const surface = chars.join("");
        for (const form of ja.transform(surface)) {
            const rules = tags.filter(tag => (ja.getConditionFlagsFromPartsOfSpeech([tag]) & form.conditions) !== 0);
            candidates.push({ surface, term: form.text, rules, inflected: form.conditions !== 0 });
            if (candidates.length === 600) return candidates;
        }
        chars.pop();
    }
    return candidates;
}
