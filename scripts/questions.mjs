// Used by the "Questions: add" / "Questions: replace all" GitHub Actions.
//   node scripts/questions.mjs add|replace [file]      (default file: seed/new-questions.txt)
// add:     puts the file's questions next to the live ones (questions already there are skipped,
//          but if their options differ in the file, the live options are changed to match)
// replace: deletes every live question and puts only the file's questions there
// The whole file is checked first: one bad line and nothing is written.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { connect } from './rtdb-auth.mjs';

const PREFIX = { about: 'a', opinion: 'o', corporate: 'c', couple: 'r', popfood: 'f', genz: 'z' };
const MAX_PER_DECK = 999;    // ids are a letter + 3 digits (see rules/build-rules.mjs)
const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const length = (s) => [...s].length;

// Text -> { questions: [{ deck, item: {q, o?} }], errors: [string] }. The format is explained in the file itself.
export function parse(text) {
  const questions = [], errors = [], seen = new Map();
  let deck = null;
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const bad = (msg) => errors.push(`line ${i + 1}: ${msg}`);
    const heading = line.match(/^\[(.*)\]$/);
    if (heading) {
      deck = heading[1].trim().toLowerCase();
      if (!Object.hasOwn(PREFIX, deck)) { bad(`unknown deck "${deck}" (use ${Object.keys(PREFIX).join(', ')})`); deck = undefined; }
      return;
    }
    if (deck === undefined) return;                       // below an unknown deck: already reported
    if (deck === null) return bad('put a deck heading such as [opinion] above the first question');
    const [q, ...o] = line.split('|').map((s) => s.trim());
    if (!q) return bad('the question is empty');
    if (length(q) > 150) bad('the question is longer than 150 characters');
    if (seen.has(norm(q))) bad(`same question as line ${seen.get(norm(q))}`);
    seen.set(norm(q), i + 1);
    if (deck === 'about') {
      if (o.length) bad('[about] questions have no options (the players are the options)');
      questions.push({ deck, item: { q } });
      return;
    }
    if (o.length !== 4) return bad(`needs exactly 4 options, found ${o.length}`);
    if (o.some((s) => !s)) bad('an option is empty');
    if (new Set(o.map(norm)).size !== 4) bad('two options are the same');
    for (const s of o) if (length(s) > 40) bad(`option "${s}" is longer than 40 characters`);
    questions.push({ deck, item: { q, o } });
  });
  if (!questions.length && !errors.length) errors.push('the file has no questions');
  return { questions, errors };
}

// Gives each question an id after the newest live one (after 999 it starts again at 001), so phones
// with an older copy of the bank never mix up two questions. Live ids are reused only if none are left.
function assignIds(questions, live, keepLive) {
  const out = {};
  for (const deck of Object.keys(PREFIX)) {
    const mine = questions.filter((x) => x.deck === deck);
    if (!mine.length) continue;
    const liveIds = Object.keys(live[deck] || {}).map((id) => Number(id.slice(1)));
    if (mine.length + (keepLive ? liveIds.length : 0) > MAX_PER_DECK) throw new Error(`The ${deck} deck can hold ${MAX_PER_DECK} questions at most.`);
    const last = Math.max(0, ...liveIds);
    const order = Array.from({ length: MAX_PER_DECK }, (_, i) => ((last + i) % MAX_PER_DECK) + 1);
    const taken = new Set(liveIds);
    const ids = [...order.filter((n) => !taken.has(n)), ...order.filter((n) => taken.has(n))];
    out[deck] = Object.fromEntries(mine.map((x, i) => [PREFIX[deck] + String(ids[i]).padStart(3, '0'), x.item]));
  }
  return out;
}

export function planAdd(questions, live) {
  const have = new Set(Object.values(live).flatMap((d) => Object.values(d)).map((v) => norm(v.q)));
  const fresh = questions.filter((x) => !have.has(norm(x.item.q)));
  // same question, same deck, other options: keep the id, take the file's options
  const edit = {};
  for (const { deck, item } of questions) {
    if (!item.o) continue;
    for (const [id, v] of Object.entries(live[deck] || {}))
      if (norm(v.q) === norm(item.q) && JSON.stringify(v.o) !== JSON.stringify(item.o)) (edit[deck] ||= {})[id] = item;
  }
  const edited = Object.values(edit).reduce((n, d) => n + Object.keys(d).length, 0);
  return { add: assignIds(fresh, live, true), edit, skipped: questions.length - fresh.length - edited };
}
export const planReplace = (questions, live) => assignIds(questions, live, false);

const count = (bank) => Object.keys(PREFIX).map((d) => `${d} ${Object.keys(bank[d] || {}).length}`).join(', ');

async function main(mode, file = 'seed/new-questions.txt') {
  if (mode !== 'add' && mode !== 'replace') throw new Error('Usage: questions.mjs add|replace [file]');
  const { questions, errors } = parse(readFileSync(file, 'utf8'));
  if (errors.length) throw new Error(`${file} has problems. Nothing was changed.\n- ${errors.join('\n- ')}`);

  const { url, headers } = await connect();
  const read = async (path) => {
    const r = await fetch(url(path), { headers });
    if (!r.ok) throw new Error(`Could not read ${path} (HTTP ${r.status}). The service account needs the "Firebase Realtime Database Admin" role.`);
    return (await r.json()) || {};
  };
  const write = async (method, body) => {
    const r = await fetch(url('questionBank'), { method, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`Could not save the questions (HTTP ${r.status}): ${(await r.text()).slice(0, 300)}`);
  };
  const report = (text) => {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
  };

  const live = await read('questionBank');
  if (mode === 'add') {
    const { add, edit, skipped } = planAdd(questions, live);
    const paths = (plan) => Object.entries(plan).flatMap(([d, items]) => Object.entries(items).map(([id, v]) => [`${d}/${id}`, v]));
    const added = paths(add), edited = paths(edit);
    if (added.length + edited.length) await write('PATCH', Object.fromEntries([...added, ...edited]));
    report(`Added ${added.length} new question(s). Skipped ${skipped} already in the game.`);
    if (edited.length) report(`Changed the options of ${edited.length} question(s):\n${edited.map(([, v]) => `- ${v.q} ${v.o.join(' / ')}`).join('\n')}`);
  } else {
    // a running game would lose the question on everyone's screen
    const busy = Object.values(await read('rooms')).filter((r) =>
      r.meta?.status === 'playing' && Object.values(r.presence || {}).some((p) => p.online));
    if (busy.length) throw new Error(`${busy.length} game(s) are being played right now. Nothing was changed. Run this again when they finish.`);
    const next = planReplace(questions, live);
    // keep a copy of the old questions on the run's page, before they are deleted
    if (process.env.GITHUB_STEP_SUMMARY) {
      const safe = JSON.stringify(live, null, 1).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `<details><summary>Backup of the old questions</summary>\n<pre>${safe}</pre>\n</details>\n\n`);
    }
    await write('PUT', next);
    report(`Replaced all questions. Before: ${count(live)}.`);
  }
  report(`The game now has: ${count(await read('questionBank'))}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(...process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
