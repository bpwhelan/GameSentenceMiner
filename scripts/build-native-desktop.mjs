import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {signingEnvironment} from './native-signing.mjs';
import {auditNativePackage, packageLimitsMiB} from './native-package-policy.mjs';
import {macSidecarDir, macSidecars, nativeTargetDirectory, windowsInstallerFile} from './native-paths.mjs';
import {macScreenAILibrary} from './build-screenai.mjs';
import {macOnnxRuntimeLibrary} from './prepare-onnxruntime.mjs';
import {checkPreparedComponents, prepareComponents, restoreComponents, uninstallerHook} from './windows-signing.mjs';

const root=path.resolve(import.meta.dirname,'..');
const args=process.argv.slice(2),signed=args.includes('--signed');
const portablePreview=args.includes('--portable-preview');
if (portablePreview && (signed || args.includes('--debug'))) {
  throw Error('Build the portable preview as an unsigned release-profile application.');
}
const environment=signed?await signingEnvironment():{...process.env};
const windowsInstaller = process.platform === 'win32' && !portablePreview && !args.includes('--no-bundle');
const prepareSignPath = args.includes('--prepare-signpath');
const bundleSignPath = args.includes('--bundle-signpath');
const sample = args.includes('--unsigned-sample');
if ((prepareSignPath || bundleSignPath || sample) && (
  !windowsInstaller || process.arch !== 'x64' || signed || args.includes('--debug') ||
  prepareSignPath === bundleSignPath || (sample && (!bundleSignPath || environment.SIGN_WINDOWS === 'true'))
)) throw Error('SignPath requires a Windows x64 release and separate preparation and bundling steps.');
const desktopConfig = JSON.parse(await fs.readFile(path.join(root, 'src-tauri/tauri.conf.json')));
if (bundleSignPath) {
  Object.assign(environment, await restoreComponents(desktopConfig.version, sample));
} else if (windowsInstaller) {
  execFileSync('cargo', ['build', '--locked', '--release', '-p', 'gsm-db', '--bin', 'gsm-handoff'], {
    cwd: root, env: environment, stdio: 'inherit', windowsHide: true,
  });
  environment.GSM_HANDOFF_HELPER = path.join(await nativeTargetDirectory({env: environment}), 'release/gsm-handoff.exe');
}
const stagedApp = path.join(root, 'build/native-desktop/app');
const audit = await auditNativePackage(stagedApp, {portablePreview});
for (const name of ['APPLE_SIGNING_IDENTITY','APPLE_CERTIFICATE','APPLE_CERTIFICATE_PASSWORD','APPLE_ID','APPLE_PASSWORD','APPLE_TEAM_ID']) {
  if (!environment[name]) delete environment[name];
}
const bundles=process.platform==='win32'?'nsis':process.platform==='darwin'?'app,dmg':'appimage,deb';
const config={bundle:{createUpdaterArtifacts:signed}};
if (portablePreview) {
  config.productName = 'GSM Preview';
  config.mainBinaryName = 'gsm-desktop';
  config.identifier = 'com.beangate.gamesentenceminer.preview';
}
if (process.platform === 'darwin') {
  // History search must also work on Macs without Homebrew's PCRE2 dylib.
  environment.PCRE2_SYS_STATIC = '1';
  // Tauri signs external binaries inside Contents/MacOS before sealing the app.
  config.bundle.externalBin = macSidecars.map(name => path.join(macSidecarDir, name));
  if (portablePreview || (!environment.APPLE_SIGNING_IDENTITY && !environment.APPLE_CERTIFICATE)) {
    config.bundle.macOS = {signingIdentity: '-'};
  }
  config.bundle.macOS ??= {};
  config.bundle.macOS.frameworks = [macScreenAILibrary, macOnnxRuntimeLibrary];
}
const cli=['node_modules/@tauri-apps/cli/tauri.js','build','--ci','--config','src-tauri/tauri.bundle.conf.json','--config',JSON.stringify(config)];
if (portablePreview) {
  cli.push('--features', 'portable-preview');
  if (process.platform === 'win32') cli.push('--no-bundle');
  else cli.push('--bundles', process.platform === 'darwin' ? 'app' : 'appimage');
} else {
  cli.push('--bundles', bundles);
}
if(args.includes('--debug'))cli.push('--debug');
if(args.includes('--no-bundle'))cli.push('--no-bundle');
function runTauri(command, env) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,command,{cwd:root,env,stdio:'inherit',windowsHide:true});
    child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(Error(`Native application ${command[1]} failed (${code})`)));
  });
}
if (windowsInstaller) {
  if (!bundleSignPath) await runTauri([...cli, '--no-bundle'], environment);
  if (prepareSignPath) {
    const release = path.join(await nativeTargetDirectory({env: environment}), 'release');
    environment.GSM_UNINSTALLER = await prepareComponents(release, desktopConfig.version);
  }
  // Tauri sets NSISCONFDIR itself. Scope the additional nsisconf.nsh to the
  // bundler process so neither Cargo nor the user's NSIS settings are changed.
  const appData = await fs.mkdtemp(path.join(os.tmpdir(), 'gsm-nsis-'));
  try {
    const nsisConfig = path.join(appData, 'nsisconf.nsh');
    await fs.copyFile(path.join(root, 'src-tauri/nsis/nsisconf.nsh'), nsisConfig);
    if (prepareSignPath || bundleSignPath) {
      // Tauri's normal bundle-type patch invalidates an existing Authenticode signature.
      cli.push('--no-binary-patching', '--no-sign');
      await fs.appendFile(nsisConfig, `\n${uninstallerHook(prepareSignPath)}\n`);
    }
    await runTauri([cli[0], 'bundle', ...cli.slice(2)], {...environment, APPDATA: appData});
    if (prepareSignPath) await checkPreparedComponents(desktopConfig.version);
  } finally {
    await fs.rm(appData, {recursive: true, force: true});
  }
} else {
  await runTauri(cli, environment);
}
if(process.platform==='win32'&&!args.includes('--debug')&&!portablePreview) {
  const target=await nativeTargetDirectory({env:environment});
  const executable=path.join(target,'release/gsm-desktop.exe');
  const executableLimitMiB = packageLimitsMiB.windowsExecutable;
  const executableBytes = (await fs.stat(executable)).size;
  if (executableBytes > executableLimitMiB * 1024 ** 2) {
    throw Error(`Desktop executable exceeds the ${executableLimitMiB} MiB budget. Check for duplicated embedded resources or statically linked runtimes.`);
  }
  if(!args.includes('--no-bundle')) {
    const bundleDir = path.join(target, 'release/bundle');
    const installer = path.join(bundleDir, await windowsInstallerFile(bundleDir, desktopConfig));
    if(!signed)await fs.rm(installer+'.sig',{force:true}); // Never reuse a signature from an earlier build.
    const bytes=(await fs.stat(installer)).size;
    const installerLimitMiB = packageLimitsMiB.windowsInstaller;
    if (process.env.GITHUB_STEP_SUMMARY && !prepareSignPath) {
      const mib = value => (value / 1024 ** 2).toFixed(2);
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, [
        '### Windows package size',
        '| File set | MiB | Budget (MiB) |',
        '| --- | ---: | ---: |',
        `| NSIS installer before signing | ${mib(bytes)} | ${installerLimitMiB} |`,
        `| Desktop executable | ${mib(executableBytes)} | ${executableLimitMiB} |`,
        `| Staged resources | ${mib(audit.total)} | ${packageLimitsMiB.windowsResources} |`,
        `| Renderer within resources | ${mib(audit.renderer)} | ${packageLimitsMiB.renderer} |`,
        '',
      ].join('\n'));
    }
    if (bytes > installerLimitMiB * 1024 ** 2) throw Error(`Windows installer exceeds the ${installerLimitMiB} MiB budget. Inspect the package size report.`);
    console.log(`Windows installer: ${(bytes/1024**2).toFixed(1)} MiB`);
    console.log('Installer file:',installer);
  }
}
