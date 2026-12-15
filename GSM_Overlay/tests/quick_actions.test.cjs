const { test } = require('node:test');
const assert = require('node:assert/strict');
const { QuickActions, normalizeActions, DEFAULT_ACTIONS, computeQuickActionsScale } = require('../quick_actions');

function setup(options = {}) {
  const calls = [];
  const panel = new QuickActions({
    runAction: async action => { calls.push(action); return { paused: action === 'toggle-intake', canReplay: true }; },
    explain: options => calls.push(options), translate: () => calls.push('translation'),
    toggleFurigana: () => calls.push('furigana'), ...options,
  });
  return { panel, calls };
}

test('saved shortcuts preserve order, remove invalid/duplicate entries, and allow an empty panel', () => {
  assert.deepEqual(normalizeActions(['grammar', 'pause-input', 'grammar', 'mute', null]), ['grammar', 'pause-input']);
  assert.deepEqual(normalizeActions([]), []);
  assert.deepEqual(normalizeActions(null), DEFAULT_ACTIONS);
});

test('grid navigation wraps predictably, including an incomplete final row', async () => {
  const { panel } = setup();
  await panel.open();
  assert.equal(panel.selected, 0);
  panel.navigate('Right'); assert.equal(panel.selected, 1);
  panel.navigate('Down'); assert.equal(panel.selected, 3);
  panel.navigate('Right'); assert.equal(panel.selected, 2);
  panel.navigate('Down'); assert.equal(panel.selected, 0);
  panel.view = 'translate'; panel.selected = 6;
  panel.navigate('Right'); assert.equal(panel.selected, 6);
  panel.navigate('Up'); assert.equal(panel.selected, 4);
  panel.navigate('Down'); assert.equal(panel.selected, 6);
});

test('intake state comes from the backend and duplicate confirms cannot toggle twice', async () => {
  let finish;
  const { panel, calls } = setup();
  await panel.open();
  panel.runAction = action => { calls.push(action); return new Promise(resolve => { finish = resolve; }); };
  const first = panel.confirm();
  await panel.confirm();
  assert.deepEqual(calls, ['state', 'toggle-intake']);
  assert.equal(panel.paused, false);
  finish({ paused: true, canReplay: true }); await first;
  assert.equal(panel.items()[0].label, 'Resume text input');
  panel.close();
  assert.equal(panel.paused, true);
});

test('translation menu exposes all Text Feed modes and a saved controller-friendly custom question', async () => {
  const { panel, calls } = setup();
  await panel.open(); panel.selected = 3; await panel.confirm();
  assert.equal(panel.view, 'translate');
  assert.deepEqual(panel.items().map(item => item.id), ['translation', 'sentence', 'grammar', 'vocabulary', 'nuance', 'context', 'custom']);
  panel.configure({ question: 'Why is this particle used?' });
  panel.selected = 6; await panel.confirm();
  assert.deepEqual(calls.at(-1), { mode: 'custom', question: 'Why is this particle used?' });
  panel.showResult('An explanation'); panel.back();
  assert.equal(panel.view, 'translate'); panel.back();
  assert.equal(panel.view, 'actions'); panel.back(); assert.equal(panel.isOpen, false);
});

test('failure stays visible and closing cancels a pending analysis display', async () => {
  const { panel } = setup({ runAction: async () => { throw new Error('Backend disconnected'); } });
  await panel.open(); assert.match(panel.status, /Backend disconnected/);
  panel.view = 'translate'; panel.selected = 1; await panel.confirm();
  panel.close(); panel.showResult('Late response'); assert.equal(panel.isOpen, false);
});

test('quick actions scales proportionally from 2560x1440 max down to 0.60 floor', () => {
  assert.equal(computeQuickActionsScale(2560, 1440), 1);
  assert.equal(computeQuickActionsScale(3840, 2160), 1);
  assert.equal(computeQuickActionsScale(1920, 1080), 0.75);
  assert.equal(computeQuickActionsScale(1280, 720), 0.6);
  assert.equal(computeQuickActionsScale(800, 600), 0.6);

  const props = {};
  const { panel } = setup();
  panel.root = { style: { setProperty: (k, v) => { props[k] = v; } } };
  panel.setViewportBounds({ width: 1920, height: 1080 });
  assert.equal(panel.scale, 0.75);
  assert.equal(props['--gsm-quick-actions-scale'], '0.75');
  panel.setViewportBounds({ width: 2560, height: 1440 });
  assert.equal(panel.scale, 1);
  assert.equal(props['--gsm-quick-actions-scale'], '1');
});
