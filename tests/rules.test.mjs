// Security rules tests. Run inside the emulator: firebase emulators:exec --only auth,database "npm test"
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';

const TS = { '.sv': 'timestamp' };
const DAY = 86400000;
const BANK = {
  about: { a001: { q: 'Who is most likely to be late?' }, a002: { q: 'Who is most likely to sing?' } },
  opinion: {
    o001: { q: 'Best snack?', o: ['Samosa', 'Parle-G', 'Rusk', 'Pakora'] },
    o002: { q: 'Best city?', o: ['Mumbai', 'Delhi', 'Pune', 'Goa'] },
  },
  corporate: { c001: { q: 'Most passive-aggressive email line?', o: ['Per my last email', 'Just looping back', 'As discussed', 'Gentle reminder'] } },
  couple: { r001: { q: 'Most common couple fight topic?', o: ['Where to eat', 'Phone usage', 'Late replies', 'In-laws'] } },
  popfood: { f001: { q: 'Best 90s TV show?', o: ['Shaktimaan', 'Malgudi Days', 'Hum Paanch', 'Shararat'] } },
  genz: { z001: { q: 'Best café order?', o: ['Matcha', 'Iced latte', 'Hot chocolate', 'Just fries'] } },
};
const OPTS = BANK.opinion.o001.o;

let env;
const db = (uid) => (uid ? env.authenticatedContext(uid).database() : env.unauthenticatedContext().database());
const admin = (fn) => env.withSecurityRulesDisabled((ctx) => fn(ctx.database()));
const upd = (uid, u) => db(uid).ref().update(u);
const read = (uid, path) => db(uid).ref(path).once('value');
const readVal = async (path) => { let v; await admin(async (d) => { v = (await d.ref(path).once('value')).val(); }); return v; };

before(async () => {
  const [host, port] = (process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000').split(':');
  env = await initializeTestEnvironment({
    projectId: 'concur-b5008',
    database: { host, port: Number(port), rules: readFileSync(new URL('../database.rules.json', import.meta.url), 'utf8') },
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearDatabase();
  await admin((d) => d.ref('questionBank').set(BANK));
});

// ---------- fixtures ----------
function createPayload(uid, code, { pin = '1234', name = 'Host', extraMeta = {} } = {}) {
  const u = {
    [`rooms/${code}/meta`]: { hostUid: uid, createdAt: TS, hasPin: !!pin, status: 'lobby', deck: 'mixed', totalRounds: 10, timer: 20, ...extraMeta },
    [`rooms/${code}/slots/0`]: uid,
    [`rooms/${code}/players/${uid}`]: { name, joinedAt: TS },
    [`rooms/${code}/state`]: { phase: 'lobby', round: 0, game: 1 },
    [`roomIndex/${code}`]: TS,
    [`limits/${uid}/lastRoom`]: TS,
    [`hostOf/${uid}`]: code,
  };
  if (pin) u[`roomSecrets/${code}`] = { pin };
  return u;
}

async function seedRoom(code = 'ABCDE', o = {}) {
  const {
    members = ['host', 'p1', 'p2', 'p3'], hasPin = true, pin = '1234', status = 'lobby', phase = 'lobby',
    round = 0, game = 1, timer = 20, deadline, createdAt = Date.now(), requests = {}, banned = {}, lastRequestAt,
  } = o;
  await admin(async (d) => {
    const meta = { hostUid: members[0], createdAt, hasPin, status, deck: 'mixed', totalRounds: 10, timer };
    if (lastRequestAt) meta.lastRequestAt = lastRequestAt;
    const state = { phase, round, game };
    if (deadline !== undefined) state.deadline = deadline;
    const room = { meta, slots: {}, players: {}, state, requests, banned };
    members.forEach((u, i) => { room.slots[i] = u; room.players[u] = { name: u.toUpperCase(), joinedAt: createdAt }; });
    await d.ref(`rooms/${code}`).set(room);
    await d.ref(`roomIndex/${code}`).set(createdAt);
    if (hasPin) await d.ref(`roomSecrets/${code}`).set({ pin });
    await d.ref(`hostOf/${members[0]}`).set(code);
  });
}

// A room mid-question: round 1 of game 1, opinion question o001.
async function seedQuestion(code = 'ABCDE', o = {}) {
  const { deadline = Date.now() + 20000, timer = 20, picks = {}, phase = 'question' } = o;
  await seedRoom(code, { status: 'playing', phase, round: 1, game: 1, timer, deadline: timer ? deadline : undefined });
  await admin(async (d) => {
    await d.ref(`rooms/${code}/rounds/1_1/question`).set({ qid: 'o001', type: 'opinion', options: OPTS, at: Date.now() });
    for (const [u, opt] of Object.entries(picks)) {
      await d.ref(`rooms/${code}/rounds/1_1/picks/${u}`).set({ option: opt, at: Date.now() });
      await d.ref(`rooms/${code}/rounds/1_1/locked/${u}`).set(true);
    }
  });
}

const joinPayload = (uid, code, { name = 'Joiner', pin = '1234', extra = {} } = {}) => {
  const req = { name, at: TS, ...extra };
  if (pin !== null) req.pin = pin;
  return {
    [`rooms/${code}/requests/${uid}`]: req,
    [`rooms/${code}/meta/lastRequestAt`]: TS,
    [`limits/${uid}/lastJoin`]: TS,
  };
};
const pickPayload = (uid, option, rid = '1_1', code = 'ABCDE') => ({
  [`rooms/${code}/rounds/${rid}/picks/${uid}`]: { option, at: TS },
  [`rooms/${code}/rounds/${rid}/locked/${uid}`]: true,
});

// =====================================================================
// 1. Global
// =====================================================================
test('signed-out users can do nothing', async () => {
  await seedRoom();
  await assertFails(read(null, 'questionBank'));
  await assertFails(read(null, 'rooms/ABCDE/meta'));
  await assertFails(read(null, 'rooms/ABCDE/state'));
  await assertFails(upd(null, createPayload('x', 'FGHJK')));
  await assertFails(db(null).ref('roomIndex').orderByValue().limitToFirst(20).once('value'));
});

test('no listing of root, rooms/, roomSecrets/, limits/; roomIndex only via cleanup query', async () => {
  await seedRoom();
  await assertFails(read('host', '/'));
  await assertFails(read('host', 'rooms'));
  await assertFails(read('host', 'roomSecrets'));
  await assertFails(read('host', 'limits'));
  await assertFails(read('host', 'roomIndex'));
  await assertFails(db('host').ref('roomIndex').orderByValue().limitToFirst(50).once('value'));
  await assertSucceeds(db('u9').ref('roomIndex').orderByValue().limitToFirst(20).once('value'));
});

test('questionBank is readable when signed in but never writable', async () => {
  await assertSucceeds(read('u1', 'questionBank'));
  await assertFails(db('u1').ref('questionBank/about/a999').set({ q: 'hacked?' }));
  await assertFails(db('u1').ref('questionBank/opinion/o001/q').set('hacked?'));
  await assertFails(db('u1').ref('questionBank').remove());
});

test('unexpected top-level keys are rejected', async () => {
  await assertFails(db('u1').ref('hack').set(true));
  await assertFails(db('u1').ref('rooms/ABCDE/hack').set(true));
});

// =====================================================================
// 3. Room creation
// =====================================================================
test('happy path: create a room (with and without PIN)', async () => {
  await assertSucceeds(upd('h1', createPayload('h1', 'ABCDE')));
  assert.equal(await readVal('rooms/ABCDE/meta/hostUid'), 'h1');
  assert.equal(await readVal('hostOf/h1'), 'ABCDE');
  await assertSucceeds(upd('h2', createPayload('h2', 'FGHJK', { pin: null })));
  await assertSucceeds(read('h1', 'roomSecrets/ABCDE'));
});

test('room creation is denied for bad codes, existing rooms, wrong host or wrong fields', async () => {
  await assertFails(upd('h1', createPayload('h1', 'abcde')));
  await assertFails(upd('h1', createPayload('h1', 'ABCDI'))); // I not allowed
  await assertFails(upd('h1', createPayload('h1', 'ABCD')));
  const bad = createPayload('h1', 'ABCDE');
  bad['rooms/ABCDE/meta'] = { ...bad['rooms/ABCDE/meta'], hostUid: 'someoneElse' };
  await assertFails(upd('h1', bad));
  const bad2 = createPayload('h1', 'ABCDE');
  bad2['rooms/ABCDE/meta'] = { ...bad2['rooms/ABCDE/meta'], createdAt: Date.now() - 5000 };
  await assertFails(upd('h1', bad2));
  const bad3 = createPayload('h1', 'ABCDE');
  bad3['rooms/ABCDE/meta'] = { ...bad3['rooms/ABCDE/meta'], status: 'playing' };
  await assertFails(upd('h1', bad3));
  const bad4 = createPayload('h1', 'ABCDE');
  delete bad4['limits/h1/lastRoom'];
  await assertFails(upd('h1', bad4));
  const bad5 = createPayload('h1', 'ABCDE');
  bad5['rooms/ABCDE/slots/0'] = 'other';
  await assertFails(upd('h1', bad5));
  // hasPin true but no PIN stored
  const bad6 = createPayload('h1', 'ABCDE');
  delete bad6['roomSecrets/ABCDE'];
  await assertFails(upd('h1', bad6));
  // extra field in meta
  await assertFails(upd('h1', createPayload('h1', 'ABCDE', { extraMeta: { evil: true } })));
  // taking over an existing room
  await seedRoom('KMNPQ');
  await assertFails(upd('h1', createPayload('h1', 'KMNPQ')));
});

test('a second room from the same uid within 120 s is denied', async () => {
  await assertSucceeds(upd('h1', createPayload('h1', 'ABCDE')));
  await assertFails(upd('h1', createPayload('h1', 'FGHJK')));
});

test('one open room per host: denied while the first is open (even after 120 s), allowed after closing or expiry', async () => {
  await assertSucceeds(upd('h1', createPayload('h1', 'ABCDE')));
  await admin((d) => d.ref('limits/h1/lastRoom').set(Date.now() - 121000));
  await assertFails(upd('h1', createPayload('h1', 'FGHJK')));
  // creating without claiming hostOf, or pointing hostOf elsewhere, is denied
  const noLock = createPayload('h1', 'FGHJK');
  delete noLock['hostOf/h1'];
  await assertFails(upd('h1', noLock));
  await assertFails(upd('h2', { ...createPayload('h2', 'KMNPQ'), 'hostOf/h2': 'ABCDE' }));
  // host closes the room -> allowed again
  await assertSucceeds(upd('h1', { 'rooms/ABCDE': null, 'roomIndex/ABCDE': null, 'roomSecrets/ABCDE': null, 'hostOf/h1': null }));
  assert.equal(await readVal('rooms/ABCDE'), null);
  await assertSucceeds(upd('h1', createPayload('h1', 'FGHJK')));
  // expired room -> a new one may replace it
  await admin(async (d) => { await d.ref('rooms/FGHJK/meta/createdAt').set(Date.now() - DAY - 1000); await d.ref('limits/h1/lastRoom').set(Date.now() - 121000); });
  await assertSucceeds(upd('h1', createPayload('h1', 'RSTUV')));
});

test('closing a room: only the host, only with hostOf cleared; others cannot touch hostOf', async () => {
  await assertSucceeds(upd('h1', createPayload('h1', 'ABCDE')));
  await admin((d) => d.ref('rooms/ABCDE/slots/1').set('p1'));
  await assertFails(upd('p1', { 'rooms/ABCDE': null, 'hostOf/h1': null }));
  await assertFails(upd('h1', { 'rooms/ABCDE': null })); // must clear hostOf too
  await assertFails(upd('h1', { 'hostOf/h1': null }));   // can't drop the lock while the room is open
  await assertFails(upd('p1', { 'hostOf/h1': 'FGHJK' }));
  await assertFails(read('p1', 'hostOf/h1'));
  await assertSucceeds(read('h1', 'hostOf/h1'));
  await assertSucceeds(upd('h1', { 'rooms/ABCDE': null, 'roomIndex/ABCDE': null, 'roomSecrets/ABCDE': null, 'hostOf/h1': null }));
});

test('admin lock: with config/creationLocked nobody can create a room; config is read-only for clients', async () => {
  await admin((d) => d.ref('config/creationLocked').set(true));
  await assertSucceeds(read('h1', 'config/creationLocked'));
  await assertFails(read('h1', 'config'));
  await assertFails(upd('h1', createPayload('h1', 'ABCDE')));
  await assertFails(db('h1').ref('config/creationLocked').set(false));
  await assertFails(db('h1').ref('config/creationLocked').remove());
  await assertFails(read(null, 'config/creationLocked'));
  await admin((d) => d.ref('config/creationLocked').remove());
  await assertSucceeds(upd('h1', createPayload('h1', 'ABCDE')));
});

test('limits cannot be deleted, back-dated or read by others', async () => {
  await assertSucceeds(upd('h1', createPayload('h1', 'ABCDE')));
  await assertFails(db('h1').ref('limits/h1/lastRoom').remove());
  await assertFails(db('h1').ref('limits/h1').remove());
  await assertFails(db('h1').ref('limits/h1/lastRoom').set(1));
  await assertFails(read('u2', 'limits/h1'));
  await assertSucceeds(read('h1', 'limits/h1'));
});

// =====================================================================
// 4. Join requests
// =====================================================================
test('happy path: join request with PIN, and without PIN in an open room', async () => {
  await seedRoom('ABCDE', { members: ['host'] });
  await assertSucceeds(upd('j1', joinPayload('j1', 'ABCDE')));
  await assertSucceeds(read('j1', 'rooms/ABCDE/requests/j1'));
  await seedRoom('FGHJK', { members: ['host2'], hasPin: false });
  await assertSucceeds(upd('j2', joinPayload('j2', 'FGHJK', { pin: null })));
});

test('join requests: wrong PIN, missing PIN, banned, game started, bad names are denied', async () => {
  await seedRoom('ABCDE', { members: ['host'], banned: { evil: true } });
  await assertFails(upd('j1', joinPayload('j1', 'ABCDE', { pin: '0000' })));
  await assertFails(upd('j2', joinPayload('j2', 'ABCDE', { pin: null })));
  await assertFails(upd('evil', joinPayload('evil', 'ABCDE')));
  await assertFails(upd('j3', joinPayload('j3', 'ABCDE', { name: 'x'.repeat(21) })));
  await assertFails(upd('j4', joinPayload('j4', 'ABCDE', { name: '<script>' })));
  await assertFails(upd('j5', joinPayload('j5', 'ABCDE', { name: '' })));
  for (const bad of ['a<b', 'x>y', 'Hi"there', "it's", 'a/b', 'semi;colon', '😀', 'tab\tname', 'a=b', '9:00', 'A&B']) {
    await assertFails(upd('jx', joinPayload('jx', 'ABCDE', { name: bad })));
  }
  await assertFails(upd('j6', joinPayload('j6', 'ABCDE', { extra: { admin: true } })));
  await seedRoom('FGHJK', { members: ['host'], status: 'playing', phase: 'question', round: 1 });
  await assertFails(upd('j7', joinPayload('j7', 'FGHJK')));
  // a 20-character name and Devanagari are fine
  await assertSucceeds(upd('j8', joinPayload('j8', 'ABCDE', { name: 'Abcdefghij klmnopq_.' })));
  await admin((d) => d.ref('rooms/ABCDE/meta/lastRequestAt').set(Date.now() - 4000));
  await assertSucceeds(upd('j9', joinPayload('j9', 'ABCDE', { name: 'प्रिया' })));
});

test('members cannot request to join their own room; one request per user per room', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'] });
  await assertFails(upd('p1', joinPayload('p1', 'ABCDE')));
  await assertSucceeds(upd('j1', joinPayload('j1', 'ABCDE')));
  await admin(async (d) => { await d.ref('limits/j1/lastJoin').set(Date.now() - 11000); await d.ref('rooms/ABCDE/meta/lastRequestAt').set(Date.now() - 4000); });
  await assertFails(upd('j1', joinPayload('j1', 'ABCDE', { name: 'Again' })));
});

test('rate limit: a second join request within 10 s is denied', async () => {
  await seedRoom('ABCDE', { members: ['host'] });
  await seedRoom('FGHJK', { members: ['host2'] });
  await assertSucceeds(upd('j1', joinPayload('j1', 'ABCDE')));
  await assertFails(upd('j1', joinPayload('j1', 'FGHJK')));
  await admin((d) => d.ref('limits/j1/lastJoin').set(Date.now() - 10500));
  await assertSucceeds(upd('j1', joinPayload('j1', 'FGHJK')));
});

test('rate limit: requests to one room less than 3 s apart are denied', async () => {
  await seedRoom('ABCDE', { members: ['host'] });
  await assertSucceeds(upd('j1', joinPayload('j1', 'ABCDE')));
  await assertFails(upd('j2', joinPayload('j2', 'ABCDE')));
  await admin((d) => d.ref('rooms/ABCDE/meta/lastRequestAt').set(Date.now() - 3500));
  await assertSucceeds(upd('j2', joinPayload('j2', 'ABCDE')));
});

test('requesters may set ONLY lastRequestAt, only to now, only with their own new request', async () => {
  await seedRoom('ABCDE', { members: ['host'] });
  await assertFails(db('j1').ref('rooms/ABCDE/meta/lastRequestAt').set(TS));
  await assertFails(upd('j1', { ...joinPayload('j1', 'ABCDE'), 'rooms/ABCDE/meta/status': 'lobby' }));
  await assertFails(upd('j1', { ...joinPayload('j1', 'ABCDE'), 'rooms/ABCDE/meta/lastRequestAt': Date.now() + 99999 }));
  await assertFails(upd('j1', { [`rooms/ABCDE/requests/j1`]: { name: 'A', at: TS, pin: '1234' }, [`limits/j1/lastJoin`]: TS }));
  await assertFails(upd('j1', { [`rooms/ABCDE/requests/j1`]: { name: 'A', at: TS, pin: '1234' }, 'rooms/ABCDE/meta/lastRequestAt': TS }));
});

// =====================================================================
// 2. Membership / privacy for pending players
// =====================================================================
test('a pending (non-member) player can only read their own request and ban entry', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'], requests: { j1: { name: 'J1', at: 1 }, j2: { name: 'J2', at: 1 } } });
  await admin((d) => d.ref('rooms/ABCDE/rounds/1_1/question').set({ qid: 'o001', type: 'opinion', options: OPTS, at: 1 }));
  await assertSucceeds(read('j1', 'rooms/ABCDE/requests/j1'));
  await assertSucceeds(read('j1', 'rooms/ABCDE/banned/j1'));
  for (const p of ['meta', 'slots', 'players', 'presence', 'state', 'used', 'rounds', 'rounds/1_1/question', 'rounds/1_1/locked', 'rounds/1_1/picks', 'requests', 'requests/j2', 'banned/j2']) {
    await assertFails(read('j1', `rooms/ABCDE/${p}`));
  }
  await assertFails(read('j1', 'roomSecrets/ABCDE'));
  await assertFails(read('p1', 'roomSecrets/ABCDE'));
  await assertFails(read('p1', 'rooms/ABCDE/requests'));
  await assertSucceeds(read('host', 'roomSecrets/ABCDE'));
  await assertSucceeds(read('host', 'rooms/ABCDE/requests'));
  for (const p of ['meta', 'slots', 'players', 'presence', 'state', 'rounds/1_1/question', 'rounds/1_1/locked']) {
    await assertSucceeds(read('p1', `rooms/ABCDE/${p}`));
  }
});

// =====================================================================
// 5/6. Admit, reject, ban, remove
// =====================================================================
const admitPayload = (uid, slot, name = 'J1', code = 'ABCDE') => ({
  [`rooms/${code}/slots/${slot}`]: uid,
  [`rooms/${code}/players/${uid}`]: { name, joinedAt: TS },
  [`rooms/${code}/requests/${uid}`]: null,
});

test('happy path: host admits, rejects and bans', async () => {
  await seedRoom('ABCDE', { members: ['host'], requests: { j1: { name: 'J1', at: 1 }, j2: { name: 'J2', at: 1 }, j3: { name: 'J3', at: 1 } } });
  await assertSucceeds(upd('host', admitPayload('j1', 1)));
  assert.equal(await readVal('rooms/ABCDE/slots/1'), 'j1');
  await assertSucceeds(upd('host', { 'rooms/ABCDE/requests/j2': null }));
  await assertSucceeds(upd('host', { 'rooms/ABCDE/requests/j3': null, 'rooms/ABCDE/banned/j3': true }));
  assert.equal(await readVal('rooms/ABCDE/banned/j3'), true);
  // the admitted player can now read the room
  await assertSucceeds(read('j1', 'rooms/ABCDE/state'));
});

test('admitting is denied without a pending request, with a wrong name, into slot 0/12, or into a filled slot', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'], requests: { j1: { name: 'J1', at: 1 } } });
  await assertFails(upd('host', admitPayload('nobody', 2, 'X')));
  await assertFails(upd('host', admitPayload('j1', 2, 'Renamed')));
  await assertFails(upd('host', admitPayload('j1', 0)));
  for (const s of [12, 13, 99, '01', '1x']) await assertFails(upd('host', admitPayload('j1', s)));
  await assertFails(upd('host', admitPayload('j1', 1))); // slot 1 holds p1
  await assertFails(upd('host', { 'rooms/ABCDE/slots/2': 'j1', 'rooms/ABCDE/slots/3': 'j1', 'rooms/ABCDE/players/j1': { name: 'J1', joinedAt: TS }, 'rooms/ABCDE/requests/j1': null }));
  // without deleting the request in the same update
  await assertFails(upd('host', { 'rooms/ABCDE/slots/2': 'j1', 'rooms/ABCDE/players/j1': { name: 'J1', joinedAt: TS } }));
});

const TWELVE = ['host', ...Array.from({ length: 11 }, (_, i) => `p${i + 1}`)];

test('the host can fill all 12 seats one by one; nobody can hold two', async () => {
  const requests = Object.fromEntries(TWELVE.slice(1).map((u) => [u, { name: u.toUpperCase(), at: 1 }]));
  await seedRoom('ABCDE', { members: ['host'], requests });
  for (let s = 1; s <= 11; s++) await assertSucceeds(upd('host', admitPayload(`p${s}`, s, `P${s}`)));
  assert.deepEqual(Object.values(await readVal('rooms/ABCDE/slots')), TWELVE);
  await assertSucceeds(read('p11', 'rooms/ABCDE/state'));
  // p1 (seat 1) cannot also take seat 11
  await seedRoom('FGHJK', { members: ['host', 'p1'], requests: { p1: { name: 'P1', at: 1 } } });
  await assertFails(upd('host', admitPayload('p1', 11, 'P1', 'FGHJK')));
});

test('a 13th player is impossible', async () => {
  await seedRoom('ABCDE', { members: TWELVE, requests: { j13: { name: 'J13', at: 1 } } });
  await assertFails(upd('host', admitPayload('j13', 12)));
  await assertFails(upd('host', admitPayload('j13', 11)));
  await assertFails(db('host').ref('rooms/ABCDE/slots/12').set('j13'));
  await assertFails(db('host').ref('rooms/ABCDE/slots/x').set('j13'));
});

test('the 12th player has full player rights: pick, double down, be an option, leave, be removed', async () => {
  await seedRoom('ABCDE', { members: TWELVE, timer: 0 });
  await assertSucceeds(upd('host', { 'rooms/ABCDE/meta/status': 'playing', 'rooms/ABCDE/state': st('question', 1),
    'rooms/ABCDE/rounds/1_1/question': { qid: 'a001', type: 'about', options: ['p11', 'p4', 'host', 'p10'], at: TS } }));
  await assertSucceeds(upd('p11', { 'rooms/ABCDE/rounds/1_1/double': 'p11', 'rooms/ABCDE/doubles/1/p11': '1_1' }));
  await assertSucceeds(upd('p11', pickPayload('p11', 2)));
  await assertFails(read('p11', 'rooms/ABCDE/rounds/1_1/picks'));
  await assertFails(upd('p12', pickPayload('p12', 2)));
  await seedRoom('FGHJK', { members: TWELVE });
  await assertSucceeds(upd('p11', leavePayload('p11', 11, 'FGHJK')));
  await assertSucceeds(upd('host', { 'rooms/FGHJK/slots/10': null, 'rooms/FGHJK/players/p10': null }));
});

test('non-hosts cannot admit, ban, write meta/state/question; players cannot write their own slot', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'], requests: { j1: { name: 'J1', at: 1 } } });
  await assertFails(upd('p1', admitPayload('j1', 2)));
  await assertFails(upd('p1', { 'rooms/ABCDE/requests/j1': null, 'rooms/ABCDE/banned/j1': true }));
  await assertFails(db('p1').ref('rooms/ABCDE/banned/j1').set(true));
  await assertFails(db('p1').ref('rooms/ABCDE/requests/j1').remove());
  await assertFails(db('p1').ref('rooms/ABCDE/meta/totalRounds').set(5));
  await assertFails(db('p1').ref('rooms/ABCDE/meta/hostUid').set('p1'));
  await assertFails(db('p1').ref('rooms/ABCDE/state').set({ phase: 'results', round: 0, game: 1 }));
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_0/question').set({ qid: 'o001', type: 'opinion', options: OPTS, at: TS }));
  await assertFails(db('j1').ref('rooms/ABCDE/slots/2').set('j1'));
  await assertFails(upd('j1', { 'rooms/ABCDE/slots/2': 'j1', 'rooms/ABCDE/players/j1': { name: 'J1', joinedAt: TS }, 'rooms/ABCDE/requests/j1': null }));
  await assertFails(db('p1').ref('rooms/ABCDE/slots/1').set('p9'));
  await assertFails(db('p1').ref('rooms/ABCDE/slots/1').remove());
  await assertFails(db('p1').ref('rooms/ABCDE/players/p1/name').set('Boss'));
});

test('host meta updates: allowed for settings, denied for hostUid/createdAt/hasPin/bad values', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'] });
  await assertSucceeds(db('host').ref('rooms/ABCDE/meta/totalRounds').set(5));
  await assertSucceeds(db('host').ref('rooms/ABCDE/meta/deck').set('about'));
  await assertSucceeds(db('host').ref('rooms/ABCDE/meta/timer').set(0));
  await assertSucceeds(db('host').ref('rooms/ABCDE/meta/totalRounds').set(20));
  await assertFails(db('host').ref('rooms/ABCDE/meta/totalRounds').set(25));
  await assertFails(db('host').ref('rooms/ABCDE/meta/totalRounds').set(99));
  await assertFails(db('host').ref('rooms/ABCDE/meta/deck').set('spicy'));
  for (const d of ['corporate', 'couple', 'popfood', 'genz', 'mixed', 'opinion']) await assertSucceeds(db('host').ref('rooms/ABCDE/meta/deck').set(d));
  for (const t of [15, 20, 30, 45, 60, 0]) await assertSucceeds(db('host').ref('rooms/ABCDE/meta/timer').set(t));
  for (const t of [10, 25, 90, '30']) await assertFails(db('host').ref('rooms/ABCDE/meta/timer').set(t));
  await assertFails(db('host').ref('rooms/ABCDE/meta/hostUid').set('p1'));
  await assertFails(db('host').ref('rooms/ABCDE/meta/createdAt').set(Date.now()));
  await assertFails(db('host').ref('rooms/ABCDE/meta/hasPin').set(false));
  await assertFails(db('host').ref('rooms/ABCDE/meta/evil').set(1));
});

test('host can free a seat without banning (they may ask again), or remove + ban', async () => {
  await seedRoom('FGHJK', { members: ['host', 'p1', 'p2'], hasPin: false });
  await assertFails(upd('host', { 'rooms/FGHJK/slots/1': null }));                 // players entry must go too
  await assertFails(upd('p2', { 'rooms/FGHJK/slots/1': null, 'rooms/FGHJK/players/p1': null })); // only the host
  await assertSucceeds(upd('host', { 'rooms/FGHJK/slots/1': null, 'rooms/FGHJK/players/p1': null }));
  assert.equal(await readVal('rooms/FGHJK/banned/p1'), null);
  await assertFails(read('p1', 'rooms/FGHJK/state'));                              // no longer a member
  await assertSucceeds(upd('p1', joinPayload('p1', 'FGHJK', { pin: null })));               // but may ask again
});

test('removing a player with a ban clears their seat; banned users can never re-request', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'] });
  await assertSucceeds(upd('host', { 'rooms/ABCDE/slots/1': null, 'rooms/ABCDE/players/p1': null, 'rooms/ABCDE/banned/p1': true }));
  await assertFails(read('p1', 'rooms/ABCDE/state'));
  await assertFails(upd('p1', joinPayload('p1', 'ABCDE')));
  // the ban list only grows
  await assertFails(db('host').ref('rooms/ABCDE/banned/p1').remove());
  await assertFails(db('host').ref('rooms/ABCDE/banned/p1').set(false));
  // the host cannot remove themselves (slot 0)
  await assertFails(upd('host', { 'rooms/ABCDE/slots/0': null, 'rooms/ABCDE/players/host': null, 'rooms/ABCDE/banned/host': true }));
});

test('players cannot be removed once the game has started', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'], status: 'playing', phase: 'question', round: 1 });
  await assertFails(upd('host', { 'rooms/ABCDE/slots/1': null, 'rooms/ABCDE/players/p1': null, 'rooms/ABCDE/banned/p1': true }));
});

// =====================================================================
// 8. Questions
// =====================================================================
const qPayload = (q, round = 1, extra = {}) => ({
  'rooms/ABCDE/state': { phase: 'question', round, game: 1, deadline: Date.now() + 20000 },
  [`rooms/ABCDE/rounds/1_${round}/question`]: { at: TS, ...q },
  ...extra,
});

test('happy path: host writes opinion and about questions from the bank', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'], status: 'playing' });
  await assertSucceeds(upd('host', qPayload({ qid: 'o001', type: 'opinion', options: [OPTS[2], OPTS[0], OPTS[3], OPTS[1]] }, 1, { 'rooms/ABCDE/used/o001': true })));
  await assertSucceeds(db('host').ref('rooms/ABCDE/state/phase').set('results'));
  await assertSucceeds(upd('host', qPayload({ qid: 'a001', type: 'about', options: ['p2', 'NOBODY', 'host', 'p1'] }, 2)));
});

test('questions: unknown qid, made-up options, wrong type, duplicates, wrong round or rewrites are denied', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'], status: 'playing' });
  await assertFails(upd('host', qPayload({ qid: 'o999', type: 'opinion', options: OPTS })));
  await assertFails(upd('host', qPayload({ qid: 'o001', type: 'opinion', options: ['Samosa', 'Parle-G', 'Rusk', 'Vote for me'] })));
  await assertFails(upd('host', qPayload({ qid: 'o001', type: 'opinion', options: ['Samosa', 'Samosa', 'Rusk', 'Pakora'] })));
  await assertFails(upd('host', qPayload({ qid: 'o001', type: 'opinion', options: OPTS.slice(0, 3) })));
  await assertFails(upd('host', qPayload({ qid: 'o001', type: 'about', options: OPTS })));
  await assertFails(upd('host', qPayload({ qid: 'a001', type: 'about', options: ['p2', 'NOBODY', 'host', 'stranger'] })));
  await assertFails(upd('host', qPayload({ qid: 'a001', type: 'about', options: ['p2', 'NOBODY', 'host', 'p1'], extra: 1 })));
  await assertFails(upd('host', qPayload({ qid: 'o001', type: 'opinion', options: OPTS, at: Date.now() - 10000 })));
  // question for a round that is not the one being set in state
  await assertFails(upd('host', { 'rooms/ABCDE/rounds/1_5/question': { qid: 'o001', type: 'opinion', options: OPTS, at: TS } }));
  // rewriting after creation
  await assertSucceeds(upd('host', qPayload({ qid: 'o001', type: 'opinion', options: OPTS })));
  // (a DIFFERENT bank question is "Skip question", see below; it is never possible while picks exist)
  await assertFails(db('host').ref('rooms/ABCDE/rounds/1_1/question').set({ qid: 'o001', type: 'opinion', options: [...OPTS].reverse(), at: TS }));
  await assertFails(db('host').ref('rooms/ABCDE/rounds/1_1/question').set({ qid: 'o002', type: 'opinion', options: OPTS, at: TS }));
  await assertFails(db('host').ref('rooms/ABCDE/rounds/1_1/question/options/0').set('Rusk'));
  await assertFails(db('host').ref('rooms/ABCDE/rounds/1_1/question').remove());
});

// =====================================================================
// 9/10. Picks
// =====================================================================
test('happy path: a member locks in once during the question phase', async () => {
  await seedQuestion();
  await assertSucceeds(upd('p1', pickPayload('p1', 2)));
  await assertSucceeds(upd('host', pickPayload('host', 0)));
  await assertSucceeds(read('p1', 'rooms/ABCDE/rounds/1_1/picks/p1'));
  await assertSucceeds(read('p2', 'rooms/ABCDE/rounds/1_1/locked'));
});

test('picks must be integers 0..3', async () => {
  await seedQuestion();
  await assertFails(upd('p1', pickPayload('p1', 4)));
  await assertFails(upd('p1', pickPayload('p1', -1)));
  await assertFails(upd('p1', pickPayload('p1', 'A')));
  await assertFails(upd('p1', pickPayload('p1', 1.5)));
  await assertFails(upd('p1', pickPayload('p1', true)));
  await assertFails(upd('p1', { 'rooms/ABCDE/rounds/1_1/picks/p1': { option: 1, at: TS, extra: 1 }, 'rooms/ABCDE/rounds/1_1/locked/p1': true }));
  await assertFails(upd('p1', { 'rooms/ABCDE/rounds/1_1/picks/p1': { option: 1, at: Date.now() - 5000 }, 'rooms/ABCDE/rounds/1_1/locked/p1': true }));
});

test('a pick is a single permanent write: no second pick, no change, pick+lock together only', async () => {
  await seedQuestion();
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/picks/p1').set({ option: 1, at: TS }));
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/locked/p1').set(true));
  await assertSucceeds(upd('p1', pickPayload('p1', 1)));
  await assertFails(upd('p1', pickPayload('p1', 2)));
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/picks/p1/option').set(2));
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/picks/p1').remove());
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/locked/p1').remove());
  assert.equal(await readVal('rooms/ABCDE/rounds/1_1/picks/p1/option'), 1);
});

test('picks: not for another uid, not by non-members, not outside question, not for past rounds, not after the deadline', async () => {
  await seedQuestion();
  await assertFails(upd('p1', pickPayload('p2', 1)));
  await assertFails(upd('host', pickPayload('p2', 1)));
  await assertFails(upd('stranger', pickPayload('stranger', 1)));
  await assertFails(upd('p1', pickPayload('p1', 1, '1_0')));
  await assertFails(upd('p1', pickPayload('p1', 1, '1_2')));
  await admin((d) => d.ref('rooms/ABCDE/state/phase').set('results'));
  await assertFails(upd('p1', pickPayload('p1', 1)));
  // past round: state moved on to round 2
  await admin((d) => d.ref('rooms/ABCDE/state').set({ phase: 'question', round: 2, game: 1, deadline: Date.now() + 20000 }));
  await admin((d) => d.ref('rooms/ABCDE/rounds/1_2/question').set({ qid: 'o002', type: 'opinion', options: BANK.opinion.o002.o, at: Date.now() }));
  await assertFails(upd('p2', pickPayload('p2', 1, '1_1')));
  await assertSucceeds(upd('p2', pickPayload('p2', 1, '1_2')));
  // after the deadline (+2 s grace)
  await admin((d) => d.ref('rooms/ABCDE/state/deadline').set(Date.now() - 2500));
  await assertFails(upd('p3', pickPayload('p3', 1, '1_2')));
  await admin((d) => d.ref('rooms/ABCDE/state/deadline').set(Date.now() - 1000));
  await assertSucceeds(upd('p3', pickPayload('p3', 1, '1_2')));
});

test('with the timer off there is no deadline check', async () => {
  await seedQuestion('ABCDE', { timer: 0 });
  await assertSucceeds(upd('p1', pickPayload('p1', 1)));
});

test("other players' picks are hidden during question, even from the host; visible in results/final and for past rounds", async () => {
  await seedQuestion('ABCDE', { picks: { p1: 1, p2: 1 } });
  for (const who of ['host', 'p2', 'p3']) {
    await assertFails(read(who, 'rooms/ABCDE/rounds/1_1/picks/p1'));
    await assertFails(read(who, 'rooms/ABCDE/rounds/1_1/picks'));
  }
  await assertFails(read('host', 'rooms/ABCDE/rounds'));
  await assertFails(read('host', 'rooms/ABCDE/rounds/1_1'));
  await assertSucceeds(read('p1', 'rooms/ABCDE/rounds/1_1/picks/p1'));
  await admin((d) => d.ref('rooms/ABCDE/state/phase').set('results'));
  await assertSucceeds(read('host', 'rooms/ABCDE/rounds/1_1/picks'));
  await assertSucceeds(read('p3', 'rooms/ABCDE/rounds/1_1/picks/p1'));
  await assertFails(read('stranger', 'rooms/ABCDE/rounds/1_1/picks'));
  await admin((d) => d.ref('rooms/ABCDE/state/phase').set('final'));
  await assertSucceeds(read('p2', 'rooms/ABCDE/rounds/1_1/picks'));
  await admin((d) => d.ref('rooms/ABCDE/state').set({ phase: 'question', round: 2, game: 1, deadline: Date.now() + 20000 }));
  await assertSucceeds(read('p2', 'rooms/ABCDE/rounds/1_1/picks'));
  await assertFails(read('p2', 'rooms/ABCDE/rounds/1_2/picks'));
});

// =====================================================================
// 7. State
// =====================================================================
test('state: host-only, validated', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'], status: 'playing', phase: 'results', round: 1 });
  await assertFails(db('host').ref('rooms/ABCDE/state/phase').set('hacked'));
  await assertFails(db('host').ref('rooms/ABCDE/state/round').set(11));
  await assertFails(db('host').ref('rooms/ABCDE/state/round').set(1.5));
  await assertFails(db('host').ref('rooms/ABCDE/state/evil').set(1));
  await assertFails(db('p1').ref('rooms/ABCDE/state/phase').set('lobby'));
  await assertSucceeds(upd('host', { 'rooms/ABCDE/state/phase': 'final', 'rooms/ABCDE/meta/status': 'ended' }));
  await assertSucceeds(upd('host', { 'rooms/ABCDE/state': { phase: 'lobby', round: 0, game: 2 }, 'rooms/ABCDE/meta/status': 'lobby' }));
  await assertFails(db('host').ref('rooms/ABCDE/used/zzz').set(true));
  await assertFails(db('p1').ref('rooms/ABCDE/used/o001').set(true));
  await assertSucceeds(db('host').ref('rooms/ABCDE/used/o001').set(true));
});

// =====================================================================
// 11. Presence
// =====================================================================
test('presence: members write only their own entry, lastSeen must be now; onDisconnect works', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'] });
  await assertSucceeds(db('p1').ref('rooms/ABCDE/presence/p1').set({ online: true, lastSeen: TS }));
  await assertFails(db('p1').ref('rooms/ABCDE/presence/host').set({ online: false, lastSeen: TS }));
  await assertFails(db('p1').ref('rooms/ABCDE/presence/p1').set({ online: true, lastSeen: 1 }));
  await assertFails(db('p1').ref('rooms/ABCDE/presence/p1').set({ online: 'yes', lastSeen: TS }));
  await assertFails(db('p1').ref('rooms/ABCDE/presence/p1').set({ online: true, lastSeen: TS, x: 1 }));
  await assertFails(db('stranger').ref('rooms/ABCDE/presence/stranger').set({ online: true, lastSeen: TS }));
  const d = db('host');
  await assertSucceeds(d.ref('rooms/ABCDE/presence/host').onDisconnect().set({ online: false, lastSeen: TS }));
  await assertSucceeds(d.ref('rooms/ABCDE/presence/host').set({ online: true, lastSeen: TS }));
  d.goOffline();
  let v;
  for (let i = 0; i < 30; i++) { v = await readVal('rooms/ABCDE/presence/host'); if (v && v.online === false) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(v.online, false);
  d.goOnline();
});

// =====================================================================
// 12. Expiry
// =====================================================================
test('rooms older than 24 h are unreadable and anyone may delete them (room, index, PIN)', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'], createdAt: Date.now() - DAY - 60000 });
  await assertFails(read('host', 'rooms/ABCDE/meta'));
  await assertFails(read('p1', 'rooms/ABCDE/state'));
  await assertFails(read('host', 'roomSecrets/ABCDE'));
  await assertSucceeds(db('randomUser').ref('roomIndex').orderByValue().limitToFirst(20).once('value'));
  await assertSucceeds(upd('randomUser', { 'rooms/ABCDE': null, 'roomIndex/ABCDE': null, 'roomSecrets/ABCDE': null }));
  assert.equal(await readVal('rooms/ABCDE'), null);
  assert.equal(await readVal('roomSecrets/ABCDE'), null);
});

test('fresh rooms cannot be deleted by others, nor by the host without clearing hostOf', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'] });
  await assertFails(upd('randomUser', { 'rooms/ABCDE': null }));
  await assertFails(upd('host', { 'rooms/ABCDE': null }));
  await assertFails(upd('randomUser', { 'roomIndex/ABCDE': null }));
  await assertFails(upd('randomUser', { 'roomSecrets/ABCDE': null }));
  await assertFails(db('randomUser').ref('roomIndex/ABCDE').set(Date.now()));
});

// =====================================================================
// State machine: legal transitions only (host controls WHEN, never WHAT)
// =====================================================================
const st = (phase, round, game = 1, extra = {}) => ({ phase, round, game, ...extra });
const seedResults = async () => {
  await seedRoom('ABCDE', { status: 'playing', phase: 'results', round: 1, timer: 0 });
  await admin(async (d) => {
    await d.ref('rooms/ABCDE/rounds/1_1/question').set({ qid: 'o001', type: 'opinion', options: OPTS, at: Date.now() });
    for (const u of ['p1', 'p2', 'p3']) {
      await d.ref(`rooms/ABCDE/rounds/1_1/picks/${u}`).set({ option: u === 'p3' ? 0 : 2, at: Date.now() });
      await d.ref(`rooms/ABCDE/rounds/1_1/locked/${u}`).set(true);
    }
  });
};

test('ATTACK: host cannot rewind results -> question to pick after seeing everyone', async () => {
  await seedResults();
  await assertSucceeds(read('host', 'rooms/ABCDE/rounds/1_1/picks')); // host can see picks in results
  await assertFails(db('host').ref('rooms/ABCDE/state/phase').set('question'));
  await assertFails(db('host').ref('rooms/ABCDE/state').set(st('question', 1)));
  await assertFails(upd('host', { 'rooms/ABCDE/state': st('lobby', 0, 1), 'rooms/ABCDE/meta/status': 'lobby' }));
  await assertFails(upd('host', pickPayload('host', 2)));
  assert.equal(await readVal('rooms/ABCDE/rounds/1_1/picks/host'), null);
});

test('ATTACK: host cannot replay earlier rounds or games', async () => {
  await seedRoom('ABCDE', { status: 'playing', phase: 'results', round: 3, game: 2, timer: 0 });
  await assertFails(db('host').ref('rooms/ABCDE/state').set(st('question', 2, 2)));  // earlier round
  await assertFails(db('host').ref('rooms/ABCDE/state').set(st('question', 3, 2)));  // same round
  await assertFails(db('host').ref('rooms/ABCDE/state').set(st('question', 5, 2)));  // skip ahead
  await assertFails(db('host').ref('rooms/ABCDE/state').set(st('question', 4, 1)));  // older game
  await assertFails(db('host').ref('rooms/ABCDE/state').set(st('results', 3, 1)));   // change game
  await assertFails(upd('host', { 'rooms/ABCDE/state': st('final', 3, 1), 'rooms/ABCDE/meta/status': 'ended' }));
  await assertSucceeds(db('host').ref('rooms/ABCDE/state').set(st('question', 4, 2)));
});

test('legal path: lobby -> question -> results -> question(+1) -> results -> final -> lobby(game+1)', async () => {
  await seedRoom('ABCDE', { status: 'lobby', phase: 'lobby', timer: 0 });
  const Q = (r) => ({ [`rooms/ABCDE/rounds/1_${r}/question`]: { qid: 'o001', type: 'opinion', options: OPTS, at: TS } });
  await assertSucceeds(upd('host', { 'rooms/ABCDE/meta/status': 'playing', 'rooms/ABCDE/state': st('question', 1), ...Q(1) }));
  await assertSucceeds(db('host').ref('rooms/ABCDE/state/phase').set('results'));
  await assertSucceeds(upd('host', { 'rooms/ABCDE/state': st('question', 2), ...Q(2) }));
  await assertSucceeds(db('host').ref('rooms/ABCDE/state/phase').set('results'));
  await assertFails(db('host').ref('rooms/ABCDE/state/phase').set('final')); // status must become 'ended' too
  await assertSucceeds(upd('host', { 'rooms/ABCDE/state/phase': 'final', 'rooms/ABCDE/meta/status': 'ended' }));
  await assertFails(upd('host', { 'rooms/ABCDE/state': st('lobby', 0, 1), 'rooms/ABCDE/meta/status': 'lobby' })); // must be game+1
  await assertFails(upd('host', { 'rooms/ABCDE/state': st('lobby', 0, 3), 'rooms/ABCDE/meta/status': 'lobby' }));
  await assertSucceeds(upd('host', { 'rooms/ABCDE/state': st('lobby', 0, 2), 'rooms/ABCDE/meta/status': 'lobby' }));
});

test('illegal jumps: lobby -> results/final, question -> final, question -> question, starting at round 2', async () => {
  await seedRoom('ABCDE', { status: 'lobby', phase: 'lobby', timer: 0 });
  await assertFails(upd('host', { 'rooms/ABCDE/meta/status': 'playing', 'rooms/ABCDE/state': st('results', 1) }));
  await assertFails(upd('host', { 'rooms/ABCDE/meta/status': 'ended', 'rooms/ABCDE/state': st('final', 0) }));
  await assertFails(upd('host', { 'rooms/ABCDE/meta/status': 'playing', 'rooms/ABCDE/state': st('question', 2),
    'rooms/ABCDE/rounds/1_2/question': { qid: 'o001', type: 'opinion', options: OPTS, at: TS } }));
  await seedQuestion('FGHJK', { timer: 0 });
  await assertFails(upd('host', { 'rooms/FGHJK/state/phase': 'final', 'rooms/FGHJK/meta/status': 'ended' }));
  await assertFails(upd('host', { 'rooms/FGHJK/state': st('question', 2),
    'rooms/FGHJK/rounds/1_2/question': { qid: 'o002', type: 'opinion', options: BANK.opinion.o002.o, at: TS } }));
});

test('a game needs at least 3 players to start', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1'], timer: 0 });
  const start = { 'rooms/ABCDE/meta/status': 'playing', 'rooms/ABCDE/state': st('question', 1),
    'rooms/ABCDE/rounds/1_1/question': { qid: 'o001', type: 'opinion', options: OPTS, at: TS } };
  await assertFails(upd('host', start));
  // any two guest seats count, including the last one
  await admin((d) => d.ref('rooms/ABCDE/slots/11').set('p3'));
  await admin((d) => d.ref('rooms/ABCDE/players/p3').set({ name: 'P3', joinedAt: Date.now() }));
  await assertSucceeds(upd('host', start));
});

test('status and phase always agree: no reopening joins mid-game, no settings changes mid-game', async () => {
  await seedQuestion('ABCDE', { timer: 0 });
  await assertFails(db('host').ref('rooms/ABCDE/meta/status').set('lobby'));
  await assertFails(db('host').ref('rooms/ABCDE/meta/status').set('ended'));
  await assertFails(db('host').ref('rooms/ABCDE/meta/timer').set(20));
  await assertFails(db('host').ref('rooms/ABCDE/meta/totalRounds').set(5));
  await assertFails(db('host').ref('rooms/ABCDE/meta/deck').set('about'));
  await assertFails(upd('j1', joinPayload('j1', 'ABCDE', { pin: '1234' })));
  await seedRoom('FGHJK', { members: ['host'] });
  await assertSucceeds(db('host').ref('rooms/FGHJK/meta/totalRounds').set(15));
  await assertFails(db('host').ref('rooms/FGHJK/meta/status').set('playing'));
});

// =====================================================================
// Leaving and pending players
// =====================================================================
const leavePayload = (uid, slot, code = 'ABCDE') => ({
  [`rooms/${code}/slots/${slot}`]: null, [`rooms/${code}/players/${uid}`]: null, [`rooms/${code}/presence/${uid}`]: null,
});

test('a player can give up their own seat in the lobby and request again later (not banned)', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'] });
  await assertFails(upd('p1', leavePayload('p2', 2)));                     // not someone else's seat
  await assertFails(upd('p1', { 'rooms/ABCDE/slots/1': null }));           // seat and player entry together
  await assertFails(upd('host', leavePayload('host', 0)));                 // host closes instead
  await assertSucceeds(upd('p1', leavePayload('p1', 1)));
  assert.equal(await readVal('rooms/ABCDE/slots/1'), null);
  assert.equal(await readVal('rooms/ABCDE/banned/p1'), null);
  await assertFails(read('p1', 'rooms/ABCDE/state'));
  await admin((d) => d.ref('rooms/ABCDE/meta/lastRequestAt').set(Date.now() - 4000));
  await assertSucceeds(upd('p1', joinPayload('p1', 'ABCDE')));
});

test('seats cannot be given up during a game', async () => {
  await seedQuestion('ABCDE', { timer: 0 });
  await assertFails(upd('p1', leavePayload('p1', 1)));
});

test('a pending player can read only the room status (to learn a game is running)', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'], status: 'playing', phase: 'question', round: 1, requests: { j1: { name: 'J1', at: 1 } } });
  await assertSucceeds(read('j1', 'rooms/ABCDE/meta/status'));
  await assertFails(read('j1', 'rooms/ABCDE/meta'));
  await assertFails(read('j1', 'rooms/ABCDE/meta/hostUid'));
  await assertFails(read('stranger', 'rooms/ABCDE/meta/status'));
});

// =====================================================================
"End game now"
// =====================================================================
const endEarly = (code, round, dropped) => ({
  [`rooms/${code}/state`]: { phase: 'final', round, game: 1, early: true }, [`rooms/${code}/meta/status`]: 'ended',
  ...(dropped ? { [`rooms/${code}/rounds/${dropped}/dropped`]: true } : {}),
});

test('host can end the game now from question (unrevealed round dropped) or results (round kept)', async () => {
  await seedQuestion('ABCDE', { timer: 0, picks: { p1: 1, p2: 1 } });
  await admin((d) => d.ref('rooms/ABCDE/state/round').set(3)); // pretend we are in round 3
  await assertFails(upd('host', endEarly('ABCDE', 3, '1_3')));                // must drop the unrevealed round
  await assertFails(upd('host', endEarly('ABCDE', 2)));                       // must mark it dropped
  await assertFails(upd('host', endEarly('ABCDE', 2, '1_2')));                // ...the CURRENT round, not another
  await assertFails(upd('host', { ...endEarly('ABCDE', 2, '1_3'), 'rooms/ABCDE/state': { phase: 'final', round: 2, game: 1 } })); // needs early flag
  await assertFails(upd('p1', endEarly('ABCDE', 2, '1_3')));                  // players cannot
  await assertFails(db('host').ref('rooms/ABCDE/rounds/1_3/dropped').set(true)); // only together with ending the game
  await assertSucceeds(upd('host', endEarly('ABCDE', 2, '1_3')));
  await seedRoom('FGHJK', { status: 'playing', phase: 'results', round: 2 });
  await assertSucceeds(upd('host', { 'rooms/FGHJK/state': { phase: 'final', round: 2, game: 1, early: true }, 'rooms/FGHJK/meta/status': 'ended' }));
  // early flag is only valid on the final screen
  await seedRoom('KMNPQ', { status: 'playing', phase: 'question', round: 1 });
  await assertFails(db('host').ref('rooms/KMNPQ/state/early').set(true));
});

test('no admin role exists: config/admins is unreadable and unwritable for everyone', async () => {
  await seedQuestion('ABCDE', { timer: 0, picks: { p1: 1 } });
  await assertFails(db('boss').ref('config/admins/boss').set(true));
  await assertFails(read('boss', 'config/admins'));
  await assertFails(read('boss', 'rooms/ABCDE/state'));
  await assertFails(upd('boss', { 'rooms/ABCDE': null }));
  await assertFails(db('boss').ref('roomIndex').once('value'));
});

test('picks of a round dropped by "End game now" are never readable', async () => {
  await seedQuestion('ABCDE', { timer: 0, picks: { p1: 1, p2: 2 } });   // round 1_1 in progress
  await assertSucceeds(upd('host', endEarly('ABCDE', 0, '1_1')));
  for (const u of ['host', 'p1', 'p2']) {
    await assertFails(read(u, 'rooms/ABCDE/rounds/1_1/picks'));
    await assertFails(read(u, `rooms/ABCDE/rounds/1_1/picks/${u === 'p2' ? 'p1' : 'p2'}`));
  }
  await assertSucceeds(read('p1', 'rooms/ABCDE/rounds/1_1/picks/p1'));   // your own pick, as always
  await assertFails(db('host').ref('rooms/ABCDE/rounds/1_1/dropped').remove()); // cannot be undone
});

test('new decks (corporate / couple / popfood / genz): own options only, type must match the qid prefix', async () => {
  await seedRoom('ABCDE', { members: ['host', 'p1', 'p2'], status: 'playing' });
  const C = BANK.corporate.c001.o, Rr = BANK.couple.r001.o, F = BANK.popfood.f001.o;
  await assertFails(upd('host', qPayload({ qid: 'c001', type: 'opinion', options: C })));          // wrong type for prefix
  await assertFails(upd('host', qPayload({ qid: 'c001', type: 'corporate', options: Rr })));       // another deck's options
  await assertFails(upd('host', qPayload({ qid: 'c001', type: 'corporate', options: [C[0], C[1], C[2], 'Made up'] })));
  await assertFails(upd('host', qPayload({ qid: 'c999', type: 'corporate', options: C })));        // not in the bank
  await assertFails(upd('host', qPayload({ qid: 'x001', type: 'corporate', options: C })));        // unknown prefix
  await assertSucceeds(upd('host', qPayload({ qid: 'c001', type: 'corporate', options: [C[3], C[1], C[0], C[2]] }, 1, { 'rooms/ABCDE/used/c001': true })));
  await assertSucceeds(db('host').ref('rooms/ABCDE/state/phase').set('results'));
  await assertSucceeds(upd('host', qPayload({ qid: 'r001', type: 'couple', options: Rr }, 2, { 'rooms/ABCDE/used/r001': true })));
  await assertSucceeds(db('host').ref('rooms/ABCDE/state/phase').set('results'));
  await assertSucceeds(upd('host', qPayload({ qid: 'f001', type: 'popfood', options: F }, 3, { 'rooms/ABCDE/used/f001': true })));
  const Z = BANK.genz.z001.o;
  await admin((d) => d.ref('rooms/ABCDE/state/round').set(4));
  await assertFails(upd('host', qPayload({ qid: 'z001', type: 'popfood', options: Z }, 4)));
  await assertFails(upd('host', qPayload({ qid: 'z001', type: 'genz', options: [...Z.slice(0, 3), 'Chai'] }, 4)));
  await assertSucceeds(upd('host', qPayload({ qid: 'z001', type: 'genz', options: Z }, 4, { 'rooms/ABCDE/used/z001': true })));
  await assertFails(db('host').ref('rooms/ABCDE/used/x001').set(true));
});

// =====================================================================
// Double down
// =====================================================================
const dd = (uid, rid = '1_1', game = 1, code = 'ABCDE') => ({
  [`rooms/${code}/rounds/${rid}/double`]: uid,
  [`rooms/${code}/doubles/${game}/${uid}`]: rid,
});

test('double down: first come first served, once per game, only during the question', async () => {
  await seedQuestion('ABCDE', { timer: 0 });
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/double').set('p1'));   // both parts needed
  await assertFails(db('p1').ref('rooms/ABCDE/doubles/1/p1').set('1_1'));
  await assertFails(upd('p1', dd('p2')));                                        // not for someone else
  await assertFails(upd('outsider', dd('outsider')));                            // members only
  await assertFails(upd('p1', { ...dd('p1'), 'rooms/ABCDE/doubles/1/p1': '1_2' })); // must point at this round
  await assertSucceeds(upd('p1', dd('p1')));
  await assertFails(upd('p2', dd('p2')));                                        // round already taken
  await assertFails(db('p1').ref('rooms/ABCDE/rounds/1_1/double').remove());     // cannot undo
  await assertFails(db('p1').ref('rooms/ABCDE/doubles/1/p1').remove());
  await assertSucceeds(read('p2', 'rooms/ABCDE/rounds/1_1/double'));             // everyone sees who doubled
  await assertSucceeds(read('p2', 'rooms/ABCDE/doubles'));
  // next round: p1 already used theirs this game, p2 may
  await admin(async (d) => {
    await d.ref('rooms/ABCDE/state').update({ round: 2 });
    await d.ref('rooms/ABCDE/rounds/1_2/question').set({ qid: 'o002', type: 'opinion', options: BANK.opinion.o002.o, at: Date.now() });
  });
  await assertFails(upd('p1', dd('p1', '1_2')));
  await assertSucceeds(upd('p2', dd('p2', '1_2')));
  // results phase: too late
  await admin((d) => d.ref('rooms/ABCDE/state').update({ round: 3, phase: 'results' }));
  await admin((d) => d.ref('rooms/ABCDE/rounds/1_3/question').set({ qid: 'o001', type: 'opinion', options: OPTS, at: Date.now() }));
  await assertFails(upd('p3', dd('p3', '1_3')));
});

test('double down: a new game gives everyone a fresh one; the timer closes it', async () => {
  await seedQuestion('ABCDE', { timer: 20, deadline: Date.now() - 5000 });       // time is up
  await assertFails(upd('p1', dd('p1')));
  await seedQuestion('FGHJK', { timer: 0 });
  await admin(async (d) => {
    await d.ref('rooms/FGHJK/state/game').set(2);
    await d.ref('rooms/FGHJK/doubles/1/p1').set('1_1');                          // used in game 1
    await d.ref('rooms/FGHJK/rounds/2_1/question').set({ qid: 'o001', type: 'opinion', options: OPTS, at: Date.now() });
  });
  await assertSucceeds(upd('p1', dd('p1', '2_1', 2, 'FGHJK')));
});

// =====================================================================
// Skip question
// =====================================================================
const Q2 = { qid: 'o002', type: 'opinion', options: BANK.opinion.o002.o, at: TS };
const skip = (question = Q2, extra = {}, rid = '1_1') => ({
  'rooms/ABCDE/state': { phase: 'question', round: 1, game: 1, deadline: Date.now() + 20000 },
  [`rooms/ABCDE/rounds/${rid}`]: { question },
  'rooms/ABCDE/used/o002': true,
  ...extra,
});

test('skip: the host swaps the question, picks are cleared and everyone can pick again', async () => {
  await seedQuestion('ABCDE', { picks: { p1: 0, p2: 1 } });
  await assertFails(upd('p1', skip()));
  await assertFails(upd('outsider', skip()));
  await assertSucceeds(upd('host', skip()));
  const round = await readVal('rooms/ABCDE/rounds/1_1');
  assert.deepEqual(Object.keys(round), ['question']);
  assert.equal(round.question.qid, 'o002');
  // a pick made for the old question is refused; one for the new question counts
  const pick = (qid) => ({ 'rooms/ABCDE/rounds/1_1/picks/p1': { option: 2, at: TS, qid }, 'rooms/ABCDE/rounds/1_1/locked/p1': true });
  await assertFails(upd('p1', pick('o001')));
  await assertSucceeds(upd('p1', pick('o002')));
  await assertSucceeds(upd('p2', pickPayload('p2', 1)));   // phones still on the previous app version
});

test('skip: an About Us question with the current players works', async () => {
  await seedQuestion();
  await assertFails(upd('host', skip({ qid: 'a001', type: 'about', options: ['host', 'p1', 'p2', 'stranger'], at: TS })));
  await assertSucceeds(upd('host', skip({ qid: 'a001', type: 'about', options: ['host', 'p1', 'p2', 'NOBODY'], at: TS })));
});

test('skip: the host cannot use it to touch picks, reuse the question or invent one', async () => {
  await seedQuestion('ABCDE', { picks: { p1: 0 } });
  const r = 'rooms/ABCDE/rounds/1_1';
  await assertFails(upd('host', skip({ ...Q2, qid: 'o001', options: OPTS })));               // same question
  await assertFails(upd('host', skip({ ...Q2, options: OPTS })));                            // options of another question
  await assertFails(upd('host', skip({ ...Q2, qid: 'o999' })));
  await assertFails(upd('host', skip({ ...Q2, type: 'about' })));
  await assertFails(upd('host', skip({ ...Q2, at: 5 })));
  await assertFails(upd('host', { [r]: { question: Q2, picks: { host: { option: 0, at: TS } }, locked: { host: true } } }));
  await assertFails(upd('host', { [`${r}/question`]: Q2 }));                                 // would keep p1's old pick
  await assertFails(upd('host', { [`${r}/question/qid`]: 'o002', [`${r}/question/at`]: TS, [`${r}/picks`]: null, [`${r}/locked`]: null }));
  await assertFails(upd('host', { [`${r}/picks/p1`]: null }));
  await assertFails(upd('host', { [`${r}/picks/p1/option`]: 3 }));
  await assertFails(db('host').ref(r).remove());
  await assertFails(read('host', `${r}/picks`));
});

test('skip: only while that question is open', async () => {
  await seedQuestion('ABCDE', { phase: 'results', picks: { p1: 0, p2: 0, p3: 1 } });
  await assertFails(upd('host', skip()));
  await assertFails(upd('host', { 'rooms/ABCDE/rounds/1_1': { question: Q2 } }));
  await seedQuestion();
  await admin((d) => d.ref('rooms/ABCDE/state/round').set(2));
  await assertFails(upd('host', { 'rooms/ABCDE/rounds/1_1': { question: Q2 } }));            // an earlier round
});

test('skip: a double down on the skipped question is given back, and only then', async () => {
  await seedQuestion('ABCDE', { timer: 0 });
  await assertSucceeds(upd('p1', dd('p1')));
  await assertFails(upd('host', skip()));                                                    // must give it back
  await assertFails(db('host').ref('rooms/ABCDE/doubles/1/p1').remove());                    // cannot just take it
  await assertFails(upd('host', { 'rooms/ABCDE/doubles/1/p1': null, 'rooms/ABCDE/rounds/1_1/double': null }));
  await assertSucceeds(upd('host', skip(Q2, { 'rooms/ABCDE/doubles/1/p1': null })));
  await assertSucceeds(upd('p1', dd('p1')));
});

// =====================================================================
// Sleeping host, leaving players
// =====================================================================
test('time-up reveal: any player, only after picks have closed, only the phase', async () => {
  const P = 'rooms/ABCDE/state';
  await seedQuestion('ABCDE', { deadline: Date.now() + 5000 });
  await assertFails(db('p1').ref(`${P}/phase`).set('results'));             // timer still running
  await seedQuestion('ABCDE', { deadline: Date.now() - 500 });
  await assertFails(db('p1').ref(`${P}/phase`).set('results'));             // late picks still allowed
  const deadline = Date.now() - 5000;
  await seedQuestion('ABCDE', { deadline });
  await assertFails(db('outsider').ref(`${P}/phase`).set('results'));
  await assertFails(db('p1').ref(`${P}/phase`).set('final'));
  await assertFails(db('p1').ref(`${P}/deadline`).set(Date.now() + 60000));
  await assertFails(db('p1').ref(P).set({ phase: 'results', round: 2, game: 1, deadline }));
  await assertFails(db('p1').ref(P).set({ phase: 'results', round: 1, game: 1, deadline: deadline + 1 }));
  await assertSucceeds(db('p1').ref(`${P}/phase`).set('results'));
  await assertFails(db('p1').ref(`${P}/phase`).set('question'));
  await assertFails(upd('p1', { [P]: { phase: 'question', round: 2, game: 1 } }));
  await seedQuestion('ABCDE', { timer: 0 });
  await assertFails(db('p1').ref(`${P}/phase`).set('results'));             // no timer: host only
});

test('presence: "left" only for yourself and only together with offline', async () => {
  await seedRoom();
  const set = (uid, who, v) => db(uid).ref(`rooms/ABCDE/presence/${who}`).set({ lastSeen: TS, ...v });
  await assertSucceeds(set('p1', 'p1', { online: false, left: true }));
  await assertFails(set('p1', 'p1', { online: true, left: true }));
  await assertFails(set('p1', 'p1', { online: false, left: 'x' }));
  await assertFails(set('host', 'p1', { online: false, left: true }));
});
