async function remoteDictionary({ reader, text, mine }) {
    try {
        if (mine && mine.reader !== "local" && reader !== mine.reader) throw new Error("The desktop dictionary changed. Look up the word again.");
        if (reader === "hachidori") return await hachidori();
        return await yomitan();
    } catch (error) {
        return { error: error.message || String(error) };
    }

    function selected(results) {
        if (mine.reader === "local") {
            const normalize = s => (s || "").normalize("NFKC").replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
            mine.index = results.findIndex(({term}) => term.expression === mine.term &&
                normalize(term.reading || term.expression) === normalize(mine.reading || mine.term));
            if (mine.index < 0) throw new Error("The desktop dictionary has no matching entry for " + mine.term + ".");
        }
        const result = results[mine.index];
        if (result?.term.expression !== mine.term || result.term.reading !== mine.reading) {
            throw new Error("This dictionary entry changed. Look up the word again.");
        }
        return result;
    }

    function sentenceMatch(matched) {
        const offset = mine.sentence.startsWith(matched, mine.offset) ? mine.offset : mine.sentence.indexOf(matched);
        return offset < 0 ? { offset: mine.sentence.length, matched: "" } : { offset, matched };
    }

    function confirmed(state, noteId, warnings = []) {
        if (!Number.isSafeInteger(noteId) || noteId <= 0) {
            throw new Error("Anki did not return a note ID. Check Anki before trying again.");
        }
        return { state, noteId, warnings };
    }

    function existing(noteIds) {
        return noteIds?.find(id => Number.isSafeInteger(id) && id > 0);
    }

    async function hachidori() {
        async function send(target, type, fields = {}) {
            const reply = await chrome.runtime.sendMessage({ target, type, requestId: crypto.randomUUID(), ...fields });
            if (!reply || reply.ok === false || reply.error) throw new Error(reply?.error || "Hachidori did not respond.");
            return reply;
        }
        const engine = "hoshidicts-offscreen";
        const lookup = await send(engine, "hd_lookup", { text });
        const results = (lookup.results || []).slice(0, 30);
        if (!mine) {
            const { styles } = results.length ? await send(engine, "hd_styles").catch(() => ({})) : {};
            return { results, reader, styles: styles || [] };
        }
        const entry = selected(results);
        const target = "hachidori-anki";
        const status = await send(target, "hd_anki_status");
        if (!status.available) throw new Error(status.error || "Set up Anki in the desktop Hachidori settings.");
        const { dictionaryState } = await chrome.storage.local.get("dictionaryState");
        const dictionaries = dictionaryState?.dictionaries || [];
        const where = sentenceMatch(entry.matched || entry.term.expression);
        const request = { ...entry, generation: entry.generation ?? lookup.generation, sentence: mine.sentence,
            matched: where.matched, matchOffset: where.offset, searchQuery: text, popupSelectionText: "",
            documentTitle: mine.scene, pageUrl: "", configKey: status.configKey,
            dictionaryAliases: Object.fromEntries(dictionaries.filter(d => d.displayName).map(d => [d.title, d.displayName])),
            dictionaryIds: Object.fromEntries(dictionaries.map(d => [d.title, d.id])),
            frequencyDictionaries: dictionaries.filter(d => d.enabled !== false && d.frequencyCount > 0).map(d => d.title)
        };
        if (mine.reader === "local") {
            request.gsmOfflineDraft = true;
            const { note, state } = await send(target, "hd_anki_preflight", { request });
            if (state !== "draft" || !note?.fields) throw new Error("Update the desktop Hachidori integration to prepare offline cards.");
            return { note };
        }
        const check = await send(target, "hd_anki_preflight", { request });
        if (check.state === "duplicate" && !check.canAdd) {
            // The native first-field check can detect a duplicate without fetching its ID.
            const noteId = existing(check.noteIds) || existing((await send(target, "hd_anki_view", { request })).noteIds);
            if (!noteId) throw new Error("Anki reports that this entry already exists.");
            return confirmed("existing", noteId);
        }
        if (!check.canAdd) throw new Error(check.error || "Anki could not add this card.");
        if (check.clientSpeech) request.clientSpeech = check.clientSpeech;
        const result = await send(target, "hd_anki_submit", { request });
        if (result.state === "duplicate") return confirmed("existing", existing(result.noteIds));
        if (!["added", "updated"].includes(result.state)) throw new Error(result.error || "Check Anki before trying again.");
        return confirmed(result.state, result.noteId, result.warnings);
    }

    async function yomitan() {
        const { API } = await import("./js/comm/api.js");
        const { WebExtension } = await import("./js/extension/web-extension.js");
        const api = globalThis.__gsmReaderDictionaryApi ??= new API(new WebExtension());
        const lookup = await api.termsFind(text, {}, { current: true });
        const raw = lookup.dictionaryEntries.slice(0, 30);
        const results = raw.map(entry => {
            const head = entry.headwords[0];
            const tagNames = tags => (tags || []).map(tag => tag.name).join(" ");
            return { matched: head.sources[0]?.originalText || head.term, term: {
                expression: head.term, reading: head.reading,
                glossaries: entry.definitions.map(d => ({ dictionary: d.dictionary,
                    glossary: JSON.stringify(d.entries), definitionTags: tagNames(d.tags), termTags: tagNames(head.tags) })),
                frequencies: entry.frequencies.filter(f => f.headwordIndex === 0).map(f => ({
                    dictionary: f.dictionary, frequencies: [{ value: f.frequency, displayValue: f.displayValue ?? f.frequency }] })),
                pitches: entry.pronunciations.filter(p => p.headwordIndex === 0).map(p => ({
                    dictionary: p.dictionary, pitches: p.pronunciations.filter(v => v.type === "pitch-accent").map(v => ({
                        position: v.position, nasal: v.nasalPositions, devoice: v.devoicePositions })) }))
            }};
        });
        const dictionaries = results.length ? await api.getDictionaryInfo() : [];
        if (!mine) {
            const used = new Set(results.flatMap(r => r.term.glossaries.map(g => g.dictionary)));
            return { results, reader, styles: dictionaries.filter(d => used.has(d.title) && d.styles)
                .map(d => ({ dictionary: d.title, styles: d.styles })) };
        }
        const where = sentenceMatch(selected(results).matched);
        const options = await api.optionsGet({ current: true });
        const anki = options.anki;
        const cardFormat = anki.cardFormats.find(format => format.type === "term" && format.deck && format.model);
        if (!anki.enable || !cardFormat) throw new Error("Set up a term card format in desktop Yomitan Anki settings.");
        const { AnkiNoteBuilder } = await import("./js/data/anki-note-builder.js");
        const { TemplateRendererProxy } = await import("./js/templates/template-renderer-proxy.js");
        const builder = globalThis.__gsmRemoteNoteBuilder ??= new AnkiNoteBuilder(api, new TemplateRendererProxy());
        const { getDynamicTemplates } = await import("./js/data/anki-template-util.js");
        const staticTemplates = anki.fieldTemplates ?? await api.getDefaultAnkiFieldTemplates();
        const details = { dictionaryEntry: raw[mine.index], cardFormat,
            context: { url: "", sentence: { text: mine.sentence, offset: where.offset },
                documentTitle: mine.scene, query: text, fullQuery: mine.sentence },
            template: staticTemplates + getDynamicTemplates(options, dictionaries), tags: anki.tags,
            duplicateScope: anki.duplicateScope, duplicateScopeCheckAllModels: anki.duplicateScopeCheckAllModels,
            resultOutputMode: options.general.resultOutputMode, glossaryLayoutMode: options.general.glossaryLayoutMode,
            compactTags: options.general.compactTags, dictionaryStylesMap: builder.getDictionaryStylesMap(
                dictionaries.map(d => ({ name: d.title, styles: d.styles }))) };
        let built = await builder.createNote(details);
        // GSM adds game audio and screenshots from its replay. Word audio and dictionary media come from Yomitan.
        if (built.requirements.length) {
            built = await builder.createNote({ ...details, requirements: built.requirements,
                mediaOptions: { screenshot: null, textParsing: { optionsContext: { current: true }, scanLength: options.scanning.length },
                    audio: { sources: options.audio.sources.filter(s => s.isInAnki !== false), preferredAudioIndex: null,
                        idleTimeout: anki.downloadTimeout, languageSummary: (await api.getLanguageSummaries()).find(s => s.iso === options.general.language),
                        enableDefaultAudioSources: options.audio.enableDefaultAudioSources } } });
        }
        const broken = Object.entries(built.note.fields).filter(([, value]) => /\{[^{}]+-render-error\}/.test(value));
        if (broken.length) throw new Error("Yomitan could not render " + broken.map(([field]) => field).join(", ") +
            ". " + built.errors.map(error => error.message || String(error)).join(" "));
        if (mine.reader === "local") return { note: built.note };
        const warnings = built.errors.map(error => error.message || String(error));
        const [check] = await api.getAnkiNoteInfo([built.note], false);
        const duplicate = existing(check.noteIds);
        if (duplicate) return confirmed("existing", duplicate);
        if (!check.canAdd) {
            throw new Error(check.error || warnings.join(" ") || "Anki rejected this card. Check your desktop card format.");
        }
        built.note.options.allowDuplicate = false;
        const noteId = await api.addAnkiNote(built.note);
        return confirmed("added", noteId, warnings);
    }
}
