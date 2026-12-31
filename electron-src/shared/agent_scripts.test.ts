import { describe, expect, it } from "vitest";

import {
    buildAgentScriptCandidateList,
    filterAgentScriptCandidatesForQuery,
    formatAgentScriptDisplay,
    getAgentScriptSearchQueries,
    getHighConfidenceAgentScriptCandidate,
    isListableAgentScriptPath,
    scoreAgentScriptForContext,
    scoreAgentScriptForQuery,
} from "./agent_scripts.js";

describe("agent script helpers", () => {
    it("ignores private and library script files", () => {
        expect(isListableAgentScriptPath(".\\_ExecutionWatch.js")).toBe(false);
        expect(isListableAgentScriptPath(".\\libCitra.js")).toBe(false);
        expect(isListableAgentScriptPath(".\\NS_01000AE01954A000_Unicorn_Overlord.js")).toBe(true);
    });

    it("formats agent script file names as readable game labels", () => {
        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\NS_01000AE01954A000_Unicorn_Overlord.js"
            )
        ).toMatchObject({
            title: "Unicorn Overlord",
            metadata: "Switch | 01000AE01954A000",
        });

        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\3DS_Japan_Devil_Survivor_2_Record_Breaker.js"
            )
        ).toMatchObject({
            title: "Devil Survivor 2 Record Breaker",
            metadata: "3DS | Japan",
        });

        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\NS_01001DC01486A000_Tsukihime_EN.js"
            )
        ).toMatchObject({
            title: "Tsukihime",
            metadata: "Switch | 01001DC01486A000 | English",
        });

        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\PC_Steam_Unity_AI_The_Somnium_Files_-_nirvanA_Initiative.js"
            )
        ).toMatchObject({
            title: "AI The Somnium Files - nirvanA Initiative",
            metadata: "PC | Steam | Unity",
        });

        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\PS2_SLPM65732_Akai_Ito.js"
            )
        ).toMatchObject({
            title: "Akai Ito",
            metadata: "PS2 | SLPM65732",
        });

        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\PC98_Leaf_Kizuato.js"
            )
        ).toMatchObject({
            title: "Kizuato",
            metadata: "PC-98 | Leaf",
        });

        expect(
            formatAgentScriptDisplay(
                "C:\\Agent\\data\\scripts\\HCode\\v16032_TAISHOxALICE_Episode_1.js"
            )
        ).toMatchObject({
            title: "TAISHOxALICE Episode 1",
            metadata: "H-Code | v16032",
        });
    });

    it("centralizes candidate ranking and query filtering", () => {
        const candidates = buildAgentScriptCandidateList({
            query: "Unicorn Overlord",
            scripts: [
                "C:\\Agent\\data\\scripts\\PC_Unrelated_Game.js",
                "C:\\Agent\\data\\scripts\\NS_01000AE01954A000_Unicorn_Overlord.js",
            ],
            resolvedCandidates: [
                {
                    path: "C:\\Agent\\data\\scripts\\NS_01000AE01954A000_Unicorn_Overlord.js",
                    reason: "matched_name",
                    score: 0.12,
                },
            ],
        });

        expect(candidates[0]).toMatchObject({
            path: "C:\\Agent\\data\\scripts\\NS_01000AE01954A000_Unicorn_Overlord.js",
            reason: "matched_name",
        });

        expect(filterAgentScriptCandidatesForQuery(candidates, "unicorn")).toEqual([
            candidates[0],
        ]);
    });

    it("matches title substrings in either direction despite separators", () => {
        const scriptPath =
            "C:\\Agent\\data\\scripts\\PC_Steam_Resident_Evil_HD_REMASTER.js";

        expect(scoreAgentScriptForQuery("ResidentEvil", scriptPath)).toBeLessThan(0.1);
        expect(
            scoreAgentScriptForQuery(
                "CAPCOM | Resident Evil HD REMASTER™ | DirectX 11",
                scriptPath
            )
        ).toBeLessThan(0.1);
    });

    it("ranks all capture hints without filtering out executable or scene matches", () => {
        const candidates = buildAgentScriptCandidateList({
            searchContext: {
                sceneName: "Tsukihime",
                windowTitle: "Resident Evil HD REMASTER",
                processName: "C:\\Games\\UnicornOverlord-Win64-Shipping.exe",
            },
            scripts: ["PC_Unrelated.js", "PC_Tsukihime.js", "PC_Resident_Evil_HD_REMASTER.js", "PC_Unicorn_Overlord.js"],
        });
        expect(candidates.slice(0, 3).map((candidate) => candidate.path)).toEqual(
            expect.arrayContaining(["PC_Tsukihime.js", "PC_Resident_Evil_HD_REMASTER.js", "PC_Unicorn_Overlord.js"])
        );
        expect(candidates[3]).toMatchObject({ path: "PC_Unrelated.js", score: 1 });
        expect(getHighConfidenceAgentScriptCandidate(candidates)).toBeNull();
    });

    it("ignores the Lichii emulator name when searching for game scripts", () => {
        expect(getAgentScriptSearchQueries({ processName: "LICHII.EXE", windowTitle: "Lichii" })).toEqual([]);
        expect(getAgentScriptSearchQueries({
            processName: "lichii.exe",
            windowTitle: "Lichii | ANONYMOUS;CODE",
        })).toEqual(["anonymous code"]);
    });

    it("uses corroborating context to rank otherwise equally strong matches", () => {
        const candidates = buildAgentScriptCandidateList({
            searchContext: {
                sceneName: "Tsukihime",
                windowTitle: "Resident Evil HD REMASTER",
                processName: "ResidentEvil.exe",
            },
            scripts: ["PC_Tsukihime.js", "PC_Resident_Evil_HD_REMASTER.js"],
        });
        expect(candidates[0].path).toBe("PC_Resident_Evil_HD_REMASTER.js");
        expect(candidates[0].score).toBeLessThan(candidates[1].score!);
    });

    it("does not invent high confidence from blank, generic, or repeated partial context", () => {
        const candidates = buildAgentScriptCandidateList({ scripts: ["PC_Game.js", "PC_Persona_4.js"] });
        expect(candidates.every((candidate) => candidate.score === 1)).toBe(true);
        expect(getHighConfidenceAgentScriptCandidate(candidates)).toBeNull();
        for (const processName of ["game.exe", "C:\\Games\\main.exe", "yuzu.exe", "UnityPlayer.exe", "nw.exe"]) {
            expect(scoreAgentScriptForContext({ processName }, "PC_Game_UnityPlayer_NW.js")).toBe(1);
        }
        expect(scoreAgentScriptForContext({ sceneName: "Persona", windowTitle: "Persona", processName: "Persona.exe" }, "PC_Persona_4.js")).toBeGreaterThan(0.15);
        expect(scoreAgentScriptForContext({ sceneName: "Octopath Traveler 0" }, "PC_Octopath_Traveler_2.js")).toBeGreaterThan(0.15);
        expect(scoreAgentScriptForContext({ windowTitle: "Persona 4 - Golden" }, "PC_Persona_4.js")).toBeGreaterThan(0.15);
    });

    it("preserves resolver scores and explicit ID precedence over title guesses", () => {
        const candidates = buildAgentScriptCandidateList({
            searchContext: { sceneName: "Persona 4" },
            scripts: ["PC_Persona_4.js", "NS_01000AE01954A000_Unicorn_Overlord.js"],
            resolvedCandidates: [
                { path: "PC_Persona_4.js", reason: "matched_fuzzy_name", score: 0.7 },
                { path: "NS_01000AE01954A000_Unicorn_Overlord.js", reason: "matched_title_id", score: 0.01 },
            ],
            resolvedPath: "PC_Persona_4.js",
        });
        expect(candidates[1]).toMatchObject({ path: "PC_Persona_4.js", score: 0.7 });
        expect(getHighConfidenceAgentScriptCandidate(candidates)?.path).toBe("NS_01000AE01954A000_Unicorn_Overlord.js");
    });

    it("keeps an explicitly chosen path before an equally scored inferred candidate", () => {
        const candidates = buildAgentScriptCandidateList({
            resolvedCandidates: [
                { path: "PC_Tsukihime.js", reason: "matched_name", score: 0 },
                { path: "NS_01000AE01954A000_Unicorn_Overlord.js", reason: "matched_title_id", score: 0.01 },
            ],
            resolvedPath: "PC_Tsukihime.js",
            resolvedReason: "matched_explicit_path",
            resolvedScore: 0,
        });
        expect(getHighConfidenceAgentScriptCandidate(candidates)).toMatchObject({ path: "PC_Tsukihime.js", reason: "matched_explicit_path" });
    });

    it("only recommends a clear high-confidence result", () => {
        expect(getHighConfidenceAgentScriptCandidate([{ path: "PC_Tsukihime.js", score: 0.04 }, { path: "PC_Other.js", score: 0.8 }])?.path).toBe("PC_Tsukihime.js");
        expect(getHighConfidenceAgentScriptCandidate([{ path: "PC_Tsukihime.js", score: 0.04 }, { path: "PC_Tsukihime_EN.js", score: 0.05 }])).toBeNull();
        expect(getHighConfidenceAgentScriptCandidate([{ path: "PC_Tsukihime.js", score: 0.3 }])).toBeNull();
        expect(getHighConfidenceAgentScriptCandidate([{ path: "PC_Tsukihime.js" }])).toBeNull();
    });

    it("does not recommend a different platform even when its title matches exactly", () => {
        const pc = { path: "PC_Tsukihime.js", score: 0.04 };
        const ns = { path: "NS_01001DC01486A000_Tsukihime.js", score: 0.04 };
        expect(getHighConfidenceAgentScriptCandidate([pc], { isSwitchTarget: true })).toBeNull();
        expect(getHighConfidenceAgentScriptCandidate([ns], { isSwitchTarget: false })).toBeNull();
        expect(getHighConfidenceAgentScriptCandidate([pc, ns], { isSwitchTarget: true })).toEqual(ns);
        expect(getHighConfidenceAgentScriptCandidate([pc, ns], { isSwitchTarget: false })).toEqual(pc);
    });
});

describe("Agent script library search", () => {
    const quest = "C:\\scripts\\PC_Steam_Unreal_Dragon.Quest.XI.S_Echoes.of.an.Elusive.Age.js";
    const remake = "C:\\scripts\\NS_01003E601E324000_Dragon_Quest_III_Hd-2D_Remake.js";
    const title = "DRAGON QUEST XI S: Echoes of an Elusive Age";
    const scripts = [remake, "PC_Steam_Like.a.dragon.Gaiden.js", quest, "PC_Death_end_reQuest.js"];
    const names = { [quest]: title };

    it.each([
        [{ sceneName: "DRAGON QUEST XI S" }, "scene"],
        [{ windowTitle: "Dragon Quest 11 S™ - Definitive Edition | DirectX 11" }, "window"],
        [{ processName: '"C:\\Games\\DQ11S-Win64-Shipping.exe"' }, "process"],
        [{ processName: "DQXI.exe" }, "process"],
    ] as const)("recognizes the numbered game and its subtitle using %o", (searchContext, matchedBy) => {
        const entries = buildAgentScriptCandidateList({ scripts, names, searchContext });
        expect(getHighConfidenceAgentScriptCandidate(entries)).toMatchObject({
            path: quest, matchedBy, display: { title, platform: "PC", details: ["Steam", "Unreal"] },
            alternateTitle: "",
        });
        expect(entries.filter(entry => entry.score < 1)).toHaveLength(1);
    });

    it("finds short names, typos, mixed metadata, file paths and partial IDs without mixing up sequels", () => {
        const entries = buildAgentScriptCandidateList({ scripts, names });
        const paths = (query: string) => filterAgentScriptCandidatesForQuery(entries, query).map(entry => entry.path);
        for (const query of ["DQ11S", "dqxi", "ｄｑ１１ｓ", "quest 11", "dragon quset 11 s", "pc dq11s", "Unreal XI",
            "DRAGON.QUEST.XI.S", quest.replace(/\\/g, "/")]) {
            expect(paths(query), query).toEqual([quest]);
        }
        for (const query of ["dragon quest i", "dragon quest 1", "dq1", "switch dq11s", "dragon 7", "scripts"]) {
            expect(paths(query), query).toEqual([]);
        }
        expect(paths("dragon quest 3")).toEqual([remake]);
        expect(paths("01003e60")).toEqual([remake]);
        expect(paths("11")).toEqual([quest]);
        expect(paths("s")).not.toHaveLength(scripts.length);
    });

    it("preserves Japanese spelling and alternate names without duplicating the main title", () => {
        const azure = "PC_Steam_Ao_no_Kiseki.js";
        const entries = buildAgentScriptCandidateList({
            scripts: [azure, "PC_Unrelated.js"],
            names: { [azure]: "Ao no Kiseki / Trails to Azure (碧の軌跡)" },
            searchContext: { windowTitle: "碧の軌跡" },
        });
        expect(getHighConfidenceAgentScriptCandidate(entries)).toMatchObject({
            path: azure, matchedBy: "window", alternateTitle: "Trails to Azure / 碧の軌跡",
        });
        expect(filterAgentScriptCandidatesForQuery(entries, "trails azure")).toEqual([entries[0]]);
        expect(scoreAgentScriptForQuery("バラ", "PC_ハラ.js")).toBe(1);
        expect(scoreAgentScriptForQuery("ﾊﾞﾗ", "PC_バラ.js")).toBe(0);
        expect(scoreAgentScriptForQuery("pokemon", "PC_Pokémon.js")).toBe(0);
    });

    it("prefers a title in the filename over a reused script header", () => {
        const original = "PC_Steam_MAGES_STEINS_GATE_0.js";
        const copy = "PC_Steam_MAGES_Memories_Off_Yubikiri_No_Kioku.js";
        const entries = buildAgentScriptCandidateList({
            scripts: [copy, original],
            names: { [original]: "STEINS;GATE 0", [copy]: "STEINS;GATE 0" },
            searchContext: { sceneName: "STEINS;GATE 0" },
        });
        expect(getHighConfidenceAgentScriptCandidate(entries)?.path).toBe(original);
        expect(getHighConfidenceAgentScriptCandidate(entries.filter(entry => entry.path === copy))).toBeNull();
        expect(filterAgentScriptCandidatesForQuery(entries.reverse(), "Steins Gate 0")[0].path).toBe(original);
    });

    it("uses the filename ID when the header disagrees and falls back to a header-only ID", () => {
        const id = "0100B6900A668000";
        const withId = "NS_01005F80112B0000_Code_Realize_Shirogane_no_Kiseki.js";
        const withoutId = "NS_Code_Realize_Saikou_no_Hanataba.js";
        const entries = buildAgentScriptCandidateList({
            scripts: [withId, withoutId],
            names: { [withId]: "[" + id + "] Shirogane no Kiseki", [withoutId]: "[" + id + "] Saikou no Hanataba" },
            searchContext: { titleId: id },
        });
        expect(getHighConfidenceAgentScriptCandidate(entries)).toMatchObject({
            path: withoutId, display: { details: [id] }, matchedBy: "id",
        });
        expect(filterAgentScriptCandidatesForQuery(entries, id.toLowerCase())).toEqual([entries[0]]);
        expect(filterAgentScriptCandidatesForQuery(entries, "0100b690")).toEqual([entries[0]]);
        expect(filterAgentScriptCandidatesForQuery(entries, "01005f80")).toEqual([entries[1]]);
    });

    it("treats an emulator title ID as stronger than a name and leaves region variants up to the user", () => {
        const variant = remake.replace(".js", "_EN.js");
        const searchContext = { windowTitle: "Ryujinx | Another Game [01003e601e324000] v1.0.0" };
        const entries = buildAgentScriptCandidateList({ scripts: [...scripts, "PC_Another_Game.js"], searchContext });
        expect(getHighConfidenceAgentScriptCandidate(entries)).toMatchObject({ path: remake, matchedBy: "id" });
        const both = buildAgentScriptCandidateList({ scripts: [...scripts, variant], searchContext });
        expect(getHighConfidenceAgentScriptCandidate(both)).toBeNull();
        expect(new Set(both.filter(entry => entry.compatible).map(entry => entry.path))).toEqual(new Set([remake, variant]));
        const wrongId = buildAgentScriptCandidateList({
            scripts, searchContext: { sceneName: "Dragon Quest III", titleId: "0100000000000000" },
        });
        expect(getHighConfidenceAgentScriptCandidate(wrongId)).toBeNull();
        expect(filterAgentScriptCandidatesForQuery(wrongId, "Dragon Quest III")[0].path).toBe(remake);
    });

    it.each([
        ["C:\\games\\Example.nsp", "Switch"], ["C:\\games\\Example.xci", "Switch"], ["citra.exe", "3DS"],
        ["PPSSPPWindows64.exe", "PSP"], ["Example.exe", "PC"],
    ])("scopes recommendations for %s to %s without hiding the rest of the library", (processName, platform) => {
        const entries = buildAgentScriptCandidateList({
            scripts: ["PC_Example.js", "NS_Example.js", "3DS_Japan_Example.js", "PSP_Example.js"],
            searchContext: { processName, sceneName: "Example" },
        });
        expect(getHighConfidenceAgentScriptCandidate(entries)?.display.platform).toBe(platform);
        expect(filterAgentScriptCandidatesForQuery(entries, "example")).toHaveLength(4);
    });

    it("keeps variants as possible matches and ignores common fragments and missing installments", () => {
        const entries = buildAgentScriptCandidateList({
            scripts: ["PC_Persona_3_Reload.js", "PC_Persona_3_Portable.js", "PC_Depersonalization.js", "PC_Persona_4_Golden.js"],
            searchContext: { sceneName: "Persona 3" },
        });
        expect(getHighConfidenceAgentScriptCandidate(entries)).toBeNull();
        expect(entries.filter(entry => entry.score <= 0.32).map(entry => entry.display.title))
            .toEqual(["Persona 3 Portable", "Persona 3 Reload"]);
        expect(scoreAgentScriptForContext({ sceneName: "Persona" }, "PC_Depersonalization.js")).toBe(1);
        expect(scoreAgentScriptForContext({ sceneName: "Octopath Traveler II" }, "PC_Octopath_Traveler.js")).toBe(1);
        expect(scoreAgentScriptForContext({ sceneName: "Dragon Quset XI S" }, quest)).toBeGreaterThan(0.15);
    });
});
