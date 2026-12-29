import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {
  assertInteractiveSmokeAllowed,
  filterHeadlessScenarios,
  parseNativeSmokeArgs,
} from './native-smoke-guard.mjs';

const windows = process.platform === 'win32';
const transfers = {
  transfer: [],
  'transfer-resume': ['--resume'],
  'transfer-hachidori': [],
  ...(windows && {
    'transfer-browser-yomitan': ['--browser'],
    'transfer-browser-hachidori': ['--browser'],
    'transfer-overlay-move': ['--overlay-move'],
    'transfer-long-path': ['--long-path'],
    'transfer-long-path-move': ['--long-path', '--overlay-move'],
    'transfer-long-path-browser-hachidori': ['--long-path', '--browser'],
  }),
};
const scenarios = [
  'services', ...(process.platform === 'linux' ? [] : ['runtime', 'foundation']),
  'windows', 'settings', 'database', 'database-recovery', 'vocabulary', 'longplay',
  ...(process.platform === 'linux' ? ['card-review'] : []),
  ...(windows ? ['input', 'notifications', 'pythonless'] : []),
  'yomitan', 'owotan', 'hachidori', 'workspace', 'overlay', ...Object.keys(transfers),
];
const {allowInteractive, headlessOnly, rest: requested} = parseNativeSmokeArgs(process.argv.slice(2));
const rawSelected = requested.length ? requested : scenarios;
const selected = headlessOnly ? filterHeadlessScenarios(rawSelected) : rawSelected;
if (selected.length === 0) {
  throw new Error('No headless native desktop scenarios matched the requested arguments.');
}
assertInteractiveSmokeAllowed(selected, {allowInteractive, source: 'check-native-desktop.mjs'});
for (const scenario of selected) {
  let script = 'test-native-desktop.mjs';
  let args = [scenario];
  const env = {...process.env, ...(allowInteractive ? {GSM_ALLOW_INTERACTIVE_TESTS: '1'} : {})};
  if (scenario === 'services') {
    script = 'test-native-services.mjs';
    args = [];
  } else if (Object.hasOwn(transfers, scenario)) {
    script = 'test-native-transfer.mjs';
    env.GSM_LEGACY_KIND = scenario.endsWith('hachidori') ? 'hachidori' : 'yomitan';
    args = transfers[scenario];
  }
  console.log(`Checking native desktop scenario ${scenario}`);
  execFileSync(process.execPath, [path.join(import.meta.dirname, script), ...args], {
    env, stdio: 'inherit', windowsHide: true,
  });
}
