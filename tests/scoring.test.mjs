import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRound, scoreboard, leastShown } from '../public/scoring.js';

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

test('double down: +2 when the crowd agrees, nothing lost otherwise', async () => {
  const P = (a, b, c, d) => ({ u1: a, u2: b, u3: c, u4: d });
  const U = ['u1', 'u2', 'u3', 'u4'];
  assert.deepEqual(scoreboard([{ picks: P(0, 0, 0, 1), double: 'u2' }], U), { u1: 1, u2: 2, u3: 1, u4: 0 });
  assert.deepEqual(scoreboard([{ picks: P(0, 0, 0, 1), double: 'u4' }], U), { u1: 1, u2: 1, u3: 1, u4: 0 });
  assert.deepEqual(scoreboard([{ picks: P(1, 1, 1, 1), double: 'u1' }], U), { u1: 0, u2: 0, u3: 0, u4: 0 });
});

test('streaks: count consecutive scoring rounds and report the ones the last round ended', async () => {
  const { streaks } = await import('../public/scoring.js');
  const P = (a, b, c) => ({ u1: a, u2: b, u3: c });
  const U = ['u1', 'u2', 'u3'];
  const won1and2 = { picks: P(0, 0, 1) };          // u1, u2 score
  const won1and3 = { picks: P(0, 1, 0) };          // u1, u3 score
  const nobody = { picks: P(2, 2, 2) };            // unanimous
  let s = streaks([won1and2, won1and2], U);
  assert.deepEqual(s.current, { u1: 2, u2: 2, u3: 0 });
  assert.deepEqual(s.ended, []);
  s = streaks([won1and2, won1and2, won1and3], U);
  assert.deepEqual(s.current, { u1: 3, u2: 0, u3: 1 });
  assert.deepEqual(s.ended, [{ uid: 'u2', n: 2 }]);
  s = streaks([won1and2, won1and2, won1and3, nobody], U);
  assert.deepEqual(s.ended, [{ uid: 'u1', n: 3 }]);  // u3 had only 1: not announced
});

test('awards: crowd whisperer, rebel, quick draw, ghost, soulmates; ties shared, all-tie skipped', async () => {
  const { awards } = await import('../public/scoring.js');
  const U = ['H', 'A', 'B', 'C'];
  const R = (h, a, b, c) => {
    const picks = {}; const at = {};
    [['H', h], ['A', a], ['B', b], ['C', c]].forEach(([u, o], i) => { if (o !== null) { picks[u] = o; at[u] = 100 + i; } });
    return { picks, at };
  };
  const rounds = [R(0, 0, 0, 1), R(2, 2, 2, 2), R(0, 0, 1, 1), R(3, 0, 1, 3), R(0, 0, 0, null)];
  const byId = Object.fromEntries(awards(rounds, U).map((a) => [a.id, a]));
  assert.deepEqual(byId.crowd.who, ['H']);                  // H matched the crowd in all 5
  assert.deepEqual(byId.rebel.who, ['A', 'B', 'C']);        // one lone pick each
  assert.deepEqual(byId.quick.who, ['H']);                  // always first to lock
  assert.deepEqual(byId.ghost.who, ['C']);                  // missed round 5
  assert.deepEqual(byId.soulmates.who, ['H', 'A']);         // same pick 4 times
  // everyone equal -> award skipped
  const flat = awards([R(1, 1, 1, 1)], U).map((a) => a.id);
  assert.ok(!flat.includes('crowd'));
});

test('round sounds: trombone for hive mind, split, or a missed timer; silence otherwise', async () => {
  const { roundSound } = await import('../public/scoring.js');
  assert.equal(roundSound({ reason: 'unanimous', missed: 0, timer: 0 }), 'trombone');
  assert.equal(roundSound({ reason: 'split', missed: 0, timer: 30 }), 'trombone');
  assert.equal(roundSound({ reason: 'crowd', missed: 1, timer: 30 }), 'trombone');
  assert.equal(roundSound({ reason: 'crowd', missed: 1, timer: 0 }), null);   // no timer: nobody "ran out"
  assert.equal(roundSound({ reason: 'crowd', missed: 0, timer: 30 }), null);
  assert.equal(roundSound({ reason: 'too_few', missed: 0, timer: 30 }), null);
});

test('About Us options: least-shown players first, ties keep the shuffled order', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  assert.deepEqual(leastShown(ids, []), ['a', 'b', 'c', 'd']);
  assert.deepEqual(leastShown(ids, [{ about: ['a', 'b', 'c', 'd'] }, { about: [] }, {}]), ['e', 'f', 'a', 'b']);
  assert.deepEqual(leastShown(['a', 'b', 'c'], [{ about: ['a', 'b', 'c', 'NOBODY', 'gone'] }]), ['a', 'b', 'c']);
  // 12 players, 20 rounds: nobody is ever more than one appearance ahead
  const twelve = Array.from({ length: 12 }, (_, i) => `p${i}`), rounds = [], n = Object.fromEntries(twelve.map((u) => [u, 0]));
  for (let r = 0; r < 20; r++) {
    const about = leastShown([...twelve].sort(() => Math.random() - 0.5), rounds);
    rounds.push({ about });
    for (const u of about) n[u]++;
    assert.ok(Math.max(...Object.values(n)) - Math.min(...Object.values(n)) <= 1);
  }
});
