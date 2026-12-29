// Guard interactive desktop GUI smoke tests against accidentally running on a live local desktop.
// These scenarios open visible windows, steal foreground focus, flash overlays across monitors,
// or inject real OS keyboard input (SendInput).

export const INTERACTIVE_NATIVE_SCENARIOS = new Set([
  'home',
  'windows',
  'mining-settings',
  'overlay',
  'yomitan',
  'owotan',
  'hachidori',
  'memory',
  'ocr-flow',
  'ocr-preview',
  'ocr-hotkeys',
  'native-replay',
  'remote-capture',
]);

const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);

function isTruthyEnv(value) {
  return typeof value === 'string' && TRUTHY_ENV_VALUES.has(value.trim().toLowerCase());
}

export function isInteractiveSmokeAllowed({allowInteractive = false, env = process.env} = {}) {
  return (
    allowInteractive ||
    isTruthyEnv(env.GSM_ALLOW_INTERACTIVE_TESTS) ||
    isTruthyEnv(env.CI) ||
    isTruthyEnv(env.GITHUB_ACTIONS) ||
    isTruthyEnv(env.GSM_TEST_XVFB)
  );
}

export function isInteractiveScenario(scenario, {platform = process.platform} = {}) {
  if (INTERACTIVE_NATIVE_SCENARIOS.has(scenario)) return true;
  // Portable legacy transfer opens a visible verifier window on macOS (WebKit drops hidden probes).
  if (platform === 'darwin' && scenario.startsWith('transfer')) return true;
  return false;
}

export function filterHeadlessScenarios(scenarios, options) {
  return scenarios.filter((scenario) => !isInteractiveScenario(scenario, options));
}

export function parseNativeSmokeArgs(argv) {
  let allowInteractive = false;
  let headlessOnly = false;
  const rest = [];
  for (const arg of argv) {
    if (arg === '--allow-interactive') {
      allowInteractive = true;
    } else if (arg === '--headless-only') {
      headlessOnly = true;
    } else {
      rest.push(arg);
    }
  }
  return {allowInteractive, headlessOnly, rest};
}

export function assertInteractiveSmokeAllowed(scenarios, options = {}) {
  const {
    allowInteractive = false,
    env = process.env,
    platform = process.platform,
    source = 'native desktop smoke',
  } = options;
  if (isInteractiveSmokeAllowed({allowInteractive, env})) {
    return [];
  }
  const blocked = [...new Set(scenarios.filter((scenario) => isInteractiveScenario(scenario, {platform})))];
  if (blocked.length === 0) {
    return [];
  }
  throw new Error(
    [
      `Blocked interactive desktop UI test(s) on a local desktop (${source}): ${blocked.join(', ')}.`,
      'These checks open visible windows, steal foreground focus, flash overlays across monitors, or inject OS keyboard input.',
      'Prefer headless validation (npm run test:ts, npm run test:desktop, npm run i18n:check) or CI (.github/workflows/desktop_smoke.yml).',
      'To run only non-interactive scenarios locally, pass --headless-only or select a headless scenario directly.',
      'To run interactive UI tests intentionally, pass --allow-interactive or set GSM_ALLOW_INTERACTIVE_TESTS=1.',
    ].join('\n'),
  );
}
