import {BlobReader, BlobWriter, TextReader, ZipWriter} from '../../../lib/zip.js';

const banks = [
    ['terms', 'term_bank', r => [r.expression, r.reading, r.definitionTags ?? '', r.rules, r.score, r.glossary, r.sequence ?? -1, r.termTags ?? '']],
    ['termMeta', 'term_meta_bank', r => [r.expression, r.mode, r.data]],
    ['kanji', 'kanji_bank', r => [r.character, r.onyomi, r.kunyomi, r.tags, r.meanings, r.stats ?? {}]],
    ['kanjiMeta', 'kanji_meta_bank', r => [r.character, r.mode, r.data]],
    ['tagMeta', 'tag_bank', r => [r.name, r.category, r.order, r.notes, r.score]],
];

// Yomitan records the measured size and requested size separately after import.
function archiveImage(_key, value) {
    if (value?.type !== 'image' && value?.tag !== 'img') return value;
    const {preferredWidth: width, preferredHeight: height, ...image} = value;
    return {...image, width, height};
}

async function* rowsFor(db, tableName, title, batchSize) {
    if (!db.tables.some(table => table.name === tableName)) return;
    const table = db.table(tableName);
    const keys = await table.where('dictionary').equals(title).primaryKeys();
    for (let start = 0; start < keys.length; start += batchSize) {
        yield await table.bulkGet(keys.slice(start, start + batchSize));
    }
}

async function dictionaryArchive(db, summary) {
    const zip = new ZipWriter(new BlobWriter('application/zip'), {level: 0, useWebWorkers: false});
    const index = {format: 3};
    for (const key of ['title', 'revision', 'sequenced', 'author', 'url', 'description', 'attribution',
        'sourceLanguage', 'targetLanguage', 'frequencyMode', 'isUpdatable', 'indexUrl', 'downloadUrl', 'minimumYomitanVersion']) {
        index[key] = summary[key];
    }
    await zip.add('index.json', new TextReader(JSON.stringify(index)));
    if (summary.styles) await zip.add('styles.css', new TextReader(summary.styles));
    for (const [tableName, prefix, convert] of banks) {
        let bank = 0;
        for await (const rows of rowsFor(db, tableName, summary.title, 2048)) {
            const json = JSON.stringify(rows.map(convert), tableName === 'terms' ? archiveImage : null);
            await zip.add(`${prefix}_${++bank}.json`, new TextReader(json));
        }
    }
    for await (const [media] of rowsFor(db, 'media', summary.title, 1)) {
        if (media.path.split(/[\\/]/).some(part => part === '..' || !part)) {
            throw Error(`Invalid media path in ${summary.title}: ${media.path}`);
        }
        await zip.add(media.path, new BlobReader(new Blob([media.content], {type: media.mediaType})));
    }
    return zip.close();
}

export async function importYomitanCollection(file, installedTitles, importArchive, report) {
    const {Dexie} = await import('../../../lib/dexie.js');
    // Reclaim staging space even if a previous import was interrupted by an app exit.
    const staging = 'gsm-owotan-yomitan-import';
    return navigator.locks.request(staging, {ifAvailable: true}, async lock => {
        if (!lock) throw Error('A Yomitan collection is already being imported.');
        let db;
        let imported = 0;
        let skipped = 0;
        try {
            await Dexie.delete(staging);
            db = await Dexie.import(file, {name: staging});
            if (!db.tables.some(table => table.name === 'dictionaries')) throw Error('Choose a Yomitan dictionary collection export.');
            const summaries = await db.table('dictionaries').toArray();
            for (const summary of summaries) {
                if (installedTitles.has(summary.title)) { ++skipped; continue; }
                if (summary.importSuccess === false) throw Error(`The backup contains an incomplete dictionary: ${summary.title}`);
                report(summary.title);
                const archive = await dictionaryArchive(db, summary);
                await importArchive(archive, summary.title);
                installedTitles.add(summary.title);
                ++imported;
            }
            return {imported, skipped};
        } finally {
            db?.close();
            await Dexie.delete(staging);
        }
    });
}
