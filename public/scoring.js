// Pure scoring for one round. Shared by the app and the tests.
// picks: { uid: optionIndex } containing only players who locked in.
export function scoreRound(picks) {
  const counts = [0, 0, 0, 0];
  const entries = Object.entries(picks || {}).filter(
    ([, o]) => Number.isInteger(o) && o >= 0 && o <= 3
  );
  for (const [, o] of entries) counts[o]++;
  const total = entries.length;
  if (total < 2) return { counts, winningOption: null, reason: 'too_few', winners: [] };
  const max = Math.max(...counts);
  if (max === total) return { counts, winningOption: null, reason: 'unanimous', winners: [] };
  const top = counts.reduce((acc, c, i) => (c === max ? [...acc, i] : acc), []);
  if (top.length > 1) return { counts, winningOption: null, reason: 'split', winners: [] };
  const winningOption = top[0];
  const winners = entries.filter(([, o]) => o === winningOption).map(([u]) => u).sort();
  return { counts, winningOption, reason: 'crowd', winners };
}

// Totals across finished rounds: rounds = [{ picks: {uid: option}, double?: uid }, ...]
// A player who doubled down on a round scores 2 instead of 1 if the crowd agrees (nothing lost otherwise).
export function scoreboard(rounds, uids) {
  const totals = Object.fromEntries(uids.map((u) => [u, 0]));
  for (const r of rounds) {
    for (const w of scoreRound(r.picks).winners) if (w in totals) totals[w] += r.double === w ? 2 : 1;
  }
  return totals;
}

// Streaks of consecutive scoring rounds (rounds in order). `ended` lists streaks of 2+ that the
// LAST round broke, so the app can announce them once.
export function streaks(rounds, uids) {
  const current = Object.fromEntries(uids.map((u) => [u, 0]));
  let ended = [];
  for (const r of rounds) {
    const won = new Set(scoreRound(r.picks).winners);
    ended = [];
    for (const u of uids) {
      if (won.has(u)) current[u]++;
      else { if (current[u] >= 2) ended.push({ uid: u, n: current[u] }); current[u] = 0; }
    }
  }
  return { current, ended };
}

// End-of-game awards from the revealed rounds: [{ picks: {uid: option}, at?: {uid: ms} }, ...].
// Returns [{ id, emoji, title, who: [uids], detail }]; an award everyone ties for is skipped.
export function awards(rounds, uids) {
  const out = [];
  const add = (id, emoji, title, counts, min, unit) => {
    const best = Math.max(0, ...uids.map((u) => counts[u] || 0));
    if (best < min) return;
    const who = uids.filter((u) => (counts[u] || 0) === best);
    if (who.length === uids.length && uids.length > 1) return;
    out.push({ id, emoji, title, who, detail: `${best} ${unit}${best === 1 ? '' : 's'}` });
  };
  const crowd = {}, rebel = {}, quick = {}, ghost = {};
  for (const r of rounds) {
    const picks = r.picks || {};
    const entries = Object.entries(picks).filter(([, o]) => Number.isInteger(o));
    const counts = [0, 0, 0, 0];
    for (const [, o] of entries) counts[o]++;
    const max = Math.max(...counts);
    if (entries.length >= 2) for (const [u, o] of entries) if (counts[o] === max) crowd[u] = (crowd[u] || 0) + 1;
    if (entries.length >= 3) for (const [u, o] of entries) if (counts[o] === 1) rebel[u] = (rebel[u] || 0) + 1;
    const at = r.at || {};
    const timed = entries.filter(([u]) => typeof at[u] === 'number');
    if (timed.length >= 2) {
      const first = Math.min(...timed.map(([u]) => at[u]));
      for (const [u] of timed) if (at[u] === first) quick[u] = (quick[u] || 0) + 1;
    }
    for (const u of uids) if (!(u in picks)) ghost[u] = (ghost[u] || 0) + 1;
  }
  add('crowd', '🧠', 'Crowd Whisperer', crowd, 1, 'round');
  add('rebel', '🦄', 'The Rebel', rebel, 1, 'lone pick');
  add('quick', '⚡', 'Quick Draw', quick, 1, 'first lock-in');
  add('ghost', '👻', 'The Ghost', ghost, 1, 'missed round');
  // Soulmates: the pair that picked the same option most often (at least twice)
  let bestPair = null, bestN = 1;
  for (let i = 0; i < uids.length; i++) for (let j = i + 1; j < uids.length; j++) {
    const [a, b] = [uids[i], uids[j]];
    const n = rounds.filter((r) => r.picks && Number.isInteger(r.picks[a]) && r.picks[a] === r.picks[b]).length;
    if (n > bestN) { bestN = n; bestPair = [a, b]; }
  }
  if (bestPair) out.push({ id: 'soulmates', emoji: '🤝', title: 'Soulmates', who: bestPair, detail: `same pick ${bestN} times` });
  return out;
}

// "About Us" options: the n players who have been options least often so far this game.
// uids must already be shuffled: that order breaks ties, so equal players are drawn at random.
// rounds: [{ about?: [uids shown as options] }, ...]
export function leastShown(uids, rounds, n = 4) {
  const seen = Object.fromEntries(uids.map((u) => [u, 0]));
  for (const r of rounds) for (const u of r.about || []) if (u in seen) seen[u]++;
  return [...uids].sort((a, b) => seen[a] - seen[b]).slice(0, n);
}

// Audio cue for a just-revealed round: a sad trombone for a hive mind, a split crowd,
// or when a seated player missed the timer. Otherwise silence.
export function roundSound({ reason, missed, timer }) {
  if (reason === 'unanimous' || reason === 'split') return 'trombone';
  if (timer > 0 && missed > 0) return 'trombone';
  return null;
}

// Shared places: equal scores share a place and the next score takes the next place
// (scores 3, 3, 2, 0 -> places 1, 1, 2, 3). Names never decide a place.
// rows: [[uid, score], ...] in any order. Returns [[uid, score, place], ...] sorted by score (desc).
export function withPlaces(rows) {
  const sorted = [...rows].sort((a, b) => b[1] - a[1]);
  const distinct = [...new Set(sorted.map((r) => r[1]))];
  return sorted.map(([uid, score]) => [uid, score, distinct.indexOf(score) + 1]);
}
