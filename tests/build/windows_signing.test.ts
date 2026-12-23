import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {JSDOM} from 'jsdom';
import {describe, expect, it} from 'vitest';
import {windowsHelpers} from '../../scripts/native-paths.mjs';
import {checkComponents, compareFiles, componentPaths} from '../../scripts/windows-signing.mjs';

async function write(root:string, relative:string, data = relative) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), {recursive:true});
    await fs.writeFile(file, data);
}

async function fixture(onFinished:(cleanup:()=>Promise<void>)=>void) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-signpath-'));
    onFinished(() => fs.rm(root, {recursive:true, force:true}));
    const app = path.join(root, 'app');
    const components = path.join(root, 'components');
    for (const [arch, buildId] of [['x64', '0123456789abcdef'], ['x86', 'abcdef0123456789']]) {
        await write(app, `native/game-background-hooks/bin/${arch}/current.json`, JSON.stringify({buildId}));
    }
    const helpers = await windowsHelpers(app, 'x64');
    for (const file of Object.values(helpers)) await write(app, file);
    await write(app, 'native/onnxruntime/gsm_onnxruntime.dll');
    return {app, components, helpers};
}

describe('Windows component signing', () => {
    it('sends exactly the files allowed by the versioned SignPath policy', async ({onTestFinished}) => {
        const {app, components, helpers} = await fixture(onTestFinished);
        expect(await componentPaths(app)).toEqual(helpers);
        expect(helpers['x64/gsm-game-background.dll']).toContain('x64/0123456789abcdef/');
        expect(helpers['x86/gsm-game-background.dll']).toContain('x86/abcdef0123456789/');
        const xml = await fs.readFile('.github/signpath/Sign_Tauri_Components.xml', 'utf8');
        const doc = new JSDOM(xml, {contentType:'text/xml'}).window.document;
        expect(doc.querySelector('parameters > parameter[name="version"]')?.getAttribute('required')).toBe('true');
        const set = doc.querySelector('zip-file > pe-file-set')!;
        expect(set.getAttribute('product-name')).toBe('GameSentenceMiner');
        expect(set.getAttribute('product-version')).toBe('${version}');
        expect(set.querySelector('for-each > authenticode-sign')).toBeTruthy();
        const paths = Array.from(set.querySelectorAll('include'), entry => entry.getAttribute('path')!);
        expect(paths).toHaveLength(13);
        expect(paths.join(' ')).not.toMatch(/onnx|\*|\?/i);
        for (const file of paths) await write(components, file);
        await checkComponents(components, helpers);
        await fs.unlink(path.join(components, 'uninstall.exe'));
        await expect(checkComponents(components, helpers)).rejects.toThrow('Missing: uninstall.exe');
        await write(components, 'uninstall.exe');
        await write(components, 'unsigned-extra.dll');
        await expect(checkComponents(components, helpers)).rejects.toThrow('Unexpected: unsigned-extra.dll');
    });

    it('stops on unaccounted executables, missing hooks or invalid build directories', async ({onTestFinished}) => {
        const {app, helpers} = await fixture(onTestFinished);
        await write(app, 'future-helper.EXE');
        await expect(componentPaths(app)).rejects.toThrow('Unexpected: future-helper.EXE');
        await fs.unlink(path.join(app, 'future-helper.EXE'));
        await fs.unlink(path.join(app, helpers['x64/gsm-game-background.dll']));
        await expect(componentPaths(app)).rejects.toThrow('Missing: native/game-background-hooks/bin/x64/');
        await write(app, 'native/game-background-hooks/bin/x64/current.json', '{"buildId":"../../other"}');
        await expect(componentPaths(app)).rejects.toThrow('Invalid background hook buildId');
    });

    it('compares the packaged bytes even when the desktop binary was renamed', async ({onTestFinished}) => {
        const {app, components} = await fixture(onTestFinished);
        const mapping = {'GameSentenceMiner.exe': path.join(components, 'gsm-desktop.exe')};
        await write(components, 'gsm-desktop.exe', 'signed bytes');
        await write(app, 'GameSentenceMiner.exe', 'signed bytes');
        await compareFiles(app, mapping);
        await write(app, 'GameSentenceMiner.exe', 'changed bytes');
        await expect(compareFiles(app, mapping)).rejects.toThrow('differs from its verified input');
    });

    it('refuses unsigned rehearsals in a signed workflow', () => {
        for (const args of [['scripts/build-native-desktop.mjs', '--bundle-signpath', '--unsigned-sample'],
            ['scripts/windows-signing.mjs', 'sample']]) {
            expect(() => execFileSync(process.execPath, args, {
                env:{...process.env, SIGN_WINDOWS:'true'}, stdio:'pipe',
            })).toThrow(/SignPath requires|Refusing unsigned verification/);
        }
    });
});
