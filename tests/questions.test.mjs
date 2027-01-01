// The "Questions: add / replace all" actions. The last tests write to the database emulator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, planAdd, planReplace } from '../scripts/questions.mjs';
import { connect } from '../scripts/rtdb-auth.mjs';

const root = new URL('..', import.meta.url).pathname;
const GOOD = `\uFEFF# comment\r\n[About]\r\nWho's most likely to nap?\r\n\r\n[opinion]\r\nBest snack? | A | B | C | D\r\n`;

test('parses decks, comments and Windows line endings', () => {
  assert.deepEqual(parse(GOOD), { errors: [], questions: [
    { deck: 'about', item: { q: "Who's most likely to nap?" } },
    { deck: 'opinion', item: { q: 'Best snack?', o: ['A', 'B', 'C', 'D'] } }] });
});

test('every bad line is reported with its number', () => {
  const errs = (t) => parse(t).errors.join('\n');
  assert.match(errs('Lost question?'), /line 1: put a deck heading/);
  assert.match(errs('[spicy]\nQ?'), /line 1: unknown deck "spicy"/);
  assert.match(errs('[constructor]'), /unknown deck/);
  assert.match(errs('[opinion]\nQ? | A | B | C'), /line 2: needs exactly 4 options, found 3/);
  assert.match(errs('[opinion]\nQ? | A | a | C | D'), /two options are the same/);
  assert.match(errs('[opinion]\nQ? | A | | C | D'), /an option is empty/);
  assert.match(errs('[about]\nQ? | A'), /have no options/);
  assert.match(errs('[about]\nQ?\n q? '), /line 3: same question as line 2/);
  assert.match(errs(`[about]\n${'x'.repeat(151)}`), /longer than 150/);
  assert.match(errs(`[opinion]\nQ? | ${'x'.repeat(41)} | B | C | D`), /longer than 40/);
  assert.match(errs('# nothing'), /no questions/);
});

test('the file in the repo has no mistakes', () => {
  const { errors } = parse(readFileSync(join(root, 'seed/new-questions.txt'), 'utf8'));
  assert.deepEqual(errors.filter((e) => e !== 'the file has no questions'), []);
});

test('ids continue after the newest, wrap at 999, and are reused only when none are left', () => {
  const about = (...qs) => qs.map((q) => ({ deck: 'about', item: { q } }));
  assert.deepEqual(planAdd(about('New?', ' OLD? '), { about: { a007: { q: 'Old?' } } }), { add: { about: { a008: { q: 'New?' } } }, skipped: 1 });
  assert.deepEqual(Object.keys(planReplace(about('X?', 'Y?'), { about: { a998: { q: 'Old?' }, a001: { q: 'Older?' } } }).about).sort(), ['a002', 'a999']);
  const full = { about: Object.fromEntries(Array.from({ length: 999 }, (_, i) => ['a' + String(i + 1).padStart(3, '0'), { q: `q${i}` }])) };
  assert.throws(() => planAdd(about('One more?'), full), /999 questions at most/);
  assert.equal(Object.keys(planReplace(about('X?', 'Y?'), full).about).length, 2);
});

test('check needs no key and reports mistakes and repeats of the original set', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'concur-')), 'q.txt');
  const check = (text) => {
    writeFileSync(file, text);
    return spawnSync('node', ['scripts/questions.mjs', 'check', file], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH } });
  };
  assert.match(check(GOOD).stdout, /is OK: about 1, opinion 1, corporate 0, couple 0, popfood 0/);
  const seed = JSON.parse(readFileSync(join(root, 'seed/questions.json'), 'utf8'));
  const repeat = check(`[about]\n${seed.about.a001.q.toUpperCase()}`);
  assert.equal(repeat.status, 1);
  assert.match(repeat.stderr, /Already in seed\/questions\.json/);
  assert.equal(check('[opinion]\nQ? | A').status, 1);
});

test('add and replace against the database', { skip: !process.env.FIREBASE_DATABASE_EMULATOR_HOST }, async () => {
  const { url, headers } = await connect();
  const put = async (path, v) => assert.ok((await fetch(url(path), { method: 'PUT', headers, body: JSON.stringify(v) })).ok);
  const bank = async () => (await fetch(url('questionBank'), { headers })).json();
  const dir = mkdtempSync(join(tmpdir(), 'concur-'));
  const summary = join(dir, 'summary.md');
  const run = (mode, text) => {
    writeFileSync(join(dir, 'q.txt'), text);
    return spawnSync('node', ['scripts/questions.mjs', mode, join(dir, 'q.txt')], { cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary } });
  };
  const old = { about: { a001: { q: 'Old about?' } }, couple: { r001: { q: 'Old couple?', o: ['1', '2', '3', '4'] } } };
  await put('rooms', null);
  await put('questionBank', old);

  // add keeps the old ones; running it twice changes nothing more
  const added = { about: { ...old.about, a002: { q: "Who's most likely to nap?" } }, couple: old.couple, opinion: { o001: { q: 'Best snack?', o: ['A', 'B', 'C', 'D'] } } };
  assert.equal(run('add', GOOD).status, 0);
  assert.deepEqual(await bank(), added);
  assert.match(run('add', GOOD).stdout, /Added 0 new question\(s\)\. Skipped 2/);
  assert.deepEqual(await bank(), added);

  // one bad line, or a game being played: nothing is written
  assert.equal(run('replace', GOOD + 'Broken? | A').status, 1);
  const room = (online) => ({ AAAAA: { meta: { status: 'playing' }, presence: { u1: { online } } } });
  await put('rooms', room(true));
  const busy = run('replace', GOOD);
  assert.equal(busy.status, 1);
  assert.match(busy.stderr, /being played right now/);
  assert.deepEqual(await bank(), added);

  // an abandoned game does not block; only the new questions remain and the old ones are backed up
  await put('rooms', room(false));
  assert.equal(run('replace', GOOD).status, 0);
  assert.deepEqual(await bank(), { about: { a003: { q: "Who's most likely to nap?" } }, opinion: { o002: { q: 'Best snack?', o: ['A', 'B', 'C', 'D'] } } });
  assert.match(readFileSync(summary, 'utf8'), /Old couple\?/);
  await put('rooms', null);
});
