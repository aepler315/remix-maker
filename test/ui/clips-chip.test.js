// The slice editor's count chip (src/ui/screens/clips.js countChipState):
// equal counts are not "slicing done" (accept M2 / journey), and it plurals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countChipState, sliceKey } from '../../src/ui/screens/clips.js';

test('matching counts on an unreviewed proposal read neutral, no check mark', () => {
  const k = countChipState(8, 8, 0);
  assert.equal(k.text, '8 labels · 8 slices');
  assert.equal(k.cls, '');
  assert.ok(!k.text.includes('✓'));
  assert.match(k.title, /0 of 8/);
});

test('the check mark needs every slice heard or edited', () => {
  assert.equal(countChipState(8, 8, 7).cls, '');
  const k = countChipState(8, 8, 8);
  assert.equal(k.text, '8 labels · 8 slices ✓');
  assert.equal(k.cls, 'good');
});

test('mismatches warn, with singular and plural nouns', () => {
  assert.deepEqual(
    [countChipState(8, 1).text, countChipState(1, 1).text, countChipState(1, 2).text, countChipState(2, 1).text, countChipState(0, 1).text],
    ['8 labels · 1 slice: 7 labels left over', '1 label · 1 slice', '1 label · 2 slices: 1 unlabeled', '2 labels · 1 slice: 1 label left over', '1 slice · no words'],
  );
  assert.equal(countChipState(8, 6, 6).cls, 'warn');
  // The words flow has no transcript box: the hints point at the labeler (L).
  for (const [l, n] of [[0, 1], [1, 2], [2, 1]]) assert.match(countChipState(l, n).title, /press L/, `${l}/${n}`);
  assert.equal(countChipState(8, 9, 9).cls, 'warn');
});

test('sliceKey: a moved edge is a different slice', () => {
  assert.equal(sliceKey({ start: 0.45628, end: 0.79102 }), '0.4563|0.7910');
  assert.notEqual(sliceKey({ start: 0.4563, end: 0.7910 }), sliceKey({ start: 0.4563, end: 0.7920 }));
});
