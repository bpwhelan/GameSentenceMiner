import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertInteractiveSmokeAllowed,
  filterHeadlessScenarios,
  isInteractiveScenario,
  isInteractiveSmokeAllowed,
  parseNativeSmokeArgs,
} from './native-smoke-guard.mjs';

test('parseNativeSmokeArgs separates guard flags from scenarios', () => {
  assert.deepEqual(
    parseNativeSmokeArgs(['--headless-only', 'database', '--allow-interactive', 'overlay']),
    {allowInteractive: true, headlessOnly: true, rest: ['database', 'overlay']},
  );
});

test('classifies interactive vs headless native scenarios across platforms', () => {
  for (const scenario of ['overlay', 'home', 'windows', 'yomitan', 'owotan', 'hachidori', 'mining-settings', 'ocr-hotkeys', 'native-replay']) {
    assert.equal(isInteractiveScenario(scenario, {platform: 'win32'}), true, scenario);
  }
  for (const scenario of ['services', 'runtime', 'foundation', 'settings', 'database', 'vocabulary', 'workspace', 'pythonless']) {
    assert.equal(isInteractiveScenario(scenario, {platform: 'win32'}), false, scenario);
  }
  assert.equal(isInteractiveScenario('transfer', {platform: 'win32'}), false);
  assert.equal(isInteractiveScenario('transfer', {platform: 'darwin'}), true);
});

test('blocks interactive scenarios locally unless opted in or running in CI/Xvfb', () => {
  assert.throws(
    () => assertInteractiveSmokeAllowed(['database', 'overlay', 'home'], {env: {}, platform: 'win32'}),
    /Blocked interactive desktop UI test\(s\).*overlay, home/,
  );
  assert.doesNotThrow(() => assertInteractiveSmokeAllowed(['database', 'settings'], {env: {}, platform: 'win32'}));
  assert.doesNotThrow(() => assertInteractiveSmokeAllowed(['overlay'], {allowInteractive: true, env: {}, platform: 'win32'}));
  assert.doesNotThrow(() => assertInteractiveSmokeAllowed(['overlay'], {env: {GSM_ALLOW_INTERACTIVE_TESTS: '1'}, platform: 'win32'}));
  assert.doesNotThrow(() => assertInteractiveSmokeAllowed(['overlay'], {env: {CI: 'true'}, platform: 'win32'}));
  assert.doesNotThrow(() => assertInteractiveSmokeAllowed(['overlay'], {env: {GITHUB_ACTIONS: 'true'}, platform: 'win32'}));
  assert.doesNotThrow(() => assertInteractiveSmokeAllowed(['overlay'], {env: {GSM_TEST_XVFB: '1'}, platform: 'linux'}));
  assert.equal(isInteractiveSmokeAllowed({env: {GSM_ALLOW_INTERACTIVE_TESTS: '0', CI: 'false'}}), false);
});

test('filterHeadlessScenarios drops interactive scenarios while keeping headless ones', () => {
  assert.deepEqual(
    filterHeadlessScenarios(['services', 'windows', 'settings', 'overlay', 'transfer', 'yomitan'], {platform: 'win32'}),
    ['services', 'settings', 'transfer'],
  );
  assert.deepEqual(
    filterHeadlessScenarios(['services', 'windows', 'transfer'], {platform: 'darwin'}),
    ['services'],
  );
});
