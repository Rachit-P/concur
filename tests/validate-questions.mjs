// Validates seed/questions.json. Exits non-zero on any problem.
// Decks: "about" (who's most likely, options are the players) and 4-option decks
// (opinion, corporate, couple, popfood) where everyone guesses the crowd's pick.
import { readFileSync } from 'node:fs';
const bank = JSON.parse(readFileSync(new URL('../seed/questions.json', import.meta.url), 'utf8'));
// The original five decks. The Gen Z deck is filled only from seed/new-questions.txt.
// deck -> [id prefix, minimum questions]
export const DECKS = { about: ['a', 60], opinion: ['o', 60], corporate: ['c', 50], couple: ['r', 50], popfood: ['f', 50] };
const errors = [];
const keys = Object.keys(bank).sort();
if (keys.join() !== Object.keys(DECKS).sort().join()) errors.push(`top level must be exactly {${Object.keys(DECKS).join(', ')}}`);
const seen = new Set();
const checkQ = (id, q) => {
  if (typeof q !== 'string' || !q.trim()) return errors.push(`${id}: missing question`);
  if ([...q].length > 150) errors.push(`${id}: question longer than 150 chars`);
  const norm = q.toLowerCase().replace(/\s+/g, ' ').trim();
  if (seen.has(norm)) errors.push(`${id}: duplicate question`);
  seen.add(norm);
};
for (const [deck, [prefix, min]] of Object.entries(DECKS)) {
  const items = bank[deck] || {};
  const idRe = new RegExp(`^${prefix}[0-9]{3}$`);
  for (const [id, v] of Object.entries(items)) {
    if (!idRe.test(id)) errors.push(`${id}: bad ${deck} id`);
    if (deck === 'about') {
      if (Object.keys(v).join() !== 'q') errors.push(`${id}: about items must only have "q"`);
      checkQ(id, v.q);
      continue;
    }
    if (Object.keys(v).sort().join() !== 'o,q') errors.push(`${id}: ${deck} items must have only "q" and "o"`);
    checkQ(id, v.q);
    if (!Array.isArray(v.o) || v.o.length !== 4) { errors.push(`${id}: needs exactly 4 options`); continue; }
    if (new Set(v.o.map((s) => String(s).toLowerCase().trim())).size !== 4) errors.push(`${id}: options not unique`);
    for (const o of v.o) {
      if (typeof o !== 'string' || !o.trim()) errors.push(`${id}: empty option`);
      else if ([...o].length > 40) errors.push(`${id}: option "${o}" longer than 40 chars`);
    }
  }
  const n = Object.keys(items).length;
  if (n < min) errors.push(`only ${n} ${deck} questions (need ${min})`);
}
if (errors.length) { console.error('Question bank INVALID:\n- ' + errors.join('\n- ')); process.exit(1); }
console.log('Question bank OK: ' + Object.keys(DECKS).map((d) => `${Object.keys(bank[d]).length} ${d}`).join(', '));
