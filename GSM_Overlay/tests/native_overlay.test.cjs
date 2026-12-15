const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nativeLayout } = require('../native_layout.js');

test('renderer uses native boundaries without regrouping or dropping lines', () => {
  const layout = nativeLayout({ native_layout: true, data: [{}, {}, {}], blocks: [{ id: 0, start: 0, end: 1, role: 'text' }, { id: 1, start: 2, end: 2 }] });
  assert.deepEqual([...layout.lineBlocks], [[0, 0], [1, 0], [2, 1]]);
  assert.deepEqual(layout.blockBoundaries.get(0), { start: 0, end: 1 });
  assert.equal(layout.blockCount, 2);
  assert.equal(nativeLayout({ native_layout: true, data: [{}], blocks: [] }), null);
  assert.equal(nativeLayout({ native_layout: true, data: [{}], blocks: [{ id: 0, start: 0, end: 1 }] }), null);
});
