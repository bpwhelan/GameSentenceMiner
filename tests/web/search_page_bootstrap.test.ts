import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

type SearchBootstrapState = {
    query: string;
    useTokenized: boolean;
    fromDate: string;
    toDate: string;
};

type HighlightRange = {
    start: number;
    end: number;
};

type HighlightOptions = {
    reading?: string | null;
    matchedWords?: string[] | null;
    useRegex?: boolean;
    customRegex?: string;
    caseSensitive?: boolean;
};

type SearchBootstrapHooks = {
    readSearchBootstrapState: (search: string) => SearchBootstrapState;
    applySearchBootstrapState: (
        app: {
            searchInput: { value: string };
            fromDateFilter: { value: string } | null;
            toDateFilter: { value: string } | null;
            useTokenized: boolean;
            wordSearchToggle: { checked: boolean } | null;
            updateLastSeenSortOptions: (active: boolean) => void;
        },
        bootstrapState: SearchBootstrapState,
        tokenizationEnabled: boolean
    ) => void;
    findSearchHighlightRanges: (
        text: string,
        query: string,
        options?: HighlightOptions
    ) => HighlightRange[];
    highlightSearchText: (
        text: string,
        query: string,
        options?: HighlightOptions
    ) => string;
};

function loadSearchBootstrapHooks(): SearchBootstrapHooks {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const searchScriptPath = path.resolve(
        currentDir,
        '../../resources/web/static/js/search.js'
    );
    const source = fs.readFileSync(searchScriptPath, 'utf8');
    const context = {
        console,
        URLSearchParams,
        document: {
            addEventListener: () => {},
        },
        window: {
            location: {
                search: '',
            },
        },
        setTimeout,
        clearTimeout,
        __GSM_SEARCH_TEST_HOOKS__: {},
    } as Record<string, unknown>;
    context.globalThis = context;

    vm.createContext(context);
    vm.runInContext(source, context, { filename: searchScriptPath });

    return context.__GSM_SEARCH_TEST_HOOKS__ as SearchBootstrapHooks;
}

describe('search page bootstrap helpers', () => {
    it('reads q and use_tokenized from the URL', () => {
        const hooks = loadSearchBootstrapHooks();

        expect(hooks.readSearchBootstrapState('?q=%E6%9C%AC&use_tokenized=true')).toEqual({
            query: '本',
            useTokenized: true,
            fromDate: '',
            toDate: '',
        });
    });

    it('defaults useTokenized to false when the param is missing or false', () => {
        const hooks = loadSearchBootstrapHooks();

        expect(hooks.readSearchBootstrapState('?q=%E9%A3%9F%E3%81%B9%E3%82%8B')).toEqual({
            query: '食べる',
            useTokenized: false,
            fromDate: '',
            toDate: '',
        });
        expect(hooks.readSearchBootstrapState('?q=%E9%A3%9F%E3%81%B9%E3%82%8B&use_tokenized=false')).toEqual({
            query: '食べる',
            useTokenized: false,
            fromDate: '',
            toDate: '',
        });
    });

    it('reads a heatmap day from the URL and applies both date filters', () => {
        const hooks = loadSearchBootstrapHooks();
        const bootstrapState = hooks.readSearchBootstrapState(
            '?from_date=2024-06-01&to_date=2024-06-01'
        );
        const app = {
            searchInput: { value: '' },
            fromDateFilter: { value: '' },
            toDateFilter: { value: '' },
            useTokenized: false,
            wordSearchToggle: null,
            updateLastSeenSortOptions: () => {},
        };

        hooks.applySearchBootstrapState(app, bootstrapState, false);

        expect(bootstrapState).toEqual({
            query: '',
            useTokenized: false,
            fromDate: '2024-06-01',
            toDate: '2024-06-01',
        });
        expect(app.fromDateFilter.value).toBe('2024-06-01');
        expect(app.toDateFilter.value).toBe('2024-06-01');
    });

    it('enables tokenized mode before the initial search when requested and available', () => {
        const hooks = loadSearchBootstrapHooks();
        const updateCalls: boolean[] = [];
        const app = {
            searchInput: { value: '' },
            fromDateFilter: null,
            toDateFilter: null,
            useTokenized: false,
            wordSearchToggle: { checked: false },
            updateLastSeenSortOptions: (active: boolean) => {
                updateCalls.push(active);
            },
        };

        hooks.applySearchBootstrapState(
            app,
            { query: '見る', useTokenized: true, fromDate: '', toDate: '' },
            true
        );

        expect(app.searchInput.value).toBe('見る');
        expect(app.useTokenized).toBe(true);
        expect(app.wordSearchToggle?.checked).toBe(true);
        expect(updateCalls).toEqual([true]);
    });

    it('keeps tokenized mode off when tokenization is unavailable', () => {
        const hooks = loadSearchBootstrapHooks();
        const updateCalls: boolean[] = [];
        const app = {
            searchInput: { value: '' },
            fromDateFilter: null,
            toDateFilter: null,
            useTokenized: false,
            wordSearchToggle: { checked: false },
            updateLastSeenSortOptions: (active: boolean) => {
                updateCalls.push(active);
            },
        };

        hooks.applySearchBootstrapState(
            app,
            { query: '見る', useTokenized: true, fromDate: '', toDate: '' },
            false
        );

        expect(app.searchInput.value).toBe('見る');
        expect(app.useTokenized).toBe(false);
        expect(app.wordSearchToggle?.checked).toBe(false);
        expect(updateCalls).toEqual([]);
    });
});

describe('search page romaji and hiragana highlighting', () => {
    function highlightedSlices(
        text: string,
        query: string,
        options?: HighlightOptions
    ): string[] {
        const hooks = loadSearchBootstrapHooks();
        return hooks
            .findSearchHighlightRanges(text, query, options)
            .map(r => text.slice(r.start, r.end));
    }

    it('highlights kanji words matched via romaji and hiragana reading conversion', () => {
        expect(
            highlightedSlices(
                'うーん、適当に話を合わせちゃったからなぁ‥‥。',
                'tekitou',
                { reading: 'うーん、てきとうにはなしをあわせちゃったからなぁ....。' }
            )
        ).toEqual(['適当']);

        expect(
            highlightedSlices(
                '彼女に似合うやつを、適当にみつくろってやってよ。',
                'てきとう',
                { reading: 'かのじょににあうやつを、てきとうにみつくろってやってよ。' }
            )
        ).toEqual(['適当']);

        expect(
            highlightedSlices(
                '彼女に似合うやつを、適当にみつくろってやってよ。',
                'niau',
                { reading: 'かのじょににあうやつを、てきとうにみつくろってやってよ。' }
            )
        ).toEqual(['似合う']);

        expect(
            highlightedSlices(
                'それは適当に選んだ',
                'tekitou ni eranda',
                { reading: 'それはてきとうにえらんだ' }
            )
        ).toEqual(['適当に選んだ']);

        expect(
            highlightedSlices(
                '適当でてきとうなテキトウ',
                'tekitou',
                { reading: 'てきとうでてきとうなてきとう' }
            )
        ).toEqual(['適当', 'てきとう', 'テキトウ']);
    });

    it('highlights katakana, halfwidth katakana, macron romaji, and mixed kanji+romaji', () => {
        expect(highlightedSlices('ﾃｷﾄｳだ', 'tekitou')).toEqual(['ﾃｷﾄｳ']);
        expect(highlightedSlices('ﾃﾞﾊﾞｯｸﾞする', 'debaggu')).toEqual(['ﾃﾞﾊﾞｯｸﾞ']);
        expect(highlightedSlices('てきとうにやる', 'tekitō')).toEqual(['てきとう']);
        expect(highlightedSlices('適当に選んだ', '適当ni')).toEqual(['適当に']);
        // Explicit kanji query must not highlight unrelated homophones via reading
        expect(
            highlightedSlices('敵党が勝った', '適当', { reading: 'てきとうがかった' })
        ).toEqual([]);
    });

    it('falls back to matched_words when line reading is unavailable without over-highlighting heteronyms when reading exists', () => {
        expect(
            highlightedSlices('学校へ行く', 'gakkou', { matchedWords: ['学校'] })
        ).toEqual(['学校']);

        expect(
            highlightedSlices('何人で何かする', 'nani', {
                reading: 'なんにんでなにかする',
                matchedWords: ['何'],
            })
        ).toEqual(['何']);

        const hooks = loadSearchBootstrapHooks();
        expect(
            hooks.highlightSearchText('何人で何かする', 'nani', {
                reading: 'なんにんでなにかする',
                matchedWords: ['何'],
            })
        ).toBe('何人で<span class="search-highlight">何</span>かする');
    });

    it('escapes HTML safely without corrupting entities and handles regex mode cleanly', () => {
        const hooks = loadSearchBootstrapHooks();

        expect(hooks.highlightSearchText('Tom & Jerry', 'a')).toBe('Tom &amp; Jerry');
        expect(
            hooks.highlightSearchText('<適当> & てきとう', 'tekitou', {
                reading: '<てきとう>&てきとう',
            })
        ).toBe(
            '&lt;<span class="search-highlight">適当</span>&gt; &amp; <span class="search-highlight">てきとう</span>'
        );
        expect(
            hooks.highlightSearchText('任意の文章', '.*', { useRegex: true })
        ).toBe('任意の文章');
        expect(
            hooks.highlightSearchText('猫と犬', '猫|犬', { useRegex: true })
        ).toBe('<span class="search-highlight">猫</span>と<span class="search-highlight">犬</span>');
    });
});
