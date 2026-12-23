import * as fs from 'node:fs';
import {describe, expect, it} from 'vitest';

const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const config = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const bundle = JSON.parse(fs.readFileSync('src-tauri/tauri.bundle.conf.json', 'utf8'));

describe('native desktop distribution contract', () => {
    it('uses the native launcher for local starts and Tauri for watched development', () => {
        expect(packageJson.scripts.start).toContain('scripts/start-tauri.mjs');
        expect(packageJson.scripts.dev).toBe('tauri dev --config src-tauri/tauri.dev.conf.json');
        const devConfig = JSON.parse(fs.readFileSync('src-tauri/tauri.dev.conf.json', 'utf8'));
        expect(devConfig.build.beforeDevCommand).toBe('npm run dev:prepare && npm run dev:renderer');
    });

    it('keeps Electron out of dependencies and bundles one owned service tree', () => {
        for (const name of ['electron', 'electron-log', 'electron-store', 'electron-updater', 'electron-builder', '@electron/asar']) {
            expect(packageJson.dependencies[name]).toBeUndefined();
            expect(packageJson.devDependencies[name]).toBeUndefined();
        }
        expect(bundle.bundle.resources).toEqual({'../build/native-desktop/app/': 'app/'});
    });

    it('preserves installation identity and requires version-bound signed updates', () => {
        expect(config.identifier).toBe('com.beangate.gamesentenceminer');
        expect(config.plugins.updater.requireSignedVersion).toBe(true);
        const publicKey = Buffer.from(config.plugins.updater.pubkey, 'base64').toString('utf8');
        expect(publicKey).toMatch(/^untrusted comment: minisign public key/);
        expect(bundle.bundle.windows.nsis.installerHooks).toBe('windows-installer.nsh');
    });

    it('keeps local packaging separate from coordinated publication', () => {
        expect(packageJson.scripts['app:dist']).toContain('build-native-desktop.mjs');
        expect(packageJson.scripts['app:deploy']).toBeUndefined();
        const release = fs.readFileSync('.github/workflows/native_desktop.yml', 'utf8');
        expect(release).toContain('scripts/merge-native-updates.mjs');
        expect(release).toContain('scripts/sign-native-assets.mjs');
    });

    it('localizes migration progress, manual confirmation and recovery in every installer language', () => {
        const script = fs.readFileSync('src-tauri/windows-installer.nsh', 'utf8');
        const languages = ['English', 'Japanese', 'Ukrainian', 'SimpChinese', 'Korean', 'Spanish'];
        expect(bundle.bundle.windows.nsis.languages).toEqual(languages);
        const select = script.split('${Select} $LANGUAGE')[1].split('${EndSelect}')[0];
        const strings = [
            'GsmSwitch', 'GsmMigrationFailed', 'GsmUpdateFailed', 'GsmRemovalFailed',
            'GsmBackup', 'GsmInstall', 'GsmCleanup', 'GsmShortcuts', 'GsmComplete', 'GsmInterrupted',
        ];
        for (const language of languages) {
            const marker = language === 'English' ? '${CaseElse}' : '${Case} ${LANG_' + language.toUpperCase() + '}';
            const branch = select.split(marker)[1].split('${Case')[0];
            for (const name of strings) {
                const prompt = branch.split('StrCpy $' + name + ' "')[1].split('"')[0];
                expect(prompt).toBeTruthy();
                expect(prompt.includes('${VERSION}')).toBe(['GsmSwitch', 'GsmRemovalFailed'].includes(name));
            }
        }
    });

    it('lets CMake select the installed Visual Studio generator for Windows speech helpers', () => {
        const source = fs.readFileSync('scripts/build-windows-speech-helper.mjs', 'utf8');
        expect(source).not.toContain('Visual Studio 17 2022');
        expect(source).not.toContain("'-A', 'x64'");
    });

    it('keeps every desktop webview and cache path inside the active GSM profile directory', () => {
        const rustFiles: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
                const full = `${dir}/${entry.name}`;
                if (entry.isDirectory()) walk(full);
                else if (entry.name.endsWith('.rs')) rustFiles.push(full);
            }
        };
        walk('src-tauri/src');

        const missingProfileDir: string[] = [];
        const identifierPaths: string[] = [];
        for (const file of rustFiles) {
            const source = fs.readFileSync(file, 'utf8');
            const builders = (source.match(/WebviewWindowBuilder::new\(/g) ?? []).length;
            const profileDirs = (source.match(/apply_profile_data_directory\(/g) ?? []).length;
            if (builders > 0 && profileDirs < builders) {
                missingProfileDir.push(`${file} (${builders} builders, ${profileDirs} apply_profile_data_directory calls)`);
            }
            const forbidden = source.match(/\.\s*(?:app_cache_dir|app_local_data_dir|app_data_dir|app_config_dir|app_log_dir)\s*\(/g);
            if (forbidden) {
                identifierPaths.push(`${file}: ${forbidden.join(', ')}`);
            }
        }
        expect(missingProfileDir).toEqual([]);
        expect(identifierPaths).toEqual([]);
    });
});
