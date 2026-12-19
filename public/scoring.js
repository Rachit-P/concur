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
