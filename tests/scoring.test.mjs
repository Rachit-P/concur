import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRound, scoreboard } from '../public/scoring.js';

const p = (...opts) => Object.fromEntries(opts.map((o, i) => [`u${i + 1}`, o]));

test('3-1: the 3 score', () => {
  const r = scoreRound(p(0, 0, 0, 1));
  assert.equal(r.reason, 'crowd');
  assert.equal(r.winningOption, 0);
  assert.deepEqual(r.winners, ['u1', 'u2', 'u3']);
  assert.deepEqual(r.counts, [3, 1, 0, 0]);
});
test('4-0: nobody (unanimous)', () => {
  const r = scoreRound(p(2, 2, 2, 2));
  assert.equal(r.reason, 'unanimous');
  assert.deepEqual(r.winners, []);
  assert.equal(r.winningOption, null);
});
test('2-2: nobody (split)', () => {
  const r = scoreRound(p(0, 0, 3, 3));
  assert.equal(r.reason, 'split');
  assert.deepEqual(r.winners, []);
});
test('2-1-1: the 2 score', () => {
  const r = scoreRound(p(1, 1, 0, 2));
  assert.equal(r.reason, 'crowd');
  assert.equal(r.winningOption, 1);
  assert.deepEqual(r.winners, ['u1', 'u2']);
});
test('1-1-1-1: nobody (split)', () => {
  assert.equal(scoreRound(p(0, 1, 2, 3)).reason, 'split');
  assert.deepEqual(scoreRound(p(0, 1, 2, 3)).winners, []);
});
test('2-1 with 3 players: the 2 score', () => {
  const r = scoreRound(p(3, 3, 1));
  assert.equal(r.reason, 'crowd');
  assert.deepEqual(r.winners, ['u1', 'u2']);
});
test('1-1-1: nobody (split)', () => {
  assert.equal(scoreRound(p(0, 1, 2)).reason, 'split');
});
test('3 players all same: nobody (unanimous)', () => {
  assert.equal(scoreRound(p(1, 1, 1)).reason, 'unanimous');
});
test('single pick: nobody (too_few)', () => {
  const r = scoreRound(p(2));
  assert.equal(r.reason, 'too_few');
  assert.deepEqual(r.winners, []);
});
test('no picks: nobody (too_few)', () => {
  assert.equal(scoreRound({}).reason, 'too_few');
  assert.equal(scoreRound(undefined).reason, 'too_few');
});
test('invalid options are ignored', () => {
  const r = scoreRound({ a: 0, b: 0, c: 7, d: 'x' });
  assert.equal(r.reason, 'unanimous');
});
test('scoreboard sums across rounds', () => {
  const t = scoreboard([{ picks: p(0, 0, 0, 1) }, { picks: p(1, 1, 0, 2) }, { picks: p(0, 0, 1, 1) }], ['u1', 'u2', 'u3', 'u4']);
  assert.deepEqual(t, { u1: 2, u2: 2, u3: 1, u4: 0 });
});

test('places: ties share a place, names never break a tie', async () => {
  const { withPlaces } = await import('../public/scoring.js');
  const placeOf = (rows) => Object.fromEntries(withPlaces(rows).map(([u, , p]) => [u, p]));
  assert.deepEqual(placeOf([['Zara', 3], ['Aman', 3], ['Bina', 2], ['Chetan', 0]]), { Zara: 1, Aman: 1, Bina: 2, Chetan: 3 });
  assert.deepEqual(placeOf([['A', 2], ['B', 2], ['C', 2], ['D', 2]]), { A: 1, B: 1, C: 1, D: 1 });
  assert.deepEqual(placeOf([['A', 5], ['B', 1], ['C', 1], ['D', 0]]), { A: 1, B: 2, C: 2, D: 3 });
  assert.deepEqual(placeOf([['A', 4], ['B', 3], ['C', 2], ['D', 1]]), { A: 1, B: 2, C: 3, D: 4 });
  assert.deepEqual(placeOf([['A', 0], ['B', 0], ['C', 0]]), { A: 1, B: 1, C: 1 });
});
