// Validates seed/questions.json. Exits non-zero on any problem.
import { readFileSync } from 'node:fs';
const bank = JSON.parse(readFileSync(new URL('../seed/questions.json', import.meta.url), 'utf8'));
const errors = [];
const keys = Object.keys(bank);
if (keys.length !== 2 || !bank.about || !bank.opinion) errors.push('top level must be exactly {about, opinion}');
const seen = new Set();
const checkQ = (id, q) => {
  if (typeof q !== 'string' || !q.trim()) return errors.push(`${id}: missing question`);
  if ([...q].length > 150) errors.push(`${id}: question longer than 150 chars`);
  const norm = q.toLowerCase().replace(/\s+/g, ' ').trim();
  if (seen.has(norm)) errors.push(`${id}: duplicate question`);
  seen.add(norm);
};
for (const [id, v] of Object.entries(bank.about || {})) {
  if (!/^a[0-9]{3}$/.test(id)) errors.push(`${id}: bad about id`);
  if (Object.keys(v).join() !== 'q') errors.push(`${id}: about items must only have "q"`);
  checkQ(id, v.q);
}
for (const [id, v] of Object.entries(bank.opinion || {})) {
  if (!/^o[0-9]{3}$/.test(id)) errors.push(`${id}: bad opinion id`);
  if (Object.keys(v).sort().join() !== 'o,q') errors.push(`${id}: opinion items must have only "q" and "o"`);
  checkQ(id, v.q);
  if (!Array.isArray(v.o) || v.o.length !== 4) { errors.push(`${id}: needs exactly 4 options`); continue; }
  if (new Set(v.o.map((s) => String(s).toLowerCase().trim())).size !== 4) errors.push(`${id}: options not unique`);
  for (const o of v.o) {
    if (typeof o !== 'string' || !o.trim()) errors.push(`${id}: empty option`);
    else if ([...o].length > 40) errors.push(`${id}: option "${o}" longer than 40 chars`);
  }
}
const nA = Object.keys(bank.about || {}).length, nO = Object.keys(bank.opinion || {}).length;
if (nA < 60) errors.push(`only ${nA} about questions (need 60)`);
if (nO < 60) errors.push(`only ${nO} opinion questions (need 60)`);
if (errors.length) { console.error('Question bank INVALID:\n- ' + errors.join('\n- ')); process.exit(1); }
console.log(`Question bank OK: ${nA} about, ${nO} opinion`);
