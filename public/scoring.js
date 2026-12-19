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

// Totals across finished rounds: rounds = [{ picks: {uid: option} }, ...]
export function scoreboard(rounds, uids) {
  const totals = Object.fromEntries(uids.map((u) => [u, 0]));
  for (const r of rounds) {
    for (const w of scoreRound(r.picks).winners) if (w in totals) totals[w]++;
  }
  return totals;
}

// Shared places: equal scores share a place and the next score takes the next place
// (scores 3, 3, 2, 0 -> places 1, 1, 2, 3). Names never decide a place.
// rows: [[uid, score], ...] in any order. Returns [[uid, score, place], ...] sorted by score (desc).
export function withPlaces(rows) {
  const sorted = [...rows].sort((a, b) => b[1] - a[1]);
  const distinct = [...new Set(sorted.map((r) => r[1]))];
  return sorted.map(([uid, score]) => [uid, score, distinct.indexOf(score) + 1]);
}
