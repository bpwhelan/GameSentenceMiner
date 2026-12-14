import { describe, expect, it } from 'vitest';
import {
  convertToHiraganaStrict,
  findJapaneseSearchHighlights,
  matchesJapaneseSearch,
  parseJapaneseQuery,
} from './japaneseSearch';

function highlightedSlices(text: string, query: string, reading?: string): string[] {
  return findJapaneseSearchHighlights(text, query, reading).map(r => text.slice(r.start, r.end));
}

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

  it('highlights direct literal, case-insensitive, kana, halfwidth, and mixed kanji+romaji matches', () => {
    expect(highlightedSlices('Say Hello to hello!', 'hello')).toEqual(['Hello', 'hello']);
    expect(highlightedSlices('適当に選んだ。適当だ。', '適当')).toEqual(['適当', '適当']);
    expect(highlightedSlices('てきとうにやる', 'tekitou')).toEqual(['てきとう']);
    expect(highlightedSlices('テキトウだ', 'tekitou')).toEqual(['テキトウ']);
    expect(highlightedSlices('ﾃｷﾄｳだ', 'tekitou')).toEqual(['ﾃｷﾄｳ']);
    expect(highlightedSlices('ﾃﾞﾊﾞｯｸﾞする', 'debaggu')).toEqual(['ﾃﾞﾊﾞｯｸﾞ']);
    expect(highlightedSlices('てきとう に やる', 'tekitou ni')).toEqual(['てきとう に']);
    expect(highlightedSlices('適当に選んだ', '適当ni')).toEqual(['適当に']);
    expect(highlightedSlices('え、あぁ、適当でいいよ。', '   ')).toEqual([]);
  });

  it('highlights kanji words aligned with romaji and hiragana queries via stored readings', () => {
    expect(
      highlightedSlices('え、あぁ、適当でいいよ。', 'tekitou', 'え、あぁ、てきとうでいいよ。'),
    ).toEqual(['適当']);
    expect(
      highlightedSlices(
        '後世の人間の、てきとうな理由付けと曖昧な解釈によって生まれる伝説・・・・よくあることじゃないか。',
        'tekitou',
        'こうせいのにんげんの、てきとうなりゆうづけとあいまいなかいしゃくによってうまれるでんせつ・・・・よくあることじゃないか。',
      ),
    ).toEqual(['てきとう']);
    expect(
      highlightedSlices(
        '彼女に似合うやつを、適当にみつくろってやってよ。',
        'tekitou',
        'かのじょににあうやつを、てきとうにみつくろってやってよ。',
      ),
    ).toEqual(['適当']);
    expect(
      highlightedSlices(
        '彼女に似合うやつを、適当にみつくろってやってよ。',
        'niau',
        'かのじょににあうやつを、てきとうにみつくろってやってよ。',
      ),
    ).toEqual(['似合う']);
    expect(
      highlightedSlices(
        'うーん、適当に話を合わせちゃったからなぁ・・・・。',
        'tekitou',
        'うーん、てきとうにはなしをあわせちゃったからなぁ・・・・。',
      ),
    ).toEqual(['適当']);
    expect(
      highlightedSlices('それは適当に選んだ', 'tekitou ni eranda', 'それはてきとうにえらんだ'),
    ).toEqual(['適当に選んだ']);
    expect(
      highlightedSlices('それは適当に選んだ', 'eranda', 'それはてきとうにえらんだ'),
    ).toEqual(['選んだ']);
    expect(
      highlightedSlices('適当でてきとうなテキトウ', 'tekitou', 'てきとうでてきとうなてきとう'),
    ).toEqual(['適当', 'てきとう', 'テキトウ']);
    // Explicit kanji must not highlight homophones
    expect(highlightedSlices('敵党が勝った', '適当', 'てきとうがかった')).toEqual([]);
    // NFKC ellipsis expansion in reading aligns cleanly
    expect(
      highlightedSlices('あ…適当だ', 'tekitou', 'あ...てきとうだ'),
    ).toEqual(['適当']);
  });
});
