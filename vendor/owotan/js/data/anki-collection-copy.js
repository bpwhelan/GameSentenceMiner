/*
 * Copyright (C) 2026  Yomitan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {AnkiSyncClient, AnkiSyncError, MAX_MEDIA_FILES_PER_UPLOAD} from '../comm/anki-sync-client.js';
import {log} from '../core/log.js';

const DATABASE_NAME = 'anki-collection-copy';
const DATABASE_VERSION = 2;

/**
 * Anki's Default deck and preset, which cannot be deleted.
 */
const DEFAULT_DECK_ID = 1;

const DEFAULT_DECK_PRESET_ID = 1;

/**
 * Anki's base-91 alphabet for the guids of notes (anki_base91 in rslib/src/notes/mod.rs).
 */
const GUID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&()*+,-./:;<=>?@[]^_`{|}~';

/**
 * The background page and the settings page both update the copy, one at a time.
 */
const LOCK_NAME = 'anki-collection-copy';

/**
 * How long a note added through AnkiMobile counts as a duplicate without the copy having it, in milliseconds, if no
 * sync shows that the collection does not have it.
 */
const PENDING_NOTE_LIFETIME = 7 * 24 * 60 * 60 * 1000;

/**
 * Anki's HTML_MEDIA_TAGS (rslib/src/text.rs), whose file names it keeps when it compares fields.
 */
const HTML_MEDIA_TAGS = /<\b(?:img|audio|video|object|source)\b(?:[^>]|"[^"]+?"|'[^']+?')+?\b(?:src|data)\b=(?:"([^"]+?)"[^>]*>|'([^']+?)'[^>]*>|([^ >]+?)(?: [^>]*>|>))/gis;

/**
 * Anki's HTML (rslib/src/text.rs).
 */
const HTML = /<!--.*?-->|<style.*?>.*?<\/style>|<script.*?>.*?<\/script>|<.*?>/gis;

/** @type {Map<string, string>} */
const HTML_ENTITIES = new Map([
    ['amp', '&'],
    ['lt', '<'],
    ['gt', '>'],
    ['quot', '"'],
    ['apos', '\''],
    ['nbsp', '\u00a0'],
]);

/**
 * A copy of what Yomitan needs from an Anki collection on a sync server: the note types,
 * the decks, the first field of each note and the deck of each card, and the counts that a sync compares. Updating it
 * reads the collection the way Anki syncs it, then aborts the sync, so nothing in the collection changes. Notes are
 * added with a sync that Anki's own clients would make after adding them (addNote).
 */
export class AnkiCollectionCopy {
    /**
     * @param {string} platform The name of the operating system, as Anki gives it.
     */
    constructor(platform) {
        /** @type {string} */
        this._platform = platform;
        /** @type {?Promise<IDBDatabase>} */
        this._databasePromise = null;
    }

    /**
     * @returns {Promise<?import('anki-sync').Status>} Null if no login is kept.
     */
    async getStatus() {
        const {login, sync} = await this._getState();
        if (login === null) { return null; }
        const [noteCount] = await this._read(['notes'], (transaction) => [transaction.objectStore('notes').count()]);
        return {
            serverUrl: login.serverUrl,
            username: login.username,
            updatedAt: sync !== null ? sync.updatedAt : null,
            noteCount: /** @type {number} */ (noteCount),
        };
    }

    /**
     * Logs in, and drops the copy of any collection that was kept. The password is not kept.
     * @param {string} serverUrl The URL of the sync server.
     * @param {string} username
     * @param {string} password
     */
    async login(serverUrl, username, password) {
        const client = new AnkiSyncClient(getEndpoint(serverUrl), '', this._platform);
        const hostKey = await client.login(username, password);
        /** @type {import('anki-sync').Login} */
        const login = {serverUrl, endpoint: client.endpoint, username, hostKey};
        await this._withLock(false, async () => {
            await this._clear(true);
            await this._write(['state'], (transaction) => {
                transaction.objectStore('state').put({name: 'login', value: login});
            });
        });
    }

    /**
     * Drops the login and the copy.
     */
    async logout() {
        await this._withLock(false, () => this._clear(true));
    }

    /**
     * Makes the copy the same as the collection, if the collection changed.
     * @param {{minInterval?: number, ifAvailable?: boolean, onProgress?: (progress: import('anki-sync').UpdateProgress) => void}} [details]
     *   `minInterval`: how long after the last check the collection is not checked again, in milliseconds.
     *   `ifAvailable`: whether nothing is done if the copy is being updated already.
     * @returns {Promise<boolean>} Whether the collection was checked.
     */
    async update({minInterval = 0, ifAvailable = false, onProgress} = {}) {
        return await this._withLock(ifAvailable, async () => {
            const {login, sync, checkedAt} = await this._getState();
            if (login === null) { return false; }
            const now = Date.now();
            if (minInterval > 0 && now - checkedAt < minInterval) { return false; }
            await this._write(['state'], (transaction) => {
                transaction.objectStore('state').put({name: 'checkedAt', value: now});
            });

            const client = new AnkiSyncClient(login.endpoint, login.hostKey, this._platform);
            const meta = await this._getMeta(client, login);
            if (sync !== null && !needsFullFetch(sync, meta) && meta.usn === sync.usn) {
                await this._write(['state'], (transaction) => {
                    transaction.objectStore('state').put({name: 'sync', value: {...sync, updatedAt: now}});
                });
                await this._prunePendingNotes(meta.mod);
                return true;
            }
            await this._fetch(client, meta, sync, onProgress);
            await this._prunePendingNotes(meta.mod);
            return true;
        }) ?? false;
    }

    /**
     * Whether `addNote` can add a note of the note type, as far as the copy tells before syncing.
     * @param {string} modelName
     * @returns {Promise<boolean>} False if no login is kept.
     */
    async canAddNote(modelName) {
        const {login, sync} = await this._getState();
        if (login === null) { return false; }
        const notetype = sync !== null ? await this._findNotetype(modelName) : null;
        // A note type that the copy does not have yet is looked for again after the sync gets the server's changes
        return notetype === null || canAddNotesOfType(notetype);
    }

    /**
     * Adds a note to the collection on the sync server, from which Anki's clients get it when they sync. It is
     * added with the sync that Anki would make after adding the note: the sync gets the server's changes first, so
     * that the note's type, deck and ids are checked against the collection as it is, and the server only keeps the
     * note if the counts of the collection's objects are then those of the copy plus the note and its card. If they
     * are not, the copy is fetched again and the note sent once more. A second sync then advances the position that
     * Anki gives the next new card (`_advanceNewCardPosition`).
     * @param {import('anki').Note} note
     * @param {boolean} allowDuplicate Whether a note that another note duplicates is added, as AnkiConnect decides.
     * @returns {Promise<?import('anki').NoteId>} The note's id, or null if it cannot be added this way: no login is
     *   kept, its note type makes other cards than one from its only template, or the sync server cannot be reached.
     * @throws {Error} If the note cannot be added, as when its deck does not exist, and if the sync fails once
     *   something was sent.
     */
    async addNote(note, allowDuplicate) {
        return await this._withLock(false, async () => {
            const {login} = await this._getState();
            if (login === null) { return null; }
            const client = new AnkiSyncClient(login.endpoint, login.hostKey, this._platform);
            for (let attempt = 1; ; ++attempt) {
                /** @type {import('anki-sync').Meta} */
                let meta;
                try {
                    meta = await this._getMeta(client, login);
                } catch (e) {
                    // Nothing was sent, so it can be added another way
                    if (e instanceof AnkiSyncError && e.status === 0) {
                        log.warn(e);
                        return null;
                    }
                    throw e;
                }
                let {sync} = await this._getState();
                if (sync === null || needsFullFetch(sync, meta)) {
                    sync = await this._fetch(client, meta, null, void 0);
                    // Another device may have synced in the meantime
                    meta = await this._getMeta(client, login);
                    if (needsFullFetch(sync, meta)) {
                        throw new Error('The collection on the sync server changed; please try again');
                    }
                }
                const result = await this._addNoteInSync(client, login, meta, sync, note, allowDuplicate);
                if (result !== false) { return result; }
                // The first attempt after the collection was read whole only counts its reviews
                if (attempt >= 3) {
                    throw new Error('Could not add note: the collection on the sync server does not match OwOtan\'s local copy');
                }
            }
        });
    }

    /**
     * Adds files to the collection's media on the sync server, as Anki does, from which Anki's clients download them
     * when they sync.
     * @param {{fileName: string, content: Uint8Array}[]} files Their names are in NFC, as Anki keeps them.
     * @returns {Promise<boolean>} Whether they were added, which they are not if no login is kept.
     */
    async uploadMediaFiles(files) {
        const {login} = await this._getState();
        if (login === null) { return false; }
        const client = new AnkiSyncClient(login.endpoint, login.hostKey, this._platform);
        await client.beginMediaSync();
        await this._keepEndpoint(login, client);
        for (let i = 0; i < files.length; i += MAX_MEDIA_FILES_PER_UPLOAD) {
            await client.uploadMediaFiles(files.slice(i, i + MAX_MEDIA_FILES_PER_UPLOAD));
        }
        return true;
    }

    /**
     * @returns {Promise<?import('anki-sync').CollectionInfo>} Null if the copy has never been updated.
     */
    async getCollectionInfo() {
        if ((await this._getState()).sync === null) { return null; }
        const [notetypes, decks] = await this._read(['notetypes', 'decks'], (transaction) => [
            transaction.objectStore('notetypes').getAll(),
            transaction.objectStore('decks').getAll(),
        ]);
        const deckNames = /** @type {import('anki-sync').Deck[]} */ (decks)
            .filter(({filtered}) => !filtered)
            .map(({name}) => name)
            .sort();
        const models = /** @type {import('anki-sync').Notetype[]} */ (notetypes)
            .map(({name, fieldNames}) => ({name, fieldNames}))
            .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
        return {deckNames, models};
    }

    /**
     * Finds the notes that each note would duplicate, as AnkiConnect does.
     * @param {import('anki').Note[]} notes
     * @returns {Promise<?(?import('anki').NoteId[])[]>} For each note, the ids of the notes it would duplicate, which
     *   are none if it would only duplicate notes added since the copy was updated, or null if it is not a duplicate.
     *   Null if the copy has never been updated.
     */
    async findDuplicates(notes) {
        const {sync, pendingNotes: allPendingNotes} = await this._getState();
        if (sync === null) { return null; }
        const now = Date.now();
        const pendingNotes = allPendingNotes.filter(({addedAt}) => now - addedAt <= PENDING_NOTE_LIFETIME);
        const [notetypeList, deckList] = await this._read(['notetypes', 'decks'], (transaction) => [
            transaction.objectStore('notetypes').getAll(),
            transaction.objectStore('decks').getAll(),
        ]);
        const notetypes = /** @type {import('anki-sync').Notetype[]} */ (notetypeList);
        const decks = /** @type {import('anki-sync').Deck[]} */ (deckList);

        // Anki compares the names of note types and decks without case
        /** @type {Map<string, number>} */
        const notetypeIds = new Map(notetypes.map(({id, name}) => [name.toLowerCase(), id]));

        const keys = notes.map((note) => getNoteKey(note, notetypes));
        const candidateLists = /** @type {import('anki-sync').StoredNote[][]} */ (await this._read(['notes'], (transaction) => {
            const index = transaction.objectStore('notes').index('key');
            return keys.map((key) => index.getAll(key ?? ''));
        }));

        /** @type {{candidates: import('anki-sync').StoredNote[], scopeDeckIds: ?Set<number>, pending: boolean}[]} */
        const checks = [];
        for (let i = 0; i < notes.length; ++i) {
            const key = keys[i];
            const note = notes[i];
            const {duplicateScope, duplicateScopeOptions: {deckName, checkChildren, checkAllModels}} = note.options;
            const modelName = note.modelName.toLowerCase();
            const notetypeId = notetypeIds.get(modelName);
            const scopeDeckName = duplicateScope === 'collection' ? null : (deckName ?? note.deckName).toLowerCase();
            checks.push({
                candidates: key === null ? [] : candidateLists[i].filter((candidate) => checkAllModels || candidate.notetypeId === notetypeId),
                scopeDeckIds: scopeDeckName === null ? null : new Set(decks.filter(({name}) => isDeckInScope(name.toLowerCase(), scopeDeckName, checkChildren)).map(({id}) => id)),
                pending: key !== null && pendingNotes.some((pendingNote) => (
                    pendingNote.key === key &&
                    (checkAllModels || pendingNote.modelName.toLowerCase() === modelName) &&
                    (scopeDeckName === null || isDeckInScope(pendingNote.deckName.toLowerCase(), scopeDeckName, checkChildren))
                )),
            });
        }

        // A note is a duplicate within a deck if one of its cards is in the deck
        const deckCandidates = checks.flatMap(({candidates, scopeDeckIds}) => (scopeDeckIds !== null ? candidates : []));
        /** @type {Map<number, import('anki-sync').StoredCard[]>} */
        const cardsByNote = new Map();
        if (deckCandidates.length > 0) {
            const cardLists = /** @type {import('anki-sync').StoredCard[][]} */ (await this._read(['cards'], (transaction) => {
                const index = transaction.objectStore('cards').index('noteId');
                return deckCandidates.map(({id}) => index.getAll(id));
            }));
            for (let i = 0; i < deckCandidates.length; ++i) {
                cardsByNote.set(deckCandidates[i].id, cardLists[i]);
            }
        }

        return checks.map(({candidates, scopeDeckIds, pending}) => {
            const noteIds = candidates
                .filter(({id}) => scopeDeckIds === null || (cardsByNote.get(id) ?? []).some(({deckId}) => scopeDeckIds.has(deckId)))
                .map(({id}) => id);
            return noteIds.length > 0 || pending ? noteIds : null;
        });
    }

    /**
     * Remembers a note that was added, which the copy only has once it is updated after the note was synced.
     * @param {import('anki').Note} note
     */
    async addPendingNote(note) {
        await this._withLock(false, async () => {
            const [notetypes] = await this._read(['notetypes'], (transaction) => [transaction.objectStore('notetypes').getAll()]);
            const key = getNoteKey(note, /** @type {import('anki-sync').Notetype[]} */ (notetypes));
            if (key === null) { return; }
            const {pendingNotes} = await this._getState();
            pendingNotes.push({key, modelName: note.modelName, deckName: note.deckName, addedAt: Date.now()});
            await this._write(['state'], (transaction) => {
                transaction.objectStore('state').put({name: 'pending', value: pendingNotes});
            });
        });
    }

    // Private

    /**
     * @param {AnkiSyncClient} client
     * @param {import('anki-sync').Login} login
     * @returns {Promise<import('anki-sync').Meta>}
     * @throws {Error} If the server does not allow syncing.
     */
    async _getMeta(client, login) {
        const meta = await client.meta();
        await this._keepEndpoint(login, client);
        if (!meta.cont) {
            throw new Error(meta.msg.length > 0 ? meta.msg : 'The sync server does not allow syncing');
        }
        return meta;
    }

    /**
     * Makes the copy the same as the collection with a sync that is aborted, which changes nothing.
     * @param {AnkiSyncClient} client
     * @param {import('anki-sync').Meta} meta
     * @param {?import('anki-sync').SyncState} sync The state of the copy, or null to fetch the whole collection.
     * @param {((progress: import('anki-sync').UpdateProgress) => void)|undefined} onProgress
     * @returns {Promise<import('anki-sync').SyncState>}
     */
    async _fetch(client, meta, sync, onProgress) {
        try {
            return (await this._pull(client, meta, sync !== null && !needsFullFetch(sync, meta) ? sync : null, false, {}, onProgress)).sync;
        } finally {
            await abortSync(client);
        }
    }

    /**
     * Sends the note and its card in a sync that got the server's changes, and finishes the sync if the server's
     * counts are those that the copy expects.
     * @param {AnkiSyncClient} client
     * @param {import('anki-sync').Login} login
     * @param {import('anki-sync').Meta} meta
     * @param {import('anki-sync').SyncState} sync
     * @param {import('anki').Note} note
     * @param {boolean} allowDuplicate
     * @returns {Promise<?import('anki').NoteId|false>} The note's id, null if its note type does not allow it, or
     *   false if the counts differed, after which the copy is fetched again.
     */
    async _addNoteInSync(client, login, meta, sync, note, allowDuplicate) {
        const knownNotetype = await this._findNotetype(note.modelName);
        if (knownNotetype !== null && !canAddNotesOfType(knownNotetype)) { return null; }
        let finished = false;
        try {
            const {sync: pulledSync, config, creationStamp} = await this._pull(client, meta, sync, false, {tags: note.tags}, void 0);

            // The note type and the deck are looked for as the server has them now
            const notetype = await this._findNotetype(note.modelName);
            if (notetype === null) { throw new Error(`Note type "${note.modelName}" was not found`); }
            if (!canAddNotesOfType(notetype)) { return null; }
            const deck = await this._findDeck(note.deckName);
            if (deck === null) { throw new Error(`Deck "${note.deckName}" was not found`); }
            const cardDeck = await this._getDeckForCard(deck, notetype);
            if (config === null) { throw new Error('Sync server did not return the collection configuration'); }
            // Fields that the note type does not have are left out, as AnkiConnect does
            const fields = notetype.fieldNames.map((name) => (note.fields[name] ?? '').normalize('NFC'));
            const key = getDuplicateKey(fields[0]);
            if (key === null) { throw new Error('cannot create note because it is empty'); }
            if (!allowDuplicate) {
                const duplicates = await this.findDuplicates([note]);
                if (duplicates !== null && duplicates[0] !== null) { throw new Error('cannot create note because it is a duplicate'); }
            }

            const counts = await this._getCounts(pulledSync.reviewCount ?? 0);
            const now = Date.now();
            // Ids are times in milliseconds, made unique as Anki does
            const noteId = Math.max(now, (await this._getLastKey('notes')) + 1);
            const cardId = Math.max(now, (await this._getLastKey('cards')) + 1);
            // A new card's due is its position in the queue of new cards, which Anki takes from the config's nextPos,
            // or picks at random if the card's deck preset says so (due_for_deck in rslib/src/notetype/cardgen.rs)
            const nextPosition = typeof config.nextPos === 'number' && Number.isInteger(config.nextPos) && config.nextPos >= 0 && config.nextPos <= 0xffffffff ? config.nextPos : 0;
            const position = (await this._getDeckPreset(cardDeck.presetId)).randomOrder ? getRandomPosition(nextPosition) : nextPosition;
            const modified = Math.floor(now / 1000);
            /** @type {import('anki-sync').NoteRow} */
            const noteRow = [noteId, createGuid(), notetype.id, modified, meta.usn, note.tags.length > 0 ? ` ${note.tags.join(' ')} ` : '', fields.join('\u001f'), '', '', 0, ''];
            // A new card of the first template, in the queue of new cards, which the server keeps as it is sent
            /** @type {import('anki-sync').CardRow} */
            const cardRow = [cardId, noteId, cardDeck.id, 0, modified, meta.usn, 0, 0, position, 0, 0, 0, 0, 0, 0, 0, 0, ''];

            await client.applyChunk([noteRow], [cardRow]);
            const expectedCounts = {...counts, cards: counts.cards + 1, notes: counts.notes + 1};
            const serverCounts = await client.sanityCheck(expectedCounts);
            if (serverCounts !== null && pulledSync.reviewCount === null && hasOnlyOtherReviewCount(serverCounts, expectedCounts)) {
                // The server tells how many reviews it has, as it drops the sync, and the note is sent again in the
                // next sync
                /** @type {import('anki-sync').SyncState} */
                const countedSync = {...pulledSync, reviewCount: serverCounts.reviews};
                await this._write(['state'], (transaction) => {
                    transaction.objectStore('state').put({name: 'sync', value: countedSync});
                });
                return false;
            }
            if (serverCounts !== null) {
                log.warn(new Error(`Sync server counts ${JSON.stringify(serverCounts)} differ from local copy counts ${JSON.stringify(counts)} plus one note and one card`));
                // The server dropped the sync, and the copy is fetched again
                await this._write(['state'], (transaction) => {
                    transaction.objectStore('state').delete('sync');
                });
                return false;
            }
            await client.finish();
            finished = true;

            // The server's usn increases as the sync finishes, and the note is in the copy already. The server has the
            // number of reviews that the check sent.
            /** @type {import('anki-sync').SyncState} */
            const newSync = {...pulledSync, usn: meta.usn + 1, reviewCount: counts.reviews};
            await this._write(['notes', 'cards', 'state'], (transaction) => {
                transaction.objectStore('notes').put({id: noteId, notetypeId: notetype.id, key});
                transaction.objectStore('cards').put({id: cardId, noteId, deckId: cardDeck.id});
                transaction.objectStore('state').put({name: 'sync', value: newSync});
            });

            if (creationStamp !== null) {
                try {
                    // Anki advances nextPos for a card in a random position too
                    await this._advanceNewCardPosition(client, login, newSync, config, creationStamp, (nextPosition + 1) % 0x100000000);
                } catch (e) {
                    // The note was added, and Anki then gives the next new card a position that its card has too,
                    // which only changes in which order the two are shown
                    log.warn(e);
                }
            }
            return noteId;
        } finally {
            if (!finished) { await abortSync(client); }
        }
    }

    /**
     * Sets the position that Anki gives the next new card, which is in the collection's config, as Anki does when it
     * adds a note. The config is only sent whole, by a client whose collection is newer, so the one that the server
     * sent seconds before goes back with that change, as Anki's clients send back theirs (set_all_config in
     * rslib/src/storage/config). A change that another device made to it in the meantime is lost.
     * @param {AnkiSyncClient} client
     * @param {import('anki-sync').Login} login
     * @param {import('anki-sync').SyncState} sync
     * @param {Record<string, unknown>} config As the server sent it.
     * @param {number} creationStamp As the server sent it.
     * @param {number} nextPosition
     * @throws {Error}
     */
    async _advanceNewCardPosition(client, login, sync, config, creationStamp, nextPosition) {
        if (sync.reviewCount === null) {
            throw new Error('Collection reviews were not counted, so the next new card position was not updated');
        }
        // Numbers that are not safe integers might not come back as they were
        if (!hasOnlySafeNumbers(config)) {
            throw new Error('Collection configuration contains numbers that might change, so the next new card position was not updated');
        }
        const meta = await this._getMeta(client, login);
        if (needsFullFetch(sync, meta)) {
            throw new Error('The collection changed, so the next new card position was not updated');
        }
        let finished = false;
        try {
            const {sync: pulledSync} = await this._pull(client, meta, sync, true, {config: {...config, nextPos: nextPosition}, creationStamp}, void 0);
            const counts = await this._getCounts(pulledSync.reviewCount ?? 0);
            await client.applyChunk([], []);
            if ((await client.sanityCheck(counts)) !== null) {
                await this._write(['state'], (transaction) => {
                    transaction.objectStore('state').delete('sync');
                });
                throw new Error('The sync server\'s counts differ from the local copy\'s, so the next new card position was not updated');
            }
            await client.finish();
            finished = true;
            await this._write(['state'], (transaction) => {
                transaction.objectStore('state').put({name: 'sync', value: {...pulledSync, usn: meta.usn + 1}});
            });
        } finally {
            if (!finished) { await abortSync(client); }
        }
    }

    /**
     * Starts a sync and gets the server's changes into the copy, which then has the collection as it was at `meta`.
     * The sync is left for the caller to finish or abort.
     * @param {AnkiSyncClient} client
     * @param {import('anki-sync').Meta} meta
     * @param {?import('anki-sync').SyncState} sync The state of the copy, or null to fetch the whole collection.
     * @param {boolean} localIsNewer
     * @param {import('anki-sync').UnchunkedChanges} changes
     * @param {((progress: import('anki-sync').UpdateProgress) => void)|undefined} onProgress
     * @returns {Promise<{sync: import('anki-sync').SyncState, config: ?Record<string, unknown>, creationStamp: ?number}>}
     */
    async _pull(client, meta, sync, localIsNewer, changes, onProgress) {
        if (sync === null) {
            await this._clear(false);
        }
        const graves = await client.start(sync !== null ? sync.usn : 0, localIsNewer);
        const {notetypes, decks, deckPresets, config, creationStamp} = await client.applyChanges(changes);
        await this._write(['notes', 'cards', 'decks', 'notetypes', 'deckPresets'], (transaction) => {
            const noteStore = transaction.objectStore('notes');
            const cardStore = transaction.objectStore('cards');
            const deckStore = transaction.objectStore('decks');
            const notetypeStore = transaction.objectStore('notetypes');
            const deckPresetStore = transaction.objectStore('deckPresets');
            for (const id of graves.notes) { noteStore.delete(id); }
            for (const id of graves.cards) { cardStore.delete(id); }
            for (const id of graves.decks) { deckStore.delete(id); }
            for (const notetype of notetypes) { notetypeStore.put(notetype); }
            for (const deck of decks) { deckStore.put(deck); }
            for (const deckPreset of deckPresets) { deckPresetStore.put(deckPreset); }
        });

        let noteCount = 0;
        // Reviews are only counted, and they are never changed or deleted by a sync
        let reviewCount = sync !== null ? sync.reviewCount : null;
        for (;;) {
            const chunk = await client.chunk();
            await this._write(['notes', 'cards'], (transaction) => {
                const noteStore = transaction.objectStore('notes');
                const cardStore = transaction.objectStore('cards');
                for (const {id, notetypeId, fields} of chunk.notes) {
                    /** @type {import('anki-sync').StoredNote} */
                    const storedNote = {id, notetypeId, key: getDuplicateKey(fields[0] ?? '') ?? ''};
                    noteStore.put(storedNote);
                }
                for (const card of chunk.cards) { cardStore.put(card); }
            });
            noteCount += chunk.notes.length;
            if (reviewCount !== null) { reviewCount += chunk.reviewCount; }
            if (typeof onProgress === 'function') { onProgress({noteCount}); }
            if (chunk.done) { break; }
            // A chunk takes one note, card and review in turn, so one without notes and cards only has reviews left
            // after it, which are only counted, and a collection can have years of them
            if (reviewCount === null && chunk.notes.length === 0 && chunk.cards.length === 0) { break; }
        }

        /** @type {import('anki-sync').SyncState} */
        const newSync = {usn: meta.usn, scm: meta.scm, updatedAt: Date.now(), reviewCount};
        await this._write(['state'], (transaction) => {
            transaction.objectStore('state').put({name: 'sync', value: newSync});
        });
        return {sync: newSync, config, creationStamp};
    }

    /**
     * @param {number} reviewCount
     * @returns {Promise<import('anki-sync').SanityCheckCounts>} The counts of the collection's objects that the copy
     *   has.
     */
    async _getCounts(reviewCount) {
        const [cards, notes, notetypes, decks, deckPresets] = /** @type {number[]} */ (await this._read(
            ['cards', 'notes', 'notetypes', 'decks', 'deckPresets'],
            (transaction) => ['cards', 'notes', 'notetypes', 'decks', 'deckPresets'].map((name) => transaction.objectStore(name).count()),
        ));
        return {cards, notes, reviews: reviewCount, notetypes, decks, deckPresets};
    }

    /**
     * @param {string} storeName
     * @returns {Promise<number>} The highest id in the store, or 0.
     */
    async _getLastKey(storeName) {
        const database = await this._getDatabase();
        return await new Promise((resolve, reject) => {
            const request = database.transaction([storeName], 'readonly').objectStore(storeName).openKeyCursor(null, 'prev');
            request.addEventListener('success', () => {
                const cursor = request.result;
                resolve(cursor !== null && typeof cursor.key === 'number' ? cursor.key : 0);
            });
            request.addEventListener('error', () => reject(request.error));
        });
    }

    /**
     * Anki finds note types by their names without case.
     * @param {string} name
     * @returns {Promise<?import('anki-sync').Notetype>}
     */
    async _findNotetype(name) {
        const [notetypes] = await this._read(['notetypes'], (transaction) => [transaction.objectStore('notetypes').getAll()]);
        const lowerName = name.toLowerCase();
        return /** @type {import('anki-sync').Notetype[]} */ (notetypes).find((notetype) => notetype.name.toLowerCase() === lowerName) ?? null;
    }

    /**
     * Anki finds decks by their names without case.
     * @param {string} name
     * @returns {Promise<?import('anki-sync').Deck>}
     */
    async _findDeck(name) {
        const [decks] = await this._read(['decks'], (transaction) => [transaction.objectStore('decks').getAll()]);
        const lowerName = name.toLowerCase();
        return /** @type {import('anki-sync').Deck[]} */ (decks).find((deck) => deck.name.toLowerCase() === lowerName) ?? null;
    }

    /**
     * Anki adds a card to its template's deck instead of the note's if the template has one, and to the Default deck
     * if the deck that it is added to does not exist or is filtered (deck_for_adding in rslib/src/notetype/cardgen.rs).
     * @param {import('anki-sync').Deck} deck The note's.
     * @param {import('anki-sync').Notetype} notetype
     * @returns {Promise<import('anki-sync').Deck>}
     * @throws {Error} If the Default deck does not exist either.
     */
    async _getDeckForCard(deck, notetype) {
        if (notetype.deckOverrideId === null && !deck.filtered) { return deck; }
        for (const id of [notetype.deckOverrideId ?? deck.id, DEFAULT_DECK_ID]) {
            const [cardDeck] = /** @type {(import('anki-sync').Deck|undefined)[]} */ (await this._read(['decks'], (transaction) => [transaction.objectStore('decks').get(id)]));
            if (typeof cardDeck !== 'undefined' && !cardDeck.filtered) { return cardDeck; }
        }
        throw new Error('The "Default" deck was not found');
    }

    /**
     * Anki uses the Default preset, then the defaults, if a deck's preset does not exist (get_deck_config in
     * rslib/src/deckconfig/mod.rs).
     * @param {?number} id
     * @returns {Promise<import('anki-sync').DeckPreset>}
     */
    async _getDeckPreset(id) {
        for (const presetId of [id, DEFAULT_DECK_PRESET_ID]) {
            if (presetId === null) { continue; }
            const [deckPreset] = /** @type {(import('anki-sync').DeckPreset|undefined)[]} */ (await this._read(['deckPresets'], (transaction) => [transaction.objectStore('deckPresets').get(presetId)]));
            if (typeof deckPreset !== 'undefined') { return deckPreset; }
        }
        return {id: DEFAULT_DECK_PRESET_ID, randomOrder: false};
    }

    /**
     * Drops the pending notes that the copy has now, and the old ones. It also drops those that the copy does not have
     * although a sync changed the collection after they were added, since AnkiMobile synced after deleting them.
     * The sync could also have been another device's, and then a note does not count until AnkiMobile syncs it.
     * @param {number} collectionModified When a sync last changed the collection, by the server's clock.
     */
    async _prunePendingNotes(collectionModified) {
        const {pendingNotes} = await this._getState();
        if (pendingNotes.length === 0) { return; }
        const [notetypeList] = await this._read(['notetypes'], (transaction) => [transaction.objectStore('notetypes').getAll()]);
        const notetypeIds = new Map(/** @type {import('anki-sync').Notetype[]} */ (notetypeList).map(({id, name}) => [name.toLowerCase(), id]));
        const candidateLists = /** @type {import('anki-sync').StoredNote[][]} */ (await this._read(['notes'], (transaction) => {
            const index = transaction.objectStore('notes').index('key');
            return pendingNotes.map(({key}) => index.getAll(key));
        }));
        const now = Date.now();
        const remaining = pendingNotes.filter((pendingNote, i) => {
            if (now - pendingNote.addedAt > PENDING_NOTE_LIFETIME || pendingNote.addedAt < collectionModified) { return false; }
            const notetypeId = notetypeIds.get(pendingNote.modelName.toLowerCase());
            return !candidateLists[i].some((candidate) => candidate.notetypeId === notetypeId);
        });
        await this._write(['state'], (transaction) => {
            transaction.objectStore('state').put({name: 'pending', value: remaining});
        });
    }

    /**
     * @returns {Promise<{login: ?import('anki-sync').Login, sync: ?import('anki-sync').SyncState, pendingNotes: import('anki-sync').PendingNote[], checkedAt: number}>}
     */
    async _getState() {
        const [records] = await this._read(['state'], (transaction) => [transaction.objectStore('state').getAll()]);
        /** @type {{login: ?import('anki-sync').Login, sync: ?import('anki-sync').SyncState, pendingNotes: import('anki-sync').PendingNote[], checkedAt: number}} */
        const state = {login: null, sync: null, pendingNotes: [], checkedAt: 0};
        for (const record of /** @type {import('anki-sync').StateRecord[]} */ (records)) {
            switch (record.name) {
                case 'login': state.login = record.value; break;
                case 'sync': state.sync = record.value; break;
                case 'pending': state.pendingNotes = record.value; break;
                case 'checkedAt': state.checkedAt = record.value; break;
            }
        }
        return state;
    }

    /**
     * Keeps the endpoint that the server redirected the client to.
     * @param {import('anki-sync').Login} login
     * @param {AnkiSyncClient} client
     */
    async _keepEndpoint(login, client) {
        if (client.endpoint === login.endpoint) { return; }
        await this._write(['state'], (transaction) => {
            transaction.objectStore('state').put({name: 'login', value: {...login, endpoint: client.endpoint}});
        });
    }

    /**
     * @param {boolean} includeLogin
     */
    async _clear(includeLogin) {
        await this._write(['notes', 'cards', 'decks', 'notetypes', 'deckPresets', 'state'], (transaction) => {
            for (const name of ['notes', 'cards', 'decks', 'notetypes', 'deckPresets']) {
                transaction.objectStore(name).clear();
            }
            const stateStore = transaction.objectStore('state');
            if (includeLogin) {
                stateStore.clear();
            } else {
                stateStore.delete('sync');
            }
        });
    }

    /**
     * Runs one update of the copy at a time across the extension's pages.
     * @template TResult
     * @param {boolean} ifAvailable Whether to do nothing if another update is running.
     * @param {() => Promise<TResult>} callback
     * @returns {Promise<TResult|null>} Null if nothing was done.
     */
    async _withLock(ifAvailable, callback) {
        const locks = typeof navigator !== 'undefined' ? navigator.locks : void 0;
        if (typeof locks === 'undefined') { return await callback(); }
        return await locks.request(LOCK_NAME, {ifAvailable}, async (lock) => (lock === null ? null : await callback()));
    }

    /**
     * Makes requests in one transaction.
     * @param {string[]} storeNames
     * @param {(transaction: IDBTransaction) => IDBRequest[]} createRequests
     * @returns {Promise<unknown[]>} The requests' results, once the transaction completes.
     */
    async _read(storeNames, createRequests) {
        const database = await this._getDatabase();
        return await new Promise((resolve, reject) => {
            const transaction = database.transaction(storeNames, 'readonly');
            const requests = createRequests(transaction);
            transaction.addEventListener('complete', () => resolve(requests.map((request) => request.result)));
            transaction.addEventListener('error', () => reject(transaction.error));
            transaction.addEventListener('abort', () => reject(transaction.error ?? new Error('Database transaction was aborted')));
        });
    }

    /**
     * @param {string[]} storeNames
     * @param {(transaction: IDBTransaction) => void} write
     * @returns {Promise<void>} Once the changes are written.
     */
    async _write(storeNames, write) {
        const database = await this._getDatabase();
        await new Promise((resolve, reject) => {
            const transaction = database.transaction(storeNames, 'readwrite');
            write(transaction);
            transaction.addEventListener('complete', () => resolve(void 0));
            transaction.addEventListener('error', () => reject(transaction.error));
            transaction.addEventListener('abort', () => reject(transaction.error ?? new Error('Database transaction was aborted')));
        });
    }

    /**
     * @returns {Promise<IDBDatabase>}
     */
    _getDatabase() {
        if (this._databasePromise === null) {
            this._databasePromise = new Promise((resolve, reject) => {
                const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
                request.addEventListener('upgradeneeded', ({oldVersion}) => {
                    const database = request.result;
                    if (oldVersion < 1) {
                        database.createObjectStore('notes', {keyPath: 'id'}).createIndex('key', 'key');
                        database.createObjectStore('cards', {keyPath: 'id'}).createIndex('noteId', 'noteId');
                        database.createObjectStore('decks', {keyPath: 'id'});
                        database.createObjectStore('notetypes', {keyPath: 'id'});
                        database.createObjectStore('state', {keyPath: 'name'});
                    }
                    if (oldVersion < 2) {
                        database.createObjectStore('deckPresets', {keyPath: 'id'});
                        // The copy did not have the counts that adding notes needs, so it is fetched again
                        const transaction = request.transaction;
                        if (oldVersion >= 1 && transaction !== null) {
                            transaction.objectStore('state').delete('sync');
                        }
                    }
                });
                request.addEventListener('success', () => resolve(request.result));
                request.addEventListener('error', () => {
                    this._databasePromise = null;
                    reject(request.error);
                });
            });
        }
        return this._databasePromise;
    }
}

/**
 * A full sync replaces the collection without telling what it deleted, and keeps the objects' usns, so the copy is
 * fetched again whole after one.
 * @param {import('anki-sync').SyncState} sync
 * @param {import('anki-sync').Meta} meta
 * @returns {boolean}
 */
function needsFullFetch(sync, meta) {
    return sync.scm !== meta.scm || meta.usn < sync.usn;
}

/**
 * @param {import('anki-sync').SanityCheckCounts} serverCounts
 * @param {import('anki-sync').SanityCheckCounts} expectedCounts
 * @returns {boolean} Whether the server's counts differ from those expected only in the number of reviews.
 */
function hasOnlyOtherReviewCount(serverCounts, expectedCounts) {
    return (
        Number.isSafeInteger(serverCounts.reviews) && serverCounts.reviews >= 0 &&
        serverCounts.cards === expectedCounts.cards &&
        serverCounts.notes === expectedCounts.notes &&
        serverCounts.notetypes === expectedCounts.notetypes &&
        serverCounts.decks === expectedCounts.decks &&
        serverCounts.deckPresets === expectedCounts.deckPresets
    );
}

/**
 * A note of a note type that is not a cloze one and has one template has one card, of that template. Other note types'
 * cards depend on what their templates show.
 * @param {import('anki-sync').Notetype} notetype
 * @returns {boolean}
 */
function canAddNotesOfType(notetype) {
    return !notetype.cloze && notetype.templateCount === 1;
}

/**
 * Ends a sync without keeping anything that it changed.
 * @param {AnkiSyncClient} client
 */
async function abortSync(client) {
    try {
        await client.abort();
    } catch (e) {
        // NOP
    }
}

/**
 * @returns {string} A random 64-bit number in Anki's base-91 alphabet, as Anki makes the guids of notes.
 */
function createGuid() {
    let value = crypto.getRandomValues(new BigUint64Array(1))[0];
    const base = BigInt(GUID_ALPHABET.length);
    let guid = '';
    while (value > 0n) {
        guid = GUID_ALPHABET[Number(value % base)] + guid;
        value /= base;
    }
    return guid;
}

/**
 * @param {number} nextPosition
 * @returns {number} A position for a new card in a random place in the queue of new cards, as Anki picks one
 *   (random_position in rslib/src/notetype/cardgen.rs): from 1 to below the next position or 1000, if that is more.
 */
function getRandomPosition(nextPosition) {
    const end = Math.max(nextPosition, 1000);
    return 1 + Math.floor((crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000) * (end - 1));
}

/**
 * @param {unknown} value
 * @returns {boolean} Whether every number in the value is a safe integer or not an integer, so that it is sent back as
 *   it was received.
 */
function hasOnlySafeNumbers(value) {
    if (typeof value === 'number') { return !Number.isInteger(value) || Number.isSafeInteger(value); }
    if (Array.isArray(value)) { return value.every((item) => hasOnlySafeNumbers(item)); }
    if (typeof value === 'object' && value !== null) { return Object.values(value).every((item) => hasOnlySafeNumbers(item)); }
    return true;
}

/**
 * @param {string} serverUrl
 * @returns {string}
 * @throws {Error}
 */
export function getEndpoint(serverUrl) {
    if (serverUrl.length === 0) {
        throw new Error('Enter a sync server URL');
    }
    const url = new URL(serverUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('The sync server URL must start with http:// or https://');
    }
    // Anki adds the methods' paths to the URL, so it has to end with a slash
    if (!url.pathname.endsWith('/')) { url.pathname += '/'; }
    url.search = '';
    url.hash = '';
    return url.href;
}

/**
 * The first field as Anki compares it to find duplicates: after normalizing it, removing HTML except the file
 * names of media, and decoding entities (`strip_html_preserving_media_filenames` in rslib/src/text.rs).
 * @param {string} field
 * @returns {?string} Null if the field is empty, which Anki does not compare.
 */
export function getDuplicateKey(field) {
    const withoutMedia = field.normalize('NFC').replace(HTML_MEDIA_TAGS, (_match, name1, name2, name3) => ` ${name1 ?? ''}${name2 ?? ''}${name3 ?? ''} `);
    const key = decodeEntities(withoutMedia.replace(HTML, ''));
    return key.trim().length > 0 ? key : null;
}

/**
 * Anki compares the first field of the note type, which may not be the note's first one.
 * @param {import('anki').Note} note
 * @param {import('anki-sync').Notetype[]} notetypes
 * @returns {?string}
 */
function getNoteKey(note, notetypes) {
    const modelName = note.modelName.toLowerCase();
    const firstFieldName = notetypes.find(({name}) => name.toLowerCase() === modelName)?.fieldNames[0];
    const firstField = typeof firstFieldName === 'string' ? note.fields[firstFieldName] : Object.values(note.fields)[0];
    return typeof firstField === 'string' ? getDuplicateKey(firstField) : null;
}

/**
 * @param {string} name The deck's name, in lower case.
 * @param {string} scopeName The name of the deck that duplicates are found in, in lower case.
 * @param {boolean} includeChildren
 * @returns {boolean}
 */
function isDeckInScope(name, scopeName, includeChildren) {
    return name === scopeName || (includeChildren && name.startsWith(`${scopeName}::`));
}

/**
 * Anki decodes entities with htmlescape, leaving the text as it is if one cannot be decoded, then replaces
 * non-breaking spaces with spaces.
 * @param {string} text
 * @returns {string}
 */
function decodeEntities(text) {
    if (!text.includes('&')) { return text; }
    let decodable = true;
    const decoded = text.replace(/&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (/** @type {string} */ match, /** @type {string} */ name) => {
        if (name.startsWith('#')) {
            const codePoint = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.substring(2), 16) : Number.parseInt(name.substring(1), 10);
            if (codePoint <= 0x10ffff) { return String.fromCodePoint(codePoint); }
        } else {
            const value = HTML_ENTITIES.get(name);
            if (typeof value === 'string') { return value; }
        }
        decodable = false;
        return match;
    });
    return decodable ? decoded.replace(/\u00a0/g, ' ') : text;
}
