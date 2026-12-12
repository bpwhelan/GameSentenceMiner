const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');
const fs = require('fs');
const path = require('path');

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';

const ignoredPackagerEntries = new Set([
  '.github',
  '__pycache__',
  'bin',
  'hachidori',
  'input_server',
  'jiten.reader',
  'out',
  'scripts',
  'tests',
  'yomitan',
  'owotan',
]);

const ignoredPackagerFiles = new Set([
  '.gitignore',
  'Node.gitignore',
  'README.md',
  'overlay.xcf',
  'package-lock.json',
  'yomitan_update_instructions.md',
  'yomitan_update_prompt.md',
]);

function normalizePackagerPath(filePath) {
  if (!filePath) {
    return '';
  }

  const normalizedPath = filePath.replaceAll('\\', '/');
  const checkoutPath = __dirname.replaceAll('\\', '/');
  // Forge also passes absolute checkout paths. Resolve those before treating
  // a leading slash as an entry relative to the package root on POSIX.
  if (normalizedPath === checkoutPath || normalizedPath.startsWith(`${checkoutPath}/`)) {
    return path.relative(__dirname, filePath).replaceAll('\\', '/');
  }
  if (/^\/(?!\/)/.test(normalizedPath)) {
    return normalizedPath.replace(/^\/+/, '');
  }

  if (!path.isAbsolute(filePath)) {
    return normalizedPath.replace(/^\/+/, '');
  }

  return path.relative(__dirname, filePath).replaceAll('\\', '/');
}

function ignorePackagerFile(filePath) {
  const relativePath = normalizePackagerPath(filePath);
  if (!relativePath || relativePath.startsWith('..')) {
    return false;
  }

  // npm can link the parent project into this nested package. Packaging that
  // development link would copy the entire checkout and recurse into builds.
  if (relativePath === 'node_modules/gamesentenceminer'
      || relativePath.startsWith('node_modules/gamesentenceminer/')) {
    return true;
  }

  if (/^integrations\/(?:yomitan|owotan|jiten-reader)(?:\/|$)/.test(relativePath)) return true;

  const topLevelEntry = relativePath.split('/')[0];
  return ignoredPackagerEntries.has(topLevelEntry) || ignoredPackagerFiles.has(relativePath);
}

function resolveInputServerExtraResource() {
  const executableName = isWindows ? 'gsm_overlay_server.exe' : 'gsm_overlay_server';
  const candidates = [
    path.join('input_server', 'bin', process.platform, executableName),
    path.join('input_server', 'bin', executableName),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(__dirname, candidate))) {
      return candidate;
    }
  }

  return candidates[0];
}

module.exports = {
  packagerConfig: {
    asar: true,
    icon: isWindows ? './overlay.ico' : (isMac ? undefined : './overlay-256.png'),
    ignore: ignorePackagerFile,
    "extraResource": ["yomitan", "owotan", "hachidori", "jiten.reader", resolveInputServerExtraResource()],
  },
  rebuildConfig: {},
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: {
        setupIcon: './overlay.ico',
      },
    },
    {
      name: '@electron-forge/maker-zip',
      platforms: ['darwin'],
    },
    {
      name: '@electron-forge/maker-deb',
      config: {
        icon: './overlay-256.png',
      },
    },
    {
      name: '@electron-forge/maker-rpm',
      config: {
        icon: './overlay-256.png',
      },
    },
  ],
  plugins: [
    {
      name: '@electron-forge/plugin-auto-unpack-natives',
      config: {},
    },
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
