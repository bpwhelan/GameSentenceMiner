import assert from 'node:assert/strict';
import test from 'node:test';
import {checkBuildSpace} from './check-build-space.mjs';
import {root} from './native-paths.mjs';

const GiB = 1024 ** 3;
const unexpected = () => assert.fail('unexpected cleanup or warning');

test('adequate space leaves launch copies alone', async () => {
  await checkBuildSpace('target', {available: () => 8 * GiB, prune: unexpected, warn: unexpected});
});

test('large Git leftovers warn even with plenty of free space and never trigger deletion', async () => {
  const warnings = [];
  await checkBuildSpace('target', {
    available: () => 30 * GiB, gitGarbage: 2 * GiB, prune: unexpected, warn: message => warnings.push(message),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Git reports 2\.0 GiB.*count-objects/);
});

test('a low checkout gets a fresh space check after redundant snapshots are removed', async () => {
  let free = GiB;
  await checkBuildSpace('target', {
    available: () => free,
    prune: () => {
      free = 10 * GiB;
      return {removed: ['old']};
    },
    warn: unexpected,
  });
  assert.equal(free, 10 * GiB);
});

test('a low shared Cargo volume warns independently of the checkout', async () => {
  const warnings = [];
  await checkBuildSpace('other-volume', {
    available: dir => (dir === root ? 30 : 3) * GiB,
    prune: unexpected, warn: message => warnings.push(message),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /3\.0 GiB free at other-volume/);
});

test('critically low space on either volume stops a build with cleanup guidance', async () => {
  for (const low of [root, 'target']) {
    await assert.rejects(checkBuildSpace('target', {
      available: dir => (dir === low ? 1 : 10) * GiB,
      prune: () => ({removed: []}), warn: unexpected,
    }), /git count-objects.*clean:rust.*2 GiB/);
  }
});
