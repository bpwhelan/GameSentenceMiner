import { describe, expect, it } from 'vitest';
import {
  convertToHiraganaStrict,
  matchesJapaneseSearch,
  parseJapaneseQuery,
} from './japaneseSearch';

describe('japaneseSearch', () => {
  it('converts Hepburn and IME romaji accurately while rejecting English words', () => {
    expect(convertToHiraganaStrict('tekitou')).toBe('てきとう');
    expect(convertToHiraganaStrict('tekitou ni')).toBe('てきとうに');
    expect(convertToHiraganaStrict('gakkou')).toBe('がっこう');
    expect(convertToHiraganaStrict('kitte')).toBe('きって');
    expect(convertToHiraganaStrict('matcha')).toBe('まっちゃ');
    expect(convertToHiraganaStrict('konnichiwa')).toBe('こんにちわ');
    expect(convertToHiraganaStrict('konna')).toBe('こんな');
    expect(convertToHiraganaStrict('annai')).toBe('あんない');
    expect(convertToHiraganaStrict('hon')).toBe('ほん');
    expect(convertToHiraganaStrict('honn')).toBe('ほん');
    expect(convertToHiraganaStrict("hon'ya")).toBe('ほんや');
    expect(convertToHiraganaStrict('shimbun')).toBe('しんぶん');
    expect(convertToHiraganaStrict('ge-mu')).toBe('げーむ');
    expect(convertToHiraganaStrict('テキトウ')).toBe('てきとう');
    expect(convertToHiraganaStrict('ﾃｷﾄｳ')).toBe('てきとう');
    expect(convertToHiraganaStrict('test')).toBeNull();
    expect(convertToHiraganaStrict('cat')).toBeNull();
    expect(convertToHiraganaStrict('tekit')).toBeNull();
  });

  it('matches romaji and hiragana against kanji readings without homophone leaks on explicit kanji', () => {
    expect(matchesJapaneseSearch('それは適当に選んだ', 'tekitou', 'それはてきとうにえらんだ')).toBe(true);
    expect(matchesJapaneseSearch('それは適当に選んだ', 'てきとう', 'それはてきとうにえらんだ')).toBe(true);
    expect(matchesJapaneseSearch('それは適当に選んだ', 'tekitou ni eranda', 'それはてきとうにえらんだ')).toBe(true);
    expect(matchesJapaneseSearch('テキトウにやる', 'tekitou')).toBe(true);
    expect(matchesJapaneseSearch('適当に選んだ', '適当ni')).toBe(true);

    // Explicit kanji must not match unrelated homophones via reading
    expect(parseJapaneseQuery('適当').readingHiragana).toBeNull();
    expect(matchesJapaneseSearch('敵党が勝った', '適当', 'てきとうがかった')).toBe(false);
    expect(matchesJapaneseSearch('適当な選択', '適当', 'てきとうなせんたく')).toBe(true);
  });
});
