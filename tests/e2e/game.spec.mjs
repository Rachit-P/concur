// End-to-end: 4 browser contexts (+1 troll) against the emulators.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { parse, planAdd } from '../../scripts/questions.mjs';

const BANK = JSON.parse(readFileSync(new URL('../../seed/questions.json', import.meta.url), 'utf8'));
const NAMES = ['Host', 'Asha', 'Bilal', 'Chitra'];
// Forced outcomes: option index picked by [Host, Asha, Bilal, Chitra]
const ROUNDS = [
  { picks: [0, 0, 0, 1], reason: 'crowd' },     // 3-1: Host, Asha, Bilal score
  { picks: [2, 2, 2, 2], reason: 'unanimous' }, // 4-0: nobody
  { picks: [0, 0, 1, 1], reason: 'split' },     // 2-2: nobody
  { picks: [3, 0, 1, 3], reason: 'crowd' },     // 2-1-1: Host, Chitra score
];
const EXPECTED = [
  { Host: 1, Asha: 1, Bilal: 1, Chitra: 0 },
  { Host: 1, Asha: 1, Bilal: 1, Chitra: 0 },
  { Host: 1, Asha: 1, Bilal: 1, Chitra: 0 },
  { Host: 2, Asha: 1, Bilal: 1, Chitra: 2 },     // Chitra doubled down in round 4: +2
];

let env;
const [EMU_HOST, EMU_PORT] = (process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000').split(':');
// The browser app talks to the "<project>-default-rtdb" namespace (from databaseURL), so the
// test must use exactly that namespace too (the testing library defaults to "<project>").
const NS = 'concur-b5008-default-rtdb';
const DBURL = `http://${EMU_HOST}:${EMU_PORT}/?ns=${NS}`;
const RULES = readFileSync(new URL('../../database.rules.json', import.meta.url), 'utf8');
const as = (uid) => env.authenticatedContext(uid).database(DBURL);
test.beforeAll(async () => {
  env = await initializeTestEnvironment({ projectId: 'concur-b5008', database: { host: EMU_HOST, port: Number(EMU_PORT), rules: RULES } });
  // load the same rules into the browser's namespace and reset it
  const put = await fetch(`http://${EMU_HOST}:${EMU_PORT}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: RULES });
  expect(put.ok).toBe(true);
  await env.withSecurityRulesDisabled(async (ctx) => {
    await ctx.database(DBURL).ref('/').set(null);
    await ctx.database(DBURL).ref('questionBank').set(BANK);
  });
});
test.afterAll(async () => { await env?.cleanup(); });

const adminGet = async (path) => {
  let v;
  await env.withSecurityRulesDisabled(async (ctx) => { v = (await ctx.database(DBURL).ref(path).once('value')).val(); });
  return v;
};

async function newPlayer(browser, label, cspViolations) {
  const context = await browser.newContext();
  // Keep the test hermetic: no calls to real Google services (reCAPTCHA / App Check exchange).
  await context.route(/^https:\/\/([a-z0-9-]+\.)*(google\.com|gstatic\.com|googleapis\.com|recaptcha\.net)\//, (r) => r.abort());
  const page = await context.newPage();
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to (load|connect|execute|apply|frame)/i.test(m.text())) cspViolations.push(`${label}: ${m.text()}`);
  });
  page.on('console', (m) => { if (/failed/.test(m.text()) && !/permission_denied|Failed to load|App Check/.test(m.text())) console.log(`[${label} console]`, m.text()); });
  page.on('pageerror', (e) => console.log(`[${label} pageerror]`, e.message));
  await page.goto('/');
  await expect(page.locator('#screen-home')).toBeVisible();
  return { page, context, label };
}

const uidOf = (page) => page.locator('body').getAttribute('data-uid');

async function scoresOn(page) {
  const rows = page.locator('#screen-results:not([hidden]) .score-row, #screen-final:not([hidden]) .score-row');
  const out = {};
  for (const r of await rows.all()) out[await r.getAttribute('data-name')] = Number(await r.getAttribute('data-score'));
  return out;
}

test('4 players: PIN room, approval, ban, 4 forced rounds, privacy, refresh, CSP', async ({ browser }) => {
  const csp = [];
  const players = [];
  for (const n of NAMES) players.push(await newPlayer(browser, n, csp));
  const [host, asha, bilal, chitra] = players;
  const troll = await newPlayer(browser, 'Troll', csp);

  // --- host creates a PIN room
  await host.page.fill('#name', 'Host');
  await expect(host.page.locator('#use-pin')).toBeChecked();
  await host.page.click('#btn-create');
  await expect(host.page.locator('#screen-lobby')).toBeVisible();
  const code = (await host.page.locator('#lobby-code').textContent()).trim();
  await expect(host.page.locator('#lobby-pin')).toHaveText(/^[0-9]{4}$/);
  const pin = (await host.page.locator('#lobby-pin').textContent()).trim();
  expect(code).toMatch(/^[A-HJKMNP-Z]{5}$/);

  // --- 3 players + a troll request to join (rooms accept one request every 3 s; the app retries)
  for (const p of [asha, bilal, chitra, troll]) {
    await p.page.fill('#name', p.label);
    await p.page.fill('#join-code', code);
    await p.page.fill('#join-pin', pin);
  }
  // A wrong PIN is refused
  const wrong = await newPlayer(browser, 'Wrong', csp);
  await wrong.page.fill('#name', 'Wrong');
  await wrong.page.fill('#join-code', code);
  await wrong.page.fill('#join-pin', pin === '0000' ? '1111' : '0000');
  await wrong.page.click('#btn-join');

  for (const p of [asha, bilal, chitra, troll]) {
    await p.page.click('#btn-join');
    await expect(p.page.locator('#screen-wait')).toBeVisible({ timeout: 30000 });
  }
  await expect(wrong.page.locator('#home-error')).toContainText('Could not join', { timeout: 30000 });
  await wrong.context.close();

  // Pending players cannot read the room
  const ashaUid = await uidOf(asha.page);
  await assertFails(as(ashaUid).ref(`rooms/${code}/players`).once('value'));
  await assertFails(as(ashaUid).ref(`rooms/${code}/state`).once('value'));

  // --- host bans the troll, admits the 3 friends
  const req = (name) => host.page.locator('#requests li', { hasText: name });
  await expect(req('Troll')).toBeVisible();
  await req('Troll').getByRole('button', { name: /Ban/ }).click();
  await expect(troll.page.locator('#screen-msg')).toBeVisible();
  for (const p of [asha, bilal, chitra]) {
    await req(p.label).getByRole('button', { name: /Admit/ }).click();
    await expect(p.page.locator('#screen-lobby')).toBeVisible();
  }
  await expect(host.page.locator('#player-count')).toHaveText('(4/12)');

  // --- banned troll can never request again (wait out the 10 s rate limit so only the ban applies)
  await troll.page.waitForTimeout(10500);
  await troll.page.click('#btn-home');
  await troll.page.fill('#join-code', code);
  await troll.page.fill('#join-pin', pin);
  await troll.page.click('#btn-join');
  await expect(troll.page.locator('#home-error')).toHaveText("You can't join this room.");
  await assertFails(as(await uidOf(troll.page)).ref().update({
    [`rooms/${code}/requests/${await uidOf(troll.page)}`]: { name: 'Troll', at: { '.sv': 'timestamp' }, pin },
    [`rooms/${code}/meta/lastRequestAt`]: { '.sv': 'timestamp' },
    [`limits/${await uidOf(troll.page)}/lastJoin`]: { '.sv': 'timestamp' },
  }));
  await troll.context.close();

  // --- a late player asks to join but the room is full; they stay pending through the game
  const late = await newPlayer(browser, 'Late', csp);
  await late.page.fill('#name', 'Late');
  await late.page.fill('#join-code', code);
  await late.page.fill('#join-pin', pin);
  await late.page.click('#btn-join');
  await expect(late.page.locator('#screen-wait')).toBeVisible({ timeout: 30000 });
  // fill the 8 remaining seats for a moment: a full room cannot admit anyone
  const fill = (on) => env.withSecurityRulesDisabled((ctx) => ctx.database(DBURL).ref(`rooms/${code}`).update(
    Object.fromEntries([4, 5, 6, 7, 8, 9, 10, 11].flatMap((s) => [
      [`slots/${s}`, on ? `filler${s}` : null], [`players/filler${s}`, on ? { name: `Filler ${s}`, joinedAt: 1 } : null]]))));
  await fill(true);
  await expect(host.page.locator('#player-count')).toHaveText('(12/12)');
  await expect(req('Late').getByRole('button', { name: /Admit/ })).toBeDisabled();
  await fill(false);
  await expect(host.page.locator('#player-count')).toHaveText('(4/12)');

  // --- settings: 5 rounds, timer off; start
  await host.page.selectOption('#set-rounds', '5');
  await host.page.selectOption('#set-timer', '0');
  await expect(asha.page.locator('#set-rounds')).toHaveValue('5');
  await expect(asha.page.locator('#set-rounds')).toBeDisabled();
  await host.page.click('#btn-start');
  await expect(late.page.locator('#wait-status')).toHaveText('A game is in progress. The host can let you in when it finishes.');

  const uids = [];
  for (const p of players) uids.push(await uidOf(p.page));
  const slotsBefore = await adminGet(`rooms/${code}/slots`);
  expect(Object.values(slotsBefore || {}).sort()).toEqual([...uids].sort()); // proves the test reads the app's database

  for (let r = 0; r < ROUNDS.length; r++) {
    const { picks, reason } = ROUNDS[r];
    const rid = `1_${r + 1}`;
    for (const p of players) {
      await expect(p.page.locator('#screen-question')).toBeVisible();
      await expect(p.page.locator('#q-round')).toHaveText(`Round ${r + 1} of 5`);
      await expect(p.page.locator('#q-text')).not.toHaveText('…');
      await expect(p.page.locator('#options .opt[data-i="3"] .otext')).not.toHaveText('');
    }
    // first three lock in
    for (let i = 0; i < 3; i++) {
      const pg = players[i].page;
      await pg.click(`#options .opt[data-i="${picks[i]}"]`);
      await pg.click('#btn-lock');
      await expect(pg.locator('#btn-lock')).toHaveText('🔒 Locked in');
    }
    await expect(host.page.locator('#q-locked')).toHaveText('🔒 3 of 4 locked in');
    await expect(host.page.locator('#q-waiting')).toHaveText('Waiting for: Chitra');

    // picks are hidden until the reveal, even from the host; no result UI anywhere
    await assertFails(as(uids[0]).ref(`rooms/${code}/rounds/${rid}/picks/${uids[1]}`).once('value'));
    await assertFails(as(uids[0]).ref(`rooms/${code}/rounds/${rid}/picks`).once('value'));
    await assertFails(as(uids[3]).ref(`rooms/${code}/rounds/${rid}/picks`).once('value'));
    for (const p of players) await expect(p.page.locator('#screen-results')).toBeHidden();

    // a locked pick can't be changed: buttons are disabled and a direct overwrite is denied
    await expect(asha.page.locator(`#options .opt[data-i="${(picks[1] + 1) % 4}"]`)).toBeDisabled();
    await assertFails(as(uids[1]).ref().update({
      [`rooms/${code}/rounds/${rid}/picks/${uids[1]}`]: { option: (picks[1] + 1) % 4, at: { '.sv': 'timestamp' } },
      [`rooms/${code}/rounds/${rid}/locked/${uids[1]}`]: true,
    }));

    // round 4: Chitra doubles down first; nobody else can double this question
    if (r === 3) {
      await chitra.page.click('#btn-double');
      await expect(chitra.page.locator('#q-double')).toHaveText('⚡ You doubled down: 2 points if the crowd agrees');
      await expect(host.page.locator('#q-double')).toHaveText('⚡ Chitra doubled down this round');
      await expect(host.page.locator('#btn-double')).toBeHidden();
      await assertFails(as(uids[1]).ref().update({
        [`rooms/${code}/rounds/${rid}/double`]: uids[1], [`rooms/${code}/doubles/1/${uids[1]}`]: rid,
      }));
    }
    const soundsBefore = Number(await host.page.locator('body').getAttribute('data-sound-count') || 0);
    // last player locks in -> host auto-reveals
    await players[3].page.click(`#options .opt[data-i="${picks[3]}"]`);
    await players[3].page.click('#btn-lock');

    for (const p of players) {
      await expect(p.page.locator('#screen-results')).toBeVisible();
      await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', reason);
      await expect.poll(() => scoresOn(p.page), { message: `${p.label} scoreboard after round ${r + 1}` }).toEqual(EXPECTED[r]);
    }
    // sad trombone on a hive mind or a split crowd; silence on a crowd win
    if (reason === 'unanimous' || reason === 'split') {
      for (const p of players) await expect(p.page.locator('body')).toHaveAttribute('data-last-sound', 'trombone');
    }
    await expect.poll(async () => Number(await host.page.locator('body').getAttribute('data-sound-count') || 0))
      .toBe(soundsBefore + (reason === 'crowd' ? 0 : 1));
    if (r === 3) await expect(host.page.locator('#r-double')).toHaveText('⚡ Chitra doubled down: +2!');
    const stored = await adminGet(`rooms/${code}/rounds/${rid}/picks/${uids[1]}/option`);
    expect(stored).toBe(picks[1]);

    // after round 2: a refreshed player rejoins in the same seat
    if (r === 1) {
      await bilal.page.reload();
      await expect(bilal.page.locator('#screen-results')).toBeVisible();
      expect(await uidOf(bilal.page)).toBe(uids[2]);
      await expect.poll(() => scoresOn(bilal.page)).toEqual(EXPECTED[r]);
      expect(await adminGet(`rooms/${code}/slots`)).toEqual(slotsBefore);
    }
    await host.page.click('#btn-next');
  }

  // round 5 starts; finish quickly with everyone picking and check the final screen renders on all devices
  for (const p of players) await expect(p.page.locator('#q-round')).toHaveText('Round 5 of 5');
  await expect(chitra.page.locator('#btn-double')).toBeHidden();               // used once this game
  await expect(chitra.page.locator('#q-double')).toHaveText('Your double down is used for this game');
  await expect(asha.page.locator('#btn-double')).toBeVisible();
  for (const p of players) {
    await expect(p.page.locator('#options .opt[data-i="0"] .otext')).not.toHaveText('');
    await p.page.click('#options .opt[data-i="0"]');
    await p.page.click('#btn-lock');
  }
  for (const p of players) await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', 'unanimous');
  await host.page.click('#btn-next');
  for (const p of players) {
    await expect(p.page.locator('#screen-final')).toBeVisible();
    await expect.poll(() => scoresOn(p.page)).toEqual(EXPECTED[3]);
  }
  // Host and Chitra tie on 2 points: both 1st
  await expect(host.page.locator('#podium .step[data-place="1"]')).toContainText('Host');
  await expect(host.page.locator('#podium .step[data-place="1"]')).toContainText('Chitra');
  // the dhol plays on the final screen; awards are shown
  for (const p of players) await expect(p.page.locator('body')).toHaveAttribute('data-last-sound', 'dhol');
  await expect(host.page.locator('#awards li[data-award="crowd"]')).toContainText('Host');
  await expect(host.page.locator('#awards li[data-award="soulmates"]')).toContainText('Host');
  await expect(host.page.locator('#awards li[data-award="soulmates"]')).toContainText('Asha');

  // --- play again: everyone back in the lobby for game 2 (scores reset)
  await host.page.click('#btn-again');
  for (const p of players) await expect(p.page.locator('#screen-lobby')).toBeVisible();
  await expect(late.page.locator('#wait-status')).toHaveText('');
  // Chitra leaves in the lobby -> her seat is freed (not banned)
  await chitra.page.click('#btn-leave');
  await expect(chitra.page.locator('#screen-home')).toBeVisible();
  await expect(host.page.locator('#player-count')).toHaveText('(3/12)');
  expect(await adminGet(`rooms/${code}/banned/${uids[3]}`)).toBeNull();
  // the late player, still pending from before, is admitted into the free seat
  await req('Late').getByRole('button', { name: /Admit/ }).click();
  await expect(late.page.locator('#screen-lobby')).toBeVisible();
  await expect(host.page.locator('#player-count')).toHaveText('(4/12)');
  // "Remove" frees Late's seat WITHOUT a ban (they could ask again)
  const lateUid = await uidOf(late.page);
  await host.page.locator(`#players li[data-uid="${lateUid}"]`).getByRole('button', { name: 'Remove' }).click();
  await expect(late.page.locator('#msg-text')).toHaveText('The room was closed, or you were removed.');
  await expect(host.page.locator('#player-count')).toHaveText('(3/12)');
  expect(await adminGet(`rooms/${code}/banned/${lateUid}`)).toBeNull();

  // --- host closes the room: everyone is told, and the room + host lock are gone
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-close');
  await expect(host.page.locator('#msg-text')).toHaveText('Room closed.');
  for (const p of [asha, bilal, late]) await expect(p.page.locator('#msg-text')).toHaveText('The room was closed, or you were removed.');
  expect(await adminGet(`rooms/${code}`)).toBeNull();
  expect(await adminGet(`hostOf/${uids[0]}`)).toBeNull();

  expect(csp, 'CSP violations:\n' + csp.join('\n')).toEqual([]);
  // everyone closes their tab later: no queued "offline" write may recreate the deleted room
  for (const p of [...players, late]) await p.context.close();
  await new Promise((r) => setTimeout(r, 2500));
  expect(await adminGet(`rooms/${code}`), 'zombie room recreated by a disconnect write').toBeNull();
});

test('End game now (host only)', async ({ browser }) => {
  const csp = [];
  const host = await newPlayer(browser, 'Hema', csp);
  const arun = await newPlayer(browser, 'Arun', csp);
  const bela = await newPlayer(browser, 'Bela', csp);
  const trio = [host, arun, bela];

  // open room (no PIN), 2 players join and are admitted
  await host.page.fill('#name', 'Hema');
  await host.page.uncheck('#use-pin');
  await host.page.click('#btn-create');
  await expect(host.page.locator('#screen-lobby')).toBeVisible();
  const code = (await host.page.locator('#lobby-code').textContent()).trim();
  for (const p of [arun, bela]) {
    await p.page.fill('#name', p.label);
    await p.page.fill('#join-code', code);
    await p.page.click('#btn-join');
    await expect(p.page.locator('#screen-wait')).toBeVisible({ timeout: 30000 });
    await host.page.locator('#requests li', { hasText: p.label }).getByRole('button', { name: /Admit/ }).click();
    await expect(p.page.locator('#screen-lobby')).toBeVisible();
  }
  await host.page.selectOption('#set-rounds', '5');
  await host.page.selectOption('#set-timer', '0');
  await expect(arun.page.locator('#set-timer')).toHaveValue('0');
  await host.page.click('#btn-start');

  // the host skips the first question: everyone gets a new one in the same round, picks and double are returned
  await expect(arun.page.locator('#options .opt[data-i="0"] .otext')).not.toHaveText('');
  const skipped = await arun.page.locator('#q-text').textContent();
  await expect(arun.page.locator('#btn-skip')).toBeHidden();
  await bela.page.click('#btn-double');
  await expect(host.page.locator('#q-double')).toHaveText('⚡ Bela doubled down this round');
  await bela.page.click('#options .opt[data-i="1"]');              // chosen, not locked in
  await arun.page.click('#options .opt[data-i="2"]');
  await arun.page.click('#btn-lock');
  await expect(host.page.locator('#q-locked')).toHaveText('🔒 1 of 3 locked in');
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-skip');
  for (const p of trio) {
    await expect(p.page.locator('#q-text')).not.toHaveText(skipped);
    await expect(p.page.locator('#q-round')).toHaveText('Round 1 of 5');
    await expect(p.page.locator('#q-locked')).toHaveText('🔒 0 of 3 locked in');
    await expect(p.page.locator('#btn-double')).toBeVisible();
    await expect(p.page.locator('#options .opt.selected')).toHaveCount(0);
  }
  await expect(arun.page.locator('#toast')).toHaveText('The host skipped that question. Here is a new one!');

  // round 1: Hema + Arun pick A, Bela picks B -> Hema and Arun score; Bela doubled down and misses
  await expect(bela.page.locator('#options .opt[data-i="0"] .otext')).not.toHaveText('');
  await bela.page.click('#btn-double');
  await expect(arun.page.locator('#btn-double')).toBeHidden();
  for (const [p, opt] of [[host, 0], [arun, 0], [bela, 1]]) {
    await expect(p.page.locator('#options .opt[data-i="0"] .otext')).not.toHaveText('');
    await p.page.click(`#options .opt[data-i="${opt}"]`);
    await p.page.click('#btn-lock');
  }
  for (const p of trio) await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', 'crowd');
  await expect(arun.page.locator('#btn-end-r')).toBeHidden(); // players cannot end the game
  await expect(arun.page.locator('#r-double')).toHaveText('⚡ Bela doubled down… and missed');
  await host.page.click('#btn-next');

  // round 2: Bela locks in, then the host ends the game before the reveal -> round 2 never scores
  await expect(bela.page.locator('#options .opt[data-i="0"] .otext')).not.toHaveText('');
  await bela.page.click('#options .opt[data-i="2"]');
  await bela.page.click('#btn-lock');
  await expect(arun.page.locator('#btn-end-q')).toBeHidden();
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-end-q');
  for (const p of trio) {
    await expect(p.page.locator('#screen-final')).toBeVisible();
    await expect(p.page.locator('#f-early')).toBeVisible();
    await expect.poll(() => scoresOn(p.page)).toEqual({ Hema: 1, Arun: 1, Bela: 0 });
  }
  // tie: Hema and Arun both have 1 point -> BOTH are 1st (not decided by spelling); Bela is 2nd
  for (const p of trio) {
    await expect(p.page.locator('#f-scores li[data-name="Hema"]')).toHaveAttribute('data-place', '1');
    await expect(p.page.locator('#f-scores li[data-name="Arun"]')).toHaveAttribute('data-place', '1');
    await expect(p.page.locator('#f-scores li[data-name="Bela"]')).toHaveAttribute('data-place', '2');
    await expect(p.page.locator('#podium .step[data-place="1"]')).toContainText('Hema');
    await expect(p.page.locator('#podium .step[data-place="1"]')).toContainText('Arun');
    await expect(p.page.locator('#podium .step[data-place="2"]')).toContainText('Bela');
  }
  // round 2 was dropped: nobody can ever read its picks (Bela's pick stays private)
  const [hemaUid, arunUid, belaUid] = [await uidOf(host.page), await uidOf(arun.page), await uidOf(bela.page)];
  expect(await adminGet(`rooms/${code}/rounds/1_2/dropped`)).toBe(true);
  await assertFails(as(arunUid).ref(`rooms/${code}/rounds/1_2/picks`).once('value'));
  await assertFails(as(hemaUid).ref(`rooms/${code}/rounds/1_2/picks/${belaUid}`).once('value'));

  // the host closes the room from the final screen
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-close2');
  for (const p of [arun, bela]) await expect(p.page.locator('#msg-text')).toHaveText('The room was closed, or you were removed.');
  expect(await adminGet(`rooms/${code}`)).toBeNull();
  expect(await adminGet(`roomIndex/${code}`)).toBeNull();

  // --- a second room right away (rate limits cleared): round 1 must show ITS bars, not room 1's
  await env.withSecurityRulesDisabled((ctx) => ctx.database(DBURL).ref('limits').remove());
  for (const p of trio) await p.page.click('#btn-home');
  await host.page.click('#btn-create');
  await expect(host.page.locator('#screen-lobby')).toBeVisible();
  // questions changed from GitHub reach open phones live: an emptied deck can't be chosen until it is filled again
  const couple = host.page.locator('#set-deck option[value="couple"]');
  const setCouple = (v) => env.withSecurityRulesDisabled((ctx) => ctx.database(DBURL).ref('questionBank/couple').set(v));
  await expect(couple).toBeEnabled();
  await setCouple(null);
  await expect(couple).toBeDisabled();
  await setCouple(BANK.couple);
  await expect(couple).toBeEnabled();
  // the Gen Z deck appears once its questions have been added, and is playable
  const genz = host.page.locator('#set-deck option[value="genz"]');
  await expect(genz).toBeDisabled();
  const fresh = parse(readFileSync(new URL('../../seed/new-questions.txt', import.meta.url), 'utf8')).questions.filter((x) => x.deck === 'genz');
  await env.withSecurityRulesDisabled((ctx) => ctx.database(DBURL).ref('questionBank/genz').set(planAdd(fresh, {}).add.genz));
  await expect(genz).toBeEnabled();
  await host.page.selectOption('#set-deck', 'genz');
  const code2 = (await host.page.locator('#lobby-code').textContent()).trim();
  expect(code2).not.toBe(code);
  for (const p of [arun, bela]) {
    await p.page.fill('#join-code', code2);
    await p.page.click('#btn-join');
    await expect(p.page.locator('#screen-wait')).toBeVisible({ timeout: 30000 });
    await host.page.locator('#requests li', { hasText: p.label }).getByRole('button', { name: /Admit/ }).click();
    await expect(p.page.locator('#screen-lobby')).toBeVisible();
  }
  await host.page.selectOption('#set-timer', '0');
  await expect(arun.page.locator('#set-timer')).toHaveValue('0');
  await host.page.click('#btn-start');
  await expect(arun.page.locator('#q-kind')).toHaveText('Gen Z');
  for (const p of trio) {                              // everyone picks D (room 1's round 1 was 2x A, 1x B)
    await expect(p.page.locator('#options .opt[data-i="0"] .otext')).not.toHaveText('');
    await p.page.click('#options .opt[data-i="3"]');
    await p.page.click('#btn-lock');
  }
  for (const p of trio) {
    await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', 'unanimous');
    await expect(p.page.locator('#bars .bar-row[data-i="3"]')).toHaveAttribute('data-count', '3');
    await expect(p.page.locator('#bars .bar-row[data-i="0"]')).toHaveAttribute('data-count', '0');
  }
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-end-r');
  await expect(host.page.locator('#screen-final')).toBeVisible();
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-close2');
  for (const p of [arun, bela]) await expect(p.page.locator('#msg-text')).toHaveText('The room was closed, or you were removed.');

  expect(csp, 'CSP violations:\n' + csp.join('\n')).toEqual([]);
  for (const p of trio) await p.context.close();
  await new Promise((r) => setTimeout(r, 2500));
  expect(await adminGet(`rooms/${code}`), 'zombie room recreated by a disconnect write').toBeNull();
  expect(await adminGet(`rooms/${code2}`), 'zombie room recreated by a disconnect write').toBeNull();
});

test('12 players: everyone taps Join together, plays a round and sees the same scores', async ({ browser }) => {
  const csp = [];
  const names = ['Hema', ...Array.from({ length: 11 }, (_, i) => `Guest ${String(i + 1).padStart(2, '0')}`)];
  const players = await Promise.all(names.map((n) => newPlayer(browser, n, csp)));
  const [host, ...guests] = players;
  await host.page.fill('#name', 'Hema');
  await host.page.uncheck('#use-pin');
  await host.page.click('#btn-create');
  await expect(host.page.locator('#screen-lobby')).toBeVisible();
  const code = (await host.page.locator('#lobby-code').textContent()).trim();

  // the room takes one request every 3 s: the app retries, and a player may have to tap Join again
  await Promise.all(guests.map(async (p) => {
    await p.page.fill('#name', p.label);
    await p.page.fill('#join-code', code);
    await expect(async () => {
      if (await p.page.locator('#btn-join').isVisible() && await p.page.locator('#btn-join').isEnabled()) await p.page.click('#btn-join');
      await expect(p.page.locator('#screen-wait')).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout: 120000 });
  }));
  for (const p of guests) {
    await host.page.locator('#requests li', { hasText: p.label }).getByRole('button', { name: /Admit/ }).click();
    await expect(p.page.locator('#screen-lobby')).toBeVisible();
  }
  await expect(host.page.locator('#player-count')).toHaveText('(12/12)');
  await host.page.selectOption('#set-deck', 'about');
  await host.page.selectOption('#set-timer', '0');
  await expect(guests[10].page.locator('#set-timer')).toHaveValue('0');
  await host.page.click('#btn-start');

  // 5-4-2-1: the first five score
  await expect(host.page.locator('#options .opt .otext').first()).not.toHaveText('');
  const shown = await host.page.locator('#options .opt .otext').allTextContents();
  const picks = [0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3];
  for (const [i, p] of players.entries()) {
    const labels = p.page.locator('#options .opt .otext');
    await expect(labels.first()).not.toHaveText('');
    for (const t of await labels.allTextContents()) expect(names).toContain(t);   // four of the twelve players
    await p.page.click(`#options .opt[data-i="${picks[i]}"]`);
    await p.page.click('#btn-lock');
    if (i === 10) await expect(host.page.locator('#q-locked')).toHaveText('🔒 11 of 12 locked in');
  }
  const expected = Object.fromEntries(names.map((n, i) => [n, i < 5 ? 1 : 0]));
  for (const p of players) {
    await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', 'crowd');
    await expect(p.page.locator('#bars .bar-row[data-i="0"]')).toHaveAttribute('data-count', '5');
    await expect.poll(() => scoresOn(p.page)).toEqual(expected);
    // nothing spills sideways on a phone
    expect(await p.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  // fair draw: after three rounds all 12 players have been an option exactly once
  for (const r of [2, 3]) {
    if (r === 3) { await host.page.reload(); await expect(host.page.locator('#screen-results .score-row')).toHaveCount(12); } // survives a host refresh
    await host.page.click('#btn-next');
    await expect(host.page.locator('#q-round')).toHaveText(`Round ${r} of 20`);
    await expect(host.page.locator('#options .opt .otext').first()).not.toHaveText('');
    shown.push(...await host.page.locator('#options .opt .otext').allTextContents());
    for (const p of [host, guests[0]]) {
      await expect(p.page.locator('#q-round')).toHaveText(`Round ${r} of 20`);
      await expect(p.page.locator('#options .opt .otext').first()).not.toHaveText('');
      await p.page.click('#options .opt[data-i="0"]');
      await p.page.click('#btn-lock');
      await expect(p.page.locator('#btn-lock')).toHaveText('🔒 Locked in');
    }
    await host.page.click('#btn-force');
    await expect(host.page.locator('#screen-results')).toBeVisible();
  }
  expect([...shown].sort()).toEqual([...names].sort());
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-end-r');
  for (const p of players) await expect(p.page.locator('#f-scores li')).toHaveCount(12);
  await host.page.screenshot({ path: test.info().outputPath('final-12.png'), fullPage: true });
  expect(csp, 'CSP violations:\n' + csp.join('\n')).toEqual([]);
  for (const p of players) await p.context.close();
});

test('an invite link beats the room this phone was in before', async ({ browser }) => {
  const csp = [];
  const [hema, ravi, asha] = [await newPlayer(browser, 'Hema', csp), await newPlayer(browser, 'Ravi', csp), await newPlayer(browser, 'Asha', csp)];
  const create = async (p) => {
    await p.page.fill('#name', p.label);
    await p.page.uncheck('#use-pin');
    await p.page.click('#btn-create');
    await expect(p.page.locator('#screen-lobby')).toBeVisible();
    return (await p.page.locator('#lobby-code').textContent()).trim();
  };
  const admit = (p, name) => p.page.locator('#requests li', { hasText: name }).getByRole('button', { name: /Admit/ }).click();
  const oldCode = await create(hema);
  const newRoom = await create(ravi);

  // Asha is still a member of the old room
  await asha.page.goto(`/?room=${oldCode}`);
  await asha.page.fill('#name', 'Asha');
  await asha.page.click('#btn-join');
  await expect(asha.page.locator('#screen-wait')).toBeVisible();
  await admit(hema, 'Asha');
  await expect(asha.page.locator('#lobby-code')).toHaveText(oldCode);

  // the new link must lead to the new room, not back to the old one
  await asha.page.goto(`/?room=${newRoom}`);
  await expect(asha.page.locator('#screen-home')).toBeVisible();
  await expect(asha.page.locator('#join-code')).toHaveValue(newRoom);
  await env.withSecurityRulesDisabled((ctx) => ctx.database(DBURL).ref('limits').remove());
  await asha.page.click('#btn-join');
  await expect(asha.page.locator('#screen-wait')).toBeVisible();
  await asha.page.reload();                                        // a refresh keeps waiting for the new room
  await expect(asha.page.locator('#wait-code')).toHaveText(newRoom);
  await admit(ravi, 'Asha');
  await expect(asha.page.locator('#lobby-code')).toHaveText(newRoom);
  await asha.page.goto('/');                                       // without a link: back to the latest room
  await expect(asha.page.locator('#lobby-code')).toHaveText(newRoom);

  // waiting for a room typed by hand: a refresh must not go back to the code in the old link
  await asha.page.click('#btn-leave');
  await asha.page.goto(`/?room=${oldCode}`);
  await expect(asha.page.locator('#lobby-code')).toHaveText(oldCode);
  await asha.page.click('#btn-leave');
  await asha.page.goto(`/?room=${oldCode}`);
  await env.withSecurityRulesDisabled((ctx) => ctx.database(DBURL).ref('limits').remove());
  await asha.page.fill('#name', 'Asha');
  await asha.page.fill('#join-code', newRoom);
  await asha.page.click('#btn-join');
  await expect(asha.page.locator('#screen-wait')).toBeVisible();
  await asha.page.reload();
  await expect(asha.page.locator('#wait-code')).toHaveText(newRoom);
  expect(csp).toEqual([]);
  for (const p of [hema, ravi, asha]) await p.context.close();
});

async function room(browser, { timer = '0', names = ['Hema', 'Arun', 'Bela'] } = {}) {
  const ps = []; for (const n of names) ps.push(await newPlayer(browser, n, []));
  const h = ps[0];
  await h.page.fill('#name', names[0]); await h.page.uncheck('#use-pin'); await h.page.click('#btn-create');
  await expect(h.page.locator('#screen-lobby')).toBeVisible();
  const code = (await h.page.locator('#lobby-code').textContent()).trim();
  for (const p of ps.slice(1)) {
    await p.page.fill('#name', p.label); await p.page.fill('#join-code', code); await p.page.click('#btn-join');
    await expect(p.page.locator('#screen-wait')).toBeVisible({ timeout: 30000 });
    await h.page.locator('#requests li', { hasText: p.label }).getByRole('button', { name: /Admit/ }).click();
    await expect(p.page.locator('#screen-lobby')).toBeVisible();
  }
  await h.page.selectOption('#set-rounds', '5'); await h.page.selectOption('#set-timer', timer);
  await h.page.selectOption('#set-deck', 'opinion');
  await expect(ps[1].page.locator('#set-deck')).toHaveValue('opinion');
  await h.page.click('#btn-start');
  for (const p of ps) await expect(p.page.locator('#options .opt .otext').first()).not.toHaveText('');
  return { ps, code };
}
const lock = async (p, i) => { await p.page.click(`#options .opt[data-i="${i}"]`); await p.page.click('#btn-lock'); };

test('drops, second tabs and leaving never end a round early or keep a ghost seat', async ({ browser }) => {
  const { ps: [host, arun, bela], code } = await room(browser, { timer: '60' });
  const stays = async (p) => { await p.page.waitForTimeout(2500); await expect(p.page.locator('#screen-question')).toBeVisible(); };

  // an option tapped but not locked survives a trip to another app
  await arun.page.click('#options .opt[data-i="0"]');
  await arun.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await arun.page.waitForTimeout(1000);
  await expect(arun.page.locator('#options .opt[data-i="0"]')).toHaveClass(/selected/);

  // closing a second tab must not leave a connected player marked offline
  const belaUid = await uidOf(bela.page);
  const tab2 = await bela.context.newPage();
  await tab2.goto(`/?room=${code}`);
  await expect(tab2.locator('#screen-question')).toBeVisible();
  await tab2.waitForTimeout(1000);
  await tab2.close();
  await bela.page.waitForTimeout(1500);
  await expect.poll(async () => (await adminGet(`rooms/${code}/presence/${belaUid}`)).online).toBe(true);
  await arun.page.click('#btn-lock');
  await lock(host, 0);
  await stays(host);                                               // still waiting for Bela
  await lock(bela, 1);
  for (const p of [host, arun, bela]) await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', 'crowd');

  // Bela leaves mid-game: nobody waits for her
  await host.page.click('#btn-next');
  await expect(bela.page.locator('#q-round')).toHaveText('Round 2 of 5');
  await expect(host.page.locator('#btn-leave-q')).toBeHidden();
  bela.page.once('dialog', (d) => d.accept());
  await bela.page.click('#btn-leave-q');
  await expect(bela.page.locator('#screen-home')).toBeVisible();
  await lock(host, 0);
  await lock(arun, 0);
  await expect(host.page.locator('#screen-results')).toBeVisible();

  // Arun's app drops off: one pick from the host does not end the round
  await host.page.click('#btn-next');
  await expect(host.page.locator('#q-round')).toHaveText('Round 3 of 5');
  await arun.page.close();
  await host.page.waitForTimeout(1000);
  await lock(host, 0);
  await stays(host);
  arun.page = await arun.context.newPage();
  await arun.page.goto('/');
  await expect(arun.page.locator('#screen-question')).toBeVisible();

  // leaving from the final screen: scores stay, the seats are free in the next game
  host.page.once('dialog', (d) => d.accept());
  await host.page.click('#btn-end-q');
  await arun.page.click('#btn-leave2');
  await expect(arun.page.locator('#screen-home')).toBeVisible();
  await expect(host.page.locator('#f-scores li')).toHaveCount(3);
  await host.page.click('#btn-again');
  await expect(host.page.locator('#player-count')).toHaveText('(1/12)');
  for (const p of [host, arun, bela]) await p.context.close();
});

test('the round ends by itself when the host phone is asleep', async ({ browser }) => {
  const { ps: [host, arun, bela] } = await room(browser, { timer: '15' });
  await host.page.close();
  await lock(arun, 0);
  await lock(bela, 0);
  for (const p of [arun, bela]) {
    await expect(p.page.locator('#screen-results')).toBeVisible({ timeout: 25000 });
    await expect(p.page.locator('#r-outcome')).toHaveAttribute('data-reason', 'unanimous');
    await expect(p.page.locator('#btn-leave-r')).toBeVisible();
  }
  for (const p of [host, arun, bela]) await p.context.close();
});
