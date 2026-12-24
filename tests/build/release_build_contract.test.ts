import fs from 'node:fs';
import {createRequire} from 'node:module';
import {describe, expect, it} from 'vitest';
const {load}=createRequire(import.meta.url)('js-yaml');
const workflow=(name:string)=>load(fs.readFileSync('.github/workflows/'+name,'utf8'));
const action=(name:string)=>load(fs.readFileSync(`.github/actions/${name}/action.yml`,'utf8'));
const native=workflow('native_desktop.yml');

describe('coordinated native release',()=>{
    it('publishes dev beta prereleases on main without dispatching Intel macOS',()=>{
        const stable = workflow('release_exe.yml').jobs.release;
        const preview = workflow('dev_release_exe.yml');
        expect(stable.uses).toBe('./.github/workflows/native_desktop.yml');
        expect(stable.with.publish).toBe(true);
        expect(Object.keys(preview.on).sort()).toEqual(['push', 'workflow_dispatch']);
        expect(preview.on.push.branches).toEqual(['main']);
        expect(preview.jobs.preview.uses).toBe(stable.uses);
        expect(preview.on.workflow_dispatch.inputs.electron_beta).toBeUndefined();
        expect(native.on.workflow_call.inputs.electron_beta).toBeUndefined();
        expect(preview.on.workflow_dispatch.inputs.portable_only.default).toBe(false);
        expect(preview.on.workflow_dispatch.inputs.include_intel_mac).toBeUndefined();
        expect(preview.jobs.preview.with).toEqual({
            portable_preview: '${{ inputs.portable_only == true }}',
            prerelease: true,
            publish: '${{ inputs.portable_only != true }}',
            skip_units: "${{ github.event_name == 'push' }}",
        });
        expect(preview.jobs.preview.secrets).toBe('inherit');
        expect(preview.concurrency.group).not.toContain('github.ref');
        expect(preview.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'push' }}");
        expect(preview.permissions.contents).toBe('write');
        expect(preview.permissions.actions).toBe('read');
        expect(preview.jobs['dispatch-intel-mac']).toBeUndefined();
        expect(fs.existsSync('.github/workflows/dev_release_intel_mac.yml')).toBe(false);

        expect(workflow('release_exe.yml').permissions.contents).toBe('write');
        expect(workflow('release_artifacts_only.yml').permissions.contents).toBe('read');
        expect(workflow('release_artifacts_only.yml').jobs.release.uses).toBe(stable.uses);
        expect(workflow('release_artifacts_only.yml').jobs.release.with).toEqual({
            publish: false,
            prerelease: false,
            platform: '${{ inputs.platform }}',
            upload_signpath_inputs: true,
        });
        expect(workflow('release_artifacts_only.yml').jobs.release.secrets).toBeUndefined();
        expect(workflow('dev_windows_unpacked.yml').permissions.contents).toBe('read');
        expect(fs.existsSync('.github/workflows/build_overlay_server.yml')).toBe(false);
        expect(fs.existsSync('.github/workflows/release_linux.yml')).toBe(false);
        expect(fs.existsSync('.github/workflows/release_windows.yml')).toBe(false);
        expect(fs.existsSync('.github/workflows/windows_release_migration.yml')).toBe(false);
        expect(native.permissions).toBeUndefined();
        expect(native.jobs.publish.permissions).toBeUndefined();
        expect(native.jobs.attach.permissions).toBeUndefined();
        expect(native.jobs.version.permissions.contents).toBe('read');
        expect(native.jobs.frontend_checks.permissions.contents).toBe('read');
        expect(native.jobs.build.permissions.contents).toBe('read');
        expect(native.jobs.build.steps).toContainEqual(expect.objectContaining({
            if: 'inputs.portable_preview',
            uses: 'actions/upload-artifact@v7',
            with: expect.objectContaining({path: 'dist/native-preview/*.zip'}),
        }));
        expect(native.jobs.units.if).toBe('(inputs.publish || inputs.signed_trial) && !inputs.skip_units');
        expect(native.jobs.units.uses).toBe('./.github/workflows/desktop_verify.yml');
        expect(native.jobs.frontend_checks.if).toBe(native.jobs.units.if);
    });

    it('uses the renderer commit for tests, packages, prerelease metadata and publication', () => {
        const commit = '${{ needs.version.outputs.commit }}';
        expect(native.jobs.version.outputs.commit).toBe('${{ steps.version.outputs.commit }}');
        expect(native.jobs.version.steps.find((step:{id?:string}) => step.id === 'version').run)
            .toContain('git rev-parse HEAD');
        for (const name of ['frontend_checks', 'build', 'trial', 'publish', 'attach']) {
            const checkout = native.jobs[name].steps.find((step:{uses?:string}) => step.uses?.startsWith('actions/checkout@'));
            expect(checkout.with.ref).toBe(commit);
        }
        expect(native.jobs.units.with.checkout_ref).toBe(commit);
        expect(workflow('desktop_verify.yml').jobs.test.steps[0].with.ref).toBe('${{ inputs.checkout_ref }}');
        expect(native.jobs.build.steps.find((step:{run?:string}) => step.run?.includes('write-prerelease-metadata')).run)
            .toContain(`--commit "${commit}"`);
        expect(native.jobs.publish.steps.find((step:{run?:string}) => step.run?.includes('publish-native-assets')).env.GSM_RELEASE_COMMIT)
            .toBe(commit);
        for (const job of ['frontend_checks', 'units']) {
            expect(native.jobs.publish.if).toContain(`inputs.skip_units && inputs.prerelease && needs.${job}.result == 'skipped'`);
        }
    });

    it('defaults to a signed, read-only stable trial with the real merge and a dry-run mirror plan', () => {
        const workflowFile = workflow('release_exe.yml');
        expect(workflowFile.on.workflow_dispatch.inputs.mode).toMatchObject({
            type: 'choice', default: 'trial', options: ['trial', 'publish'],
        });
        expect(workflowFile.jobs.release.if).toBe("inputs.mode == 'publish'");
        expect(workflowFile.jobs.trial).toMatchObject({
            if: "inputs.mode == 'trial'",
            uses: workflowFile.jobs.release.uses,
            permissions: {contents: 'read', actions: 'read', 'id-token': 'write'},
            with: {signed_trial: true, publish: false},
            secrets: 'inherit',
        });
        expect(workflowFile.jobs.trial.with.force_rebuild).toBeUndefined();
        const trial = native.jobs.trial;
        expect(trial.permissions.contents).toBe('read');
        expect(trial.needs).toEqual(['version', 'frontend_checks', 'units', 'build']);
        expect(trial.if).toBe('inputs.signed_trial && !inputs.publish && !inputs.attach_to_release');
        for (const job of [native.jobs.publish, native.jobs.attach]) expect(job.if).toContain('!inputs.signed_trial');
        const commands = trial.steps.map((step:{run?:string}) => step.run || '').join('\n');
        expect(commands).not.toMatch(/--publish|publish-native-assets|attach-native-platform|gh release|git push/);
        expect(commands).toContain('--dry-run --require-both --verify-hashes');
        for (const script of ['merge-native-updates.mjs', 'render-release-body.mjs']) {
            const production = native.jobs.publish.steps.find((step:{run?:string}) => step.run?.includes(script));
            expect(trial.steps).toContainEqual(production);
        }
        expect(trial.steps).toContainEqual(expect.objectContaining({
            uses: 'actions/upload-artifact@v7', with: expect.objectContaining({name: 'signed-trial-metadata'}),
        }));
    });

    it('shares one renderer, runs frontend tests off the build critical path, and keeps GUI smoke tests out of builds', () => {
        const steps = native.jobs.build.steps as Array<{uses?:string;run?:string;with?:{name?:string}}>;
        const commands = steps.map(step => step.run || '').join('\n');
        expect(native.on.pull_request).toBeUndefined();
        expect(native.jobs.version.steps).toContainEqual(expect.objectContaining({
            uses: './.github/actions/desktop-frontend',
            with: expect.objectContaining({upload: true, 'run-tests': 'false'}),
        }));
        expect(native.jobs.frontend_checks.steps).toContainEqual(expect.objectContaining({
            uses: './.github/actions/desktop-frontend',
            with: expect.objectContaining({upload: false, 'run-tests': 'true', 'reuse-renderer': 'true'}),
        }));
        expect(steps.find(step => step.uses?.startsWith('actions/download-artifact@'))?.with?.name).toBe('desktop-web-resources');
        expect(commands).not.toMatch(/build:tauri|build-native-dev|npm run build(?:\s|$)/m);
        expect(commands).not.toMatch(/test-native-package|test-native-linux|check-native-desktop/);
        const smoke = workflow('desktop_smoke.yml');
        expect(Object.keys(smoke.on).sort()).toEqual(['workflow_call', 'workflow_dispatch']);
        const mac = workflow('release_mac.yml');
        expect(mac.on.workflow_dispatch.inputs.platform).toBeUndefined();
        expect(mac.jobs.build.with.platform).toBe('darwin-arm64');
        expect(mac.jobs.smoke.with.platform).toBe('darwin-arm64');
        expect(mac.jobs.smoke).toMatchObject({needs:'build',uses:'./.github/workflows/desktop_smoke.yml'});
        expect(smoke.jobs.smoke.steps).toContainEqual(expect.objectContaining({
            uses: 'actions/download-artifact@v8',
            with: expect.objectContaining({'run-id': '${{ inputs.run_id }}'}),
        }));
        const checks = workflow('desktop_verify.yml').jobs.test;
        expect(JSON.stringify(checks.steps)).not.toMatch(/build-native-dev|check-native-desktop|test-native-linux/);
        const cargoTests = checks.steps.flatMap((step:{run?:string}) => step.run?.match(/^cargo test\b[^\n]*/gm) || []);
        expect(cargoTests).toHaveLength(2);
        expect(cargoTests).toContainEqual(expect.stringContaining('--workspace --exclude gsm-agent'));
        expect(cargoTests).toContainEqual(expect.stringContaining('-p gsm-agent'));
    });

    it('caches Rust workspace dependencies and prebuilt helpers and runs ScreenAI lib tests only', () => {
        const rustAction = action('desktop-rust');
        expect(rustAction.runs.steps).toContainEqual(expect.objectContaining({
            uses: 'Swatinem/rust-cache@v2',
        }));
        const steps = native.jobs.build.steps as Array<{id?:string;uses?:string;run?:string;if?:string}>;
        const versionIdx = steps.findIndex(step => step.run?.includes('sync:version'));
        for (const cacheId of ['screenai-cache', 'agent-host-cache', 'replay-cache', 'win-helpers-cache']) {
            const idx = steps.findIndex(step => step.id === cacheId);
            expect(idx).toBeGreaterThan(-1);
            expect(idx).toBeLessThan(versionIdx);
        }
        expect(steps.some(step => step.id === 'input-server-cache')).toBe(false);
        expect(steps.some(step => step.uses?.startsWith('compnerd/gha-setup-swift@'))).toBe(false);
        const screenAiTests = steps.filter(step => step.run?.includes('real_worker_reads'));
        expect(screenAiTests).toHaveLength(2);
        for (const step of screenAiTests) {
            expect(step.run).toContain('-p gsm-overlay --lib real_worker_reads');
        }
        expect(steps).toContainEqual(expect.objectContaining({
            if: 'always()',
            run: expect.stringContaining('$CARGO_TARGET_DIR/release/bundle'),
        }));
    });

    it('exercises the final Windows installer immediately after the Windows build uploads it',()=>{
        const steps = native.jobs.build.steps as Array<{uses?:string;run?:string;if?:string;with?:{name?:string}}>;
        const uploadIdx = steps.findIndex(
            step => step.uses === 'actions/upload-artifact@v7' && step.with?.name === 'native-release-${{ matrix.platform }}',
        );
        const prepareIdx = steps.findIndex(step => step.run?.includes('scripts/windows-handoff-test/prepare.ps1'));
        const exerciseIdx = steps.findIndex(step => step.run?.includes('scripts/windows-handoff-test/exercise.mjs'));
        expect(uploadIdx).toBeGreaterThan(-1);
        expect(prepareIdx).toBeGreaterThan(uploadIdx);
        expect(exerciseIdx).toBeGreaterThan(prepareIdx);
        expect(steps[prepareIdx].if).toBe("(inputs.publish || inputs.signed_trial) && runner.os == 'Windows'");
        expect(steps[exerciseIdx].if).toBe(steps[prepareIdx].if);
    });

    it('publishes beta prereleases after existing tags and exports notes under the name the app reads',()=>{
        const versionRun = native.jobs.version.steps.find((step:{id?:string})=>step.id === 'version').run;
        expect(versionRun).toContain('--preid beta --after-published');
        expect(versionRun).toContain('--remote-tags');
        expect(native.jobs.version.steps[0].with['fetch-depth']).not.toBe(0);
        expect(versionRun).not.toContain('--preid preview');
        const notes = native.jobs.publish.steps.find((step:{run?:string})=>step.run?.includes('export-changelog-release-asset'));
        expect(notes.run).toContain('changelog-v${RELEASE_VERSION}.json');
    });

    it('uses the same three supported platforms for release, preview and smoke jobs',()=>{
        const platforms = JSON.parse(fs.readFileSync('.github/desktop-platforms.json', 'utf8'));
        const selector = native.jobs.version.steps.find((step:{id?:string}) => step.id === 'platforms');
        expect(selector.env.PLATFORM).toBe("${{ inputs.publish && 'all' || inputs.platform || 'all' }}");
        expect(native.on.workflow_call.inputs.exclude_intel_mac).toBeUndefined();
        expect(selector.run).toContain('.github/desktop-platforms.json');
        expect(selector.run).toContain('Stable releases must run unit checks.');
        expect(native.jobs.build.strategy.matrix).toBe('${{ fromJSON(needs.version.outputs.matrix) }}');
        const supported = ['win32-x64','linux-x64','darwin-arm64'];
        expect(platforms.map((entry:{platform:string})=>entry.platform)).toEqual(supported);
        expect(platforms.find((entry:{platform:string})=>entry.platform==='darwin-arm64').os).toBe('macos-15');
        for (const name of ['dev_windows_unpacked.yml', 'release_artifacts_only.yml', 'desktop_smoke.yml']) {
            expect(workflow(name).on.workflow_dispatch.inputs.platform.options.slice().sort()).toEqual(['all', ...supported].sort());
        }
        const commands=native.jobs.build.steps.map((step:{run?:string})=>step.run||'').join('\n');
        expect(commands).not.toContain('npm run build:input-server');
        expect(commands).not.toContain('GSM_PREBUILT_INPUT_SERVER');
        expect(commands).not.toContain('gh release download overlay-server');
    });

    it('publishes only after selected platform builds and verification succeed, and attaches async platforms safely',()=>{
        expect(native.jobs.publish.needs).toEqual(['version','frontend_checks','units','build']);
        expect(native.jobs.publish.if).toContain("needs.build.result == 'success'");
        expect(native.jobs.publish.if).not.toContain('electron_beta');
        const commands=native.jobs.publish.steps.map((step:{run?:string})=>step.run||'').join('\n');
        expect(commands.indexOf('merge-native-updates.mjs')).toBeLessThan(commands.indexOf('publish-native-assets.mjs'));
        expect(commands).not.toMatch(/--allow-missing|--pending-intel-mac/);
        expect(commands).toContain('export-changelog-release-asset.mjs');

        expect(native.jobs.attach.needs).toEqual(['version', 'build']);
        const attachCommands=native.jobs.attach.steps.map((step:{run?:string})=>step.run||'').join('\n');
        expect(attachCommands.indexOf('publish-download-assets.mjs')).toBeLessThan(attachCommands.indexOf('attach-native-platform.mjs'));
    });

    it('signs previews and async attachments on every OS and signs stable Windows updates after SignPath',()=>{
        const steps=native.jobs.build.steps as Array<{id?:string;uses?:string;run?:string;if?:string;with?:Record<string,string>}>;
        const previewSigning = steps.find(step => step.run === 'node scripts/build-native-desktop.mjs --signed');
        expect(previewSigning?.if).toBe("(inputs.publish || inputs.signed_trial || inputs.attach_to_release) && (runner.os != 'Windows' || inputs.prerelease)");
        expect(native.jobs.build.env.SIGN_WINDOWS).toBe("${{ matrix.platform == 'win32-x64' && !inputs.prerelease && (inputs.publish || inputs.signed_trial) }}");
        const signPath = steps.filter(step => step.uses?.startsWith('signpath/'));
        expect(signPath).toHaveLength(2);
        expect(native.jobs.build.env.STAGE_SIGNPATH).toContain('!inputs.prerelease && !inputs.portable_preview && (inputs.publish || inputs.signed_trial || inputs.upload_signpath_inputs)');
        for (const [index, id, slug] of [[0,'windows-components','Sign_Tauri_Components'],[1,'windows-installer','Sign_Tauri_Exe']] as const) {
            const step = signPath[index];
            expect(step.if).toBe("env.SIGN_WINDOWS == 'true'");
            expect(step.with).toMatchObject({
                'signing-policy-slug': 'release-signing',
                'artifact-configuration-slug': slug,
                'github-artifact-id': '${{ steps.' + id + '.outputs.artifact-id }}',
                'wait-for-completion': true,
                'wait-for-completion-timeout-in-seconds': 1800,
            });
            const upload = steps.findIndex(step => step.id === id);
            expect(steps[upload].if).toBe("env.STAGE_SIGNPATH == 'true'");
            const wait = steps.indexOf(step) - 1;
            expect(upload).toBeLessThan(wait);
            expect(steps[wait]).toMatchObject({
                if: step.if,
                env: {GH_TOKEN: '${{ github.token }}', ARTIFACT_ID: step.with?.['github-artifact-id']},
                run: expect.stringContaining('actions/runs/$GITHUB_RUN_ID/artifacts'),
            });
            expect(steps[wait].run).toContain('grep -Fx -- "$ARTIFACT_ID"');
        }
        expect(signPath[0].with?.parameters.trim()).toBe('version: "${{ needs.version.outputs.version }}"');
        expect(signPath[1].with?.parameters).toBeUndefined();
        const command = (text:string) => steps.findIndex(step => step.run?.includes(text));
        const order = [
            command('--prepare-signpath'), steps.findIndex(step => step.id === 'windows-components'),
            steps.indexOf(signPath[0]), command('--bundle-signpath'), command('collect-native-assets.mjs'),
            command("'preflight'"), steps.findIndex(step => step.id === 'windows-installer'), steps.indexOf(signPath[1]),
            command('windows-signing.mjs verify'), command('sign-native-assets.mjs'),
            command('windows-handoff-test/exercise.mjs'), command('windows-signing.mjs installed'),
        ];
        expect(order[0]).toBeGreaterThan(-1);
        for (let i = 1; i < order.length; i++) expect(order[i]).toBeGreaterThan(order[i-1]);
        expect(steps[command('--bundle-signpath')].run).toContain("env.SIGN_WINDOWS != 'true' && '--unsigned-sample'");
        expect(steps[command('collect-native-assets.mjs')].run).toContain("env.STAGE_SIGNPATH == 'true' && '--signpath'");
        expect(steps[command("'preflight'")].if).toBe("env.STAGE_SIGNPATH == 'true'");
        expect(steps[command("'preflight'")].run).toContain("env.SIGN_WINDOWS == 'true' && 'preflight' || 'sample'");
        for (const script of ['windows-signing.mjs verify','sign-native-assets.mjs','windows-signing.mjs installed']) {
            expect(steps[command(script)].if).toBe(signPath[0].if);
        }
    });
});
