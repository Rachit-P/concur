// Spam simulation: 5 anonymous users hammer the rules in tight loops.
// Each tries to create 50 rooms, send 100 join requests and write 200 picks.
// Run inside the emulator (see package.json "test:emu").
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, signInAnonymously, connectAuthEmulator } from 'firebase/auth';
import { getDatabase, connectDatabaseEmulator, ref, update, serverTimestamp, goOffline } from 'firebase/database';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';

const PROJECT = 'concur-b5008';
const [dbHost, dbPort] = (process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000').split(':');
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const code = () => Array.from({ length: 5 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join('');

const env = await initializeTestEnvironment({
  projectId: PROJECT,
  database: { host: dbHost, port: Number(dbPort), rules: readFileSync(new URL('../database.rules.json', import.meta.url), 'utf8') },
});
await env.clearDatabase();
const now = Date.now();
await env.withSecurityRulesDisabled(async (ctx) => {
  const d = ctx.database();
  await d.ref('questionBank').set({ opinion: { o001: { q: 'Best snack?', o: ['Samosa', 'Parle-G', 'Rusk', 'Pakora'] } }, about: { a001: { q: 'Who?' } } });
  const base = (status, phase, round, hasPin) => ({
    meta: { hostUid: 'host', createdAt: now, hasPin, status, deck: 'mixed', totalRounds: 10, timer: 20 },
    slots: { 0: 'host', 1: 'p1', 2: 'p2' },
    players: { host: { name: 'Host', joinedAt: now }, p1: { name: 'P1', joinedAt: now }, p2: { name: 'P2', joinedAt: now } },
    state: { phase, round, game: 1, deadline: now + 600000 },
  });
  await d.ref('rooms/PLAYS').set({ ...base('playing', 'question', 1, false), rounds: { '1_1': { question: { qid: 'o001', type: 'opinion', options: ['Samosa', 'Parle-G', 'Rusk', 'Pakora'], at: now } } } });
  await d.ref('rooms/LOBBY').set(base('lobby', 'lobby', 0, true));
  await d.ref('roomSecrets/LOBBY').set({ pin: '4821' });
  await d.ref('rooms/OPENR').set(base('lobby', 'lobby', 0, false));
});

async function spammer(i) {
  const app = initializeApp({ apiKey: 'fake-key', projectId: PROJECT, databaseURL: `http://${dbHost}:${dbPort}?ns=${PROJECT}` /* same namespace the test env seeds and loads rules into */ }, `spammer${i}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${authHost}`, { disableWarnings: true });
  const db = getDatabase(app);
  connectDatabaseEmulator(db, dbHost, Number(dbPort));
  const { user } = await signInAnonymously(auth);
  const uid = user.uid;
  const tally = { rooms: 0, joins: 0, picks: 0, seats: 0 };
  const attempt = async (key, u) => { try { await update(ref(db), u); tally[key]++; } catch { /* denied */ } };

  for (let n = 0; n < 50; n++) {
    const c = code();
    await attempt('rooms', {
      [`rooms/${c}/meta`]: { hostUid: uid, createdAt: serverTimestamp(), hasPin: false, status: 'lobby', deck: 'mixed', totalRounds: 10, timer: 20 },
      [`rooms/${c}/slots/0`]: uid,
      [`rooms/${c}/players/${uid}`]: { name: 'Spam', joinedAt: serverTimestamp() },
      [`rooms/${c}/state`]: { phase: 'lobby', round: 0, game: 1 },
      [`roomIndex/${c}`]: serverTimestamp(),
      [`limits/${uid}/lastRoom`]: serverTimestamp(),
      [`hostOf/${uid}`]: c,
    });
  }
  for (let n = 0; n < 100; n++) {
    const target = ['LOBBY', 'OPENR', 'PLAYS'][n % 3];
    const req = { name: 'Spam' + i, at: serverTimestamp() };
    if (target === 'LOBBY') req.pin = String(n).padStart(4, '0');
    await attempt('joins', {
      [`rooms/${target}/requests/${uid}`]: req,
      [`rooms/${target}/meta/lastRequestAt`]: serverTimestamp(),
      [`limits/${uid}/lastJoin`]: serverTimestamp(),
    });
  }
  for (let n = 0; n < 200; n++) {
    await attempt('picks', {
      [`rooms/PLAYS/rounds/1_1/picks/${uid}`]: { option: n % 4, at: serverTimestamp() },
      [`rooms/PLAYS/rounds/1_1/locked/${uid}`]: true,
    });
    // also try to grab a seat directly
    if (n % 10 === 0) await attempt('seats', { [`rooms/OPENR/slots/${[3, 11, 12][(n / 10) % 3]}`]: uid, [`rooms/OPENR/players/${uid}`]: { name: 'Spam', joinedAt: serverTimestamp() } });
  }
  goOffline(db);
  await deleteApp(app);
  return { user: `spammer${i}`, uid, ...tally };
}

const results = await Promise.all([0, 1, 2, 3, 4].map(spammer));

let maxSlots = 0, roomCount = 0;
await env.withSecurityRulesDisabled(async (ctx) => {
  const rooms = (await ctx.database().ref('rooms').once('value')).val() || {};
  for (const r of Object.values(rooms)) { roomCount++; maxSlots = Math.max(maxSlots, Object.keys(r.slots || {}).length); }
});
await env.cleanup();

const sum = (k) => results.reduce((a, r) => a + r[k], 0);
const rows = [
  ['Room creations', 250, sum('rooms'), sum('rooms') <= 5],
  ['Join requests', 500, sum('joins'), sum('joins') <= 5],
  ['Picks (non-members)', 1000, sum('picks'), sum('picks') === 0],
  ['Direct seat grabs', 100, sum('seats'), sum('seats') === 0],
  ['Max slots in any room', '-', maxSlots, maxSlots <= 12],
];
console.log('\nSpam simulation (5 anonymous users, tight loops)');
console.log('Per user:', results.map((r) => `${r.user}: rooms ${r.rooms}, joins ${r.joins}, picks ${r.picks}, seats ${r.seats}`).join(' | '));
console.log('┌───────────────────────┬───────────┬──────────┬──────────┬────────┐');
console.log('│ Attack                │ Attempted │ Accepted │ Rejected │ Result │');
console.log('├───────────────────────┼───────────┼──────────┼──────────┼────────┤');
for (const [name, att, acc, ok] of rows) {
  const rej = typeof att === 'number' ? att - acc : '-';
  console.log(`│ ${name.padEnd(21)} │ ${String(att).padStart(9)} │ ${String(acc).padStart(8)} │ ${String(rej).padStart(8)} │ ${(ok ? 'PASS' : 'FAIL').padEnd(6)} │`);
}
console.log('└───────────────────────┴───────────┴──────────┴──────────┴────────┘');
console.log(`Rooms in database: ${roomCount}`);
const pass = rows.every((r) => r[3]);
console.log(pass ? 'SPAM SIMULATION: PASS' : 'SPAM SIMULATION: FAIL');
process.exit(pass ? 0 : 1);
