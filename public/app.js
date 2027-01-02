// Concur v1: game client. The browser is never trusted: every rule is enforced in
// database.rules.json. This file only mirrors those rules in the UI.
// All database values are rendered with textContent only.
import {
  initializeApp, initializeAppCheck, ReCaptchaV3Provider, ReCaptchaEnterpriseProvider,
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, signInAnonymously, onAuthStateChanged, connectAuthEmulator,
  getDatabase, ref, get, update, onValue, onDisconnect, serverTimestamp,
  query, orderByValue, limitToFirst, connectDatabaseEmulator, goOnline,
} from './vendor/firebase.bundle.js';
import { firebaseConfig, recaptchaSiteKey, recaptchaType } from './firebase-config.js';
import { scoreRound, scoreboard, withPlaces, streaks, awards, roundSound, leastShown } from './scoring.js';
import { playTrombone, playDhol, isMuted, setMuted } from './sound.js';

// ---------- constants ----------
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
const DAY = 86400000;
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 12;        // including the host; keep in step with rules/build-rules.mjs
const SLOTS = Array.from({ length: MAX_PLAYERS }, (_, i) => String(i)); // slot 0 = host
const AWAY_GRACE = 20000;      // a player who drops off is still waited for this long (ms)
const JOIN_ATTEMPTS = 6;       // a full group may tap Join together, and a room takes one request every 3 s
const NAME_RE = /^[A-Za-z0-9 ._\u0900-\u097F-]+$/;
const BLOCK_SUBSTR = ['fuck', 'shit', 'bitch', 'bastard', 'asshole', 'cunt', 'slut', 'whore', 'nigg',
  'chutiya', 'chutia', 'madarchod', 'behenchod', 'bhenchod', 'bhosdi', 'gandu', 'randi', 'harami', 'lauda', 'lavda', 'bsdk'];
const BLOCK_WORDS = ['mc', 'bc', 'dick', 'fag', 'rape', 'sex', 'porn', 'cock', 'tits'];
const NOBODY = 'NOBODY';
const STORE_KEY = 'concur.session';
// Question decks ("about" = options are the players; the rest have 4 fixed options) and their labels.
const DECK_LABEL = {
  about: "Who's most likely…", opinion: 'Opinion', corporate: 'Corporate life',
  couple: 'Couples & relationships', popfood: 'Food & pop culture', genz: 'Gen Z',
};
const DECKS = Object.keys(DECK_LABEL);

// ---------- Firebase init (App Check first, before auth or database) ----------
const IS_LOCAL = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
const app = initializeApp(firebaseConfig);
if (IS_LOCAL) self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
initializeAppCheck(app, {
  provider: recaptchaType === 'enterprise'
    ? new ReCaptchaEnterpriseProvider(recaptchaSiteKey)
    : new ReCaptchaV3Provider(recaptchaSiteKey),
  isTokenAutoRefreshEnabled: true,
});
const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
const db = getDatabase(app);
if (IS_LOCAL) {
  connectAuthEmulator(auth, `http://${location.hostname}:9099`, { disableWarnings: true });
  connectDatabaseEmulator(db, location.hostname, 9000);
}

// ---------- tiny DOM helpers (textContent only) ----------
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); };
const show = (node, on = true) => { node.hidden = !on; };
const SCREENS = ['home', 'wait', 'lobby', 'question', 'results', 'final', 'msg'];
function screen(name) {
  show($('loading'), false);
  for (const s of SCREENS) show($('screen-' + s), s === name);
  document.body.dataset.screen = name;
}
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  show(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => show(t, false), 3500);
}
function homeError(msg) {
  const e = $('home-error');
  e.textContent = msg || '';
  show(e, !!msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers ----------
function randomInt(n) {
  // unbiased random integer in [0, n)
  const max = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= max);
  return buf[0] % n;
}
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const newCode = () => Array.from({ length: 5 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
const newPin = () => String(randomInt(10000)).padStart(4, '0');

export function cleanName(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ');
  if (name.length < 1 || name.length > 20) return { ok: false, error: 'Name must be 1–20 characters.' };
  if (!NAME_RE.test(name)) return { ok: false, error: 'Use letters, numbers, spaces and . _ - only.' };
  const low = name.toLowerCase();
  const squashed = low.replace(/[^a-z\u0900-\u097F]/g, '');
  const words = low.split(/[^a-z]+/);
  if (BLOCK_SUBSTR.some((w) => squashed.includes(w)) || BLOCK_WORDS.some((w) => words.includes(w))) {
    return { ok: false, error: 'Please pick a friendlier name.' };
  }
  return { ok: true, name };
}

let serverOffset = 0;
let offsetKnown = false;
let offsetReady;
const offsetPromise = new Promise((r) => { offsetReady = r; });
const serverNow = () => Date.now() + serverOffset;
onValue(ref(db, '.info/serverTimeOffset'), (s) => { serverOffset = s.val() || 0; offsetKnown = true; offsetReady(); });
// Wait (briefly) for the server clock offset before computing deadlines.
const serverClock = () => Promise.race([offsetPromise, sleep(2000)]);

const loadSession = () => { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || null; } catch { return null; } };
const saveSession = (s) => localStorage.setItem(STORE_KEY, JSON.stringify(s));
const clearSession = () => localStorage.removeItem(STORE_KEY);

// ---------- app state ----------
let me = null;               // uid
let code = null;             // current room code
let myPin = null;            // host only
let unsubs = [];             // active listeners
let waitUnsub = null;
const S = {
  meta: null, slots: {}, players: {}, presence: {}, state: null, requests: {}, used: {},
  question: null, locked: {}, myPick: null, picks: {}, // current round
  double: null,              // uid who doubled down on the current round
  myDouble: null,            // rid where I used my double down this game (or null)
  finished: new Map(),       // rid -> { picks: {uid: option}, at: {uid: ms}, double: uid|null, about: [uid] }
};
let bank = null;             // question bank cache
let selected = null;         // option index selected (not yet locked)
let selectedFor = '';        // room:round:question that selection belongs to
let connected = false;       // are we connected to the database right now
let revealing = false;
let revealRetryAt = 0;       // back-off after a failed reveal
let timerInterval = null;
let roundUnsubs = [];
let roundKey = null;
let finishedRetry = null;    // timer for re-fetching revealed picks
let lastCelebrated = null;   // room-scoped key of the last confetti (rid alone repeats across rooms)
let leaving = false;         // our own "leave" write is in flight: our seat vanishing is not a kick
let bankLoad = null;         // promise of the live question bank listener
let bankRetry = null;        // timer for re-loading the question bank after a failure
let bankDelay = 2000;
let pendingSound = null;     // room:rid of a round we just saw being revealed (play its cue once)
let lastStreakToast = null;  // room:rid whose ended streaks were announced
const STREAK_LINES = [
  (n, k) => `${n}'s 🔥${k} streak? It's done bro 💀`,
  (n, k) => `${n}'s 🔥${k} streak just got cooked. It's done bro.`,
  (n, k) => `RIP ${n}'s 🔥${k} streak. It's done bro 🪦`,
];

const rid = (game, round) => `${game}_${round}`;
const isHost = () => S.meta && S.meta.hostUid === me;
const slotUids = () => SLOTS.map((k) => S.slots[k]).filter(Boolean);
const nameOf = (uid) => (uid === NOBODY ? 'Nobody, honestly' : (S.players[uid] && S.players[uid].name) || 'Someone');
const isOnline = (uid) => !!(S.presence[uid] && S.presence[uid].online);

function unsubscribeAll() {
  for (const u of unsubs) u();
  unsubs = [];
}
function listen(path, cb, onErr) {
  const u = onValue(ref(db, path), (s) => cb(s.val()), (err) => onErr && onErr(err));
  unsubs.push(u);
  return u;
}

// ---------- boot ----------
onAuthStateChanged(auth, (user) => {
  if (!user) return;
  if (me === user.uid) return;
  me = user.uid;
  document.body.dataset.uid = me;
  boot();
});
signInAnonymously(auth).catch((e) => {
  show($('loading'), false);
  screen('home');
  homeError('Could not sign in (' + (e.code || 'error') + '). Check your connection and reload.');
});

async function boot() {
  const params = new URLSearchParams(location.search);
  const linkCode = (params.get('room') || '').toUpperCase();
  const sess = loadSession();
  if (sess && sess.name) $('name').value = sess.name;
  // An invite link wins over the room this phone was in last: that room can live on for 24 h.
  const room = /^[A-HJKMNP-Z]{5}$/.test(linkCode) ? linkCode : sess && sess.room;
  if (room) {
    if (await tryEnterRoom(room) || await tryResumeWaiting(room)) {
      saveSession({ ...sess, room });
      return;
    }
    $('join-code').value = room;
  }
  screen('home');
}

async function tryEnterRoom(c) {
  try {
    const slots = (await get(ref(db, `rooms/${c}/slots`))).val() || {};
    if (!Object.values(slots).includes(me)) return false;
    enterRoom(c);
    return true;
  } catch {
    return false;
  }
}

async function tryResumeWaiting(c) {
  try {
    const req = (await get(ref(db, `rooms/${c}/requests/${me}`))).val();
    if (!req) return false;
    waitForApproval(c);
    return true;
  } catch {
    return false;
  }
}

// ---------- create ----------
async function cleanupOldRooms() {
  try {
    const snap = await get(query(ref(db, 'roomIndex'), orderByValue(), limitToFirst(20)));
    const cutoff = serverNow() - DAY;
    const tasks = [];
    snap.forEach((child) => {
      if (typeof child.val() === 'number' && child.val() < cutoff) {
        const k = child.key;
        tasks.push(update(ref(db), { [`rooms/${k}`]: null, [`roomIndex/${k}`]: null, [`roomSecrets/${k}`]: null }).catch(() => {}));
      }
    });
    await Promise.all(tasks);
  } catch { /* best effort */ }
}

async function createGame() {
  homeError('');
  const n = cleanName($('name').value);
  if (!n.ok) return homeError(n.error);
  $('name').value = n.name;
  const btn = $('btn-create');
  btn.disabled = true;
  try {
    // Admin lock: once the admin has locked creation, no new rooms.
    const locked = (await get(ref(db, 'config/creationLocked')).catch(() => null))?.val();
    if (locked === true) return homeError('Room creation is closed. Ask the host for the room code and join instead.');
    // One open room per host: go back to it instead of creating another.
    const mine = (await get(ref(db, `hostOf/${me}`)).catch(() => null))?.val();
    if (mine && await tryEnterRoom(mine)) {
      saveSession({ room: mine, name: n.name });
      toast('You already have an open room. Close it to create a new one.');
      return;
    }
    const last = (await get(ref(db, `limits/${me}/lastRoom`)).catch(() => null))?.val();
    if (typeof last === 'number' && serverNow() - last < 120000) {
      const wait = Math.ceil((120000 - (serverNow() - last)) / 1000);
      return homeError(`You just created a room. Try again in ${wait} s.`);
    }
    await cleanupOldRooms();
    const usePin = $('use-pin').checked;
    const pin = usePin ? newPin() : null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const c = newCode();
      const u = {
        [`rooms/${c}/meta`]: {
          hostUid: me, createdAt: serverTimestamp(), hasPin: usePin, status: 'lobby',
          deck: 'mixed', totalRounds: 20, timer: 30,
        },
        [`rooms/${c}/slots/0`]: me,
        [`rooms/${c}/players/${me}`]: { name: n.name, joinedAt: serverTimestamp() },
        [`rooms/${c}/state`]: { phase: 'lobby', round: 0, game: 1 },
        [`roomIndex/${c}`]: serverTimestamp(),
        [`limits/${me}/lastRoom`]: serverTimestamp(),
        [`hostOf/${me}`]: c,
      };
      if (usePin) u[`roomSecrets/${c}`] = { pin };
      try {
        await update(ref(db), u);
        myPin = pin;
        saveSession({ room: c, name: n.name });
        enterRoom(c);
        return;
      } catch {
        // probably the code is taken: try another
      }
    }
    homeError(mine
      ? `You still host room ${mine}, but it could not be opened. Check your connection and try again.`
      : 'Could not create a room right now. Please try again in a minute.');
  } finally {
    btn.disabled = false;
  }
}

// ---------- join ----------
async function joinGame() {
  homeError('');
  const n = cleanName($('name').value);
  if (!n.ok) return homeError(n.error);
  $('name').value = n.name;
  const c = $('join-code').value.trim().toUpperCase();
  if (!/^[A-HJKMNP-Z]{5}$/.test(c)) return homeError('Room codes are 5 letters.');
  const pin = $('join-pin').value.trim();
  if (pin && !/^[0-9]{4}$/.test(pin)) return homeError('The PIN is 4 digits.');
  const btn = $('btn-join');
  btn.disabled = true;
  try {
    if (await tryEnterRoom(c)) { saveSession({ room: c, name: n.name }); return; }
    if (await tryResumeWaiting(c)) { saveSession({ room: c, name: n.name }); return; }
    const req = { name: n.name, at: serverTimestamp() };
    if (pin) req.pin = pin;
    for (let attempt = 0; attempt < JOIN_ATTEMPTS; attempt++) {
      try {
        await update(ref(db), {
          [`rooms/${c}/requests/${me}`]: req,
          [`rooms/${c}/meta/lastRequestAt`]: serverTimestamp(),
          [`limits/${me}/lastJoin`]: serverTimestamp(),
        });
        saveSession({ room: c, name: n.name });
        waitForApproval(c);
        return;
      } catch {
        const banned = (await get(ref(db, `rooms/${c}/banned/${me}`)).catch(() => null))?.val();
        if (banned) return homeError("You can't join this room.");
        const last = (await get(ref(db, `limits/${me}/lastJoin`)).catch(() => null))?.val();
        if (typeof last === 'number' && serverNow() - last < 10000) {
          return homeError('Please wait 10 seconds between join requests.');
        }
        // Another player may have just requested (rooms accept one request every 3 s).
        if (attempt < JOIN_ATTEMPTS - 1) { btn.textContent = 'Joining…'; await sleep(3200 + randomInt(800)); }
      }
    }
    homeError('Could not join. Check the code and PIN, or the game may have already started. If many friends are joining at once, tap Join again.');
  } finally {
    btn.textContent = 'Join game';
    btn.disabled = false;
  }
}

// The address always names the room we are in or waiting for, so a refresh comes back to it.
function setRoomInUrl(c) {
  const url = new URL(location.href);
  if (url.searchParams.get('room') !== c) { url.searchParams.set('room', c); history.replaceState(null, '', url); }
}

function waitForApproval(c) {
  code = c;
  setRoomInUrl(c);
  $('wait-code').textContent = c;
  screen('wait');
  if (waitUnsub) waitUnsub();
  waitUnsub = onValue(ref(db, `rooms/${c}/requests/${me}`), async (s) => {
    if (s.exists() || !waitUnsub) return;
    waitUnsub(); waitUnsub = null;
    if (await tryEnterRoom(c)) return;
    // Reading your own ban flag only works while the room exists, so a refusal means it is gone.
    let banned;
    try { banned = (await get(ref(db, `rooms/${c}/banned/${me}`))).val(); }
    catch { return showMsg('The room was closed.'); }
    showMsg(banned ? 'The host removed you from this room.' : 'The host did not let you in this time.');
  }, () => { if (code === c) showMsg('This room is no longer available.'); });
  // #6: a pending player can see whether a game is running (and is told to keep waiting)
  waitStatusUnsub = onValue(ref(db, `rooms/${c}/meta/status`), (s) => {
    const st = s.val();
    $('wait-status').textContent = st === 'playing' || st === 'ended'
      ? 'A game is in progress. The host can let you in when it finishes.'
      : '';
  }, () => {});
}
let waitStatusUnsub = null;

async function cancelWait() {
  const c = code;
  exitRoom();
  if (c) await update(ref(db), { [`rooms/${c}/requests/${me}`]: null }).catch(() => {});
  screen('home');
}

// Leave the current room/waiting state completely: listeners, timers, cached state, session, URL.
function exitRoom() {
  pendingSound = null;
  // drop the queued "offline" write so it can never touch this room after we have left it
  if (code && me) onDisconnect(ref(db, `rooms/${code}/presence/${me}`)).cancel().catch(() => {});
  unsubscribeAll();
  if (waitUnsub) { waitUnsub(); waitUnsub = null; }
  if (waitStatusUnsub) { waitStatusUnsub(); waitStatusUnsub = null; }
  for (const u of roundUnsubs) u();
  roundUnsubs = []; roundKey = null;
  clearInterval(timerInterval); timerInterval = null;
  clearTimeout(finishedRetry); finishedRetry = null;
  Object.assign(S, { meta: null, slots: {}, players: {}, presence: {}, state: null, requests: {}, used: {},
    question: null, locked: {}, myPick: null, picks: {}, double: null, myDouble: null });
  S.finished = new Map();
  revealing = false; revealRetryAt = 0; selected = null; leaving = false;
  clearTimeout(bankRetry); bankRetry = null;
  const bars = $('bars'); clear(bars); delete bars.dataset.rid;
  code = null; myPin = null;
  clearSession();
  show($('banner'), false);
  const url = new URL(location.href);
  if (url.searchParams.has('room')) { url.searchParams.delete('room'); history.replaceState(null, '', url); }
}

function showMsg(text) {
  exitRoom();
  $('msg-text').textContent = text;
  screen('msg');
}

// ---------- in the room ----------
function enterRoom(c) {
  if (waitUnsub) { waitUnsub(); waitUnsub = null; }
  if (waitStatusUnsub) { waitStatusUnsub(); waitStatusUnsub = null; }
  for (const u of roundUnsubs) u();
  roundUnsubs = []; roundKey = null;
  clearInterval(timerInterval); timerInterval = null;
  code = c;
  unsubscribeAll();
  Object.assign(S, { meta: null, slots: {}, players: {}, presence: {}, state: null, requests: {}, used: {},
    question: null, locked: {}, myPick: null, picks: {}, double: null, myDouble: null });
  S.finished = new Map();
  setRoomInUrl(c);
  const kicked = () => { if (code !== c) return; showMsg('The room was closed, or you were removed.'); };
  listen(`rooms/${c}/meta`, (v) => {
    const wasHost = isHost();
    S.meta = v;
    if (isHost() && !wasHost) hostSubscriptions();
    render();
  }, kicked);
  listen(`rooms/${c}/slots`, (v) => {
    S.slots = v || {};
    if (S.meta && !slotUids().includes(me)) { if (leaving) return; return kicked(); }
    render();
  }, kicked);
  listen(`rooms/${c}/players`, (v) => { S.players = v || {}; render(); });
  listen(`rooms/${c}/presence`, (v) => { S.presence = v || {}; keepOnline(); render(); });
  listen(`rooms/${c}/state`, (v) => { onState(v); });
  setupPresence();
  loadBank();
}

function hostSubscriptions() {
  listen(`rooms/${code}/requests`, (v) => { S.requests = v || {}; render(); });
  listen(`rooms/${code}/used`, (v) => { S.used = v || {}; });
  if (!myPin && S.meta && S.meta.hasPin) {
    get(ref(db, `roomSecrets/${code}/pin`)).then((s) => { myPin = s.val(); render(); }).catch(() => {});
  }
}

// An old connection (another tab, a switch from Wi-Fi to mobile data) can mark us offline late,
// after the new one said we are online. We know better: say so again.
function keepOnline() {
  const p = S.presence[me];
  if (!connected || leaving || !code || !p || p.online) return;
  update(ref(db), { [`rooms/${code}/presence/${me}`]: { online: true, lastSeen: serverTimestamp() } }).catch(() => {});
}

let presenceUnsub = null;
function setupPresence() {
  if (presenceUnsub) presenceUnsub();
  const myPresence = ref(db, `rooms/${code}/presence/${me}`);
  presenceUnsub = onValue(ref(db, '.info/connected'), async (s) => {
    connected = s.val() === true;
    if (!connected || !code) return;
    try {
      await onDisconnect(myPresence).set({ online: false, lastSeen: serverTimestamp() });
      await update(ref(db), { [`rooms/${code}/presence/${me}`]: { online: true, lastSeen: serverTimestamp() } });
    } catch { /* not a member (yet) */ }
  });
  unsubs.push(() => { if (presenceUnsub) { presenceUnsub(); presenceUnsub = null; } });
}

// The bank stays live, so questions added or replaced from GitHub reach open phones without a reload.
// Resolves once the questions are here (or the load failed; it then retries by itself).
function loadBank() {
  bankLoad ||= new Promise((resolve, reject) => {
    onValue(ref(db, 'questionBank'), (s) => { bank = s.val() || {}; bankDelay = 2000; render(); resolve(); }, reject);
  }).catch((e) => {
    bankLoad = null;
    console.warn('bank load failed', e);
    if (bankDelay === 2000) toast('Could not load questions. Retrying…');
    if (!bankRetry && code) {
      bankRetry = setTimeout(() => { bankRetry = null; if (code) loadBank(); }, bankDelay);
      bankDelay = Math.min(bankDelay * 2, 30000);
    }
  });
  return bankLoad;
}

// round-level listeners (re-created whenever the round changes)
function onState(v) {
  const prev = S.state;
  S.state = v;
  if (!v) return render();
  const key = rid(v.game, v.round);
  if (key !== roundKey) {
    for (const u of roundUnsubs) u();
    roundUnsubs = [];
    roundKey = key;
    // keep an unlocked choice when we only came back to the app in the same round
    if (!selectedFor.startsWith(`${code}:${key}:`)) selected = null;
    S.question = null; S.locked = {}; S.myPick = null; S.picks = {}; S.double = null; S.myDouble = null;
    if (v.round > 0) {
      const base = `rooms/${code}/rounds/${key}`;
      roundUnsubs.push(onValue(ref(db, base + '/double'), (s) => { S.double = s.val(); render(); }, () => {}));
      roundUnsubs.push(onValue(ref(db, `rooms/${code}/doubles/${v.game}/${me}`), (s) => { S.myDouble = s.val(); render(); }, () => {}));
      roundUnsubs.push(onValue(ref(db, base + '/question'), (s) => {
        const q = s.val();
        if (S.question && q && q.qid !== S.question.qid) {   // the host skipped the question
          if (!isHost()) toast('The host skipped that question. Here is a new one!');
        }
        if (q && selectedFor !== `${code}:${key}:${q.qid}`) selected = null;
        S.question = q;
        render();
      }));
      roundUnsubs.push(onValue(ref(db, base + '/locked'), (s) => { S.locked = s.val() || {}; render(); hostTick(); }));
      roundUnsubs.push(onValue(ref(db, `${base}/picks/${me}`), (s) => { S.myPick = s.val(); render(); }));
    }
  }
  if (!prev || prev.game !== v.game) S.finished = new Map();
  if (v.phase === 'results' || v.phase === 'final') revealing = false;
  // audio cues only for transitions we watched live (not when rejoining an old screen)
  if (prev && prev.phase === 'question' && v.phase === 'results' && prev.round === v.round) pendingSound = `${code}:${key}`;
  if (prev && prev.phase !== 'final' && v.phase === 'final') playDhol();
  refreshFinished().then(render);
  render();
}

// Fetch revealed picks of every finished round of the current game (immutable once revealed).
async function refreshFinished() {
  const st = S.state;
  if (!st || !code) return;
  const roomAtStart = code;
  const map = S.finished;
  let failed = false;
  const done = st.phase === 'results' || st.phase === 'final' ? st.round : st.round - 1;
  const jobs = [];
  for (let r = 1; r <= done; r++) {
    const k = rid(st.game, r);
    if (S.finished.has(k)) continue;
    jobs.push(Promise.all([
      get(ref(db, `rooms/${code}/rounds/${k}/picks`)),
      get(ref(db, `rooms/${code}/rounds/${k}/double`)),
      get(ref(db, `rooms/${code}/rounds/${k}/question`)),
    ]).then(([s, d, qs]) => {
      const q = qs.val();
      const about = q && q.type === 'about' ? Object.values(q.options) : [];
      const picks = {}, at = {};
      s.forEach((c) => {
        const v = c.val() || {};
        if (Number.isInteger(v.option)) { picks[c.key] = v.option; if (typeof v.at === 'number') at[c.key] = v.at; }
      });
      if (code === roomAtStart && S.finished === map) map.set(k, { picks, at, double: d.val() || null, about });
    }).catch(() => { failed = true; }));
  }
  await Promise.all(jobs);
  if (failed && code === roomAtStart && !finishedRetry) {
    finishedRetry = setTimeout(() => { finishedRetry = null; if (code === roomAtStart) refreshFinished().then(render); }, 2000);
  }
}

// Revealed rounds of the current game, in round order.
function gameRounds() {
  const st = S.state;
  if (!st) return [];
  return [...S.finished.entries()]
    .filter(([k]) => k.startsWith(st.game + '_'))
    .sort((a, b) => Number(a[0].split('_')[1]) - Number(b[0].split('_')[1]))
    .map(([, e]) => e);
}
function totals() {
  return scoreboard(gameRounds(), slotUids());
}

// ---------- rendering ----------
function render() {
  if (!code || !S.meta || !S.state) return;
  const phase = S.state.phase;
  renderBanner();
  if (phase === 'lobby') renderLobby();
  else if (phase === 'question') renderQuestion();
  else if (phase === 'results') renderResults();
  else if (phase === 'final') renderFinal();
}

function renderBanner() {
  const host = S.meta.hostUid;
  const p = S.presence[host];
  const off = offsetKnown && host !== me && p && !p.online && serverNow() - (p.lastSeen || 0) > 60000;
  const b = $('banner');
  b.textContent = off ? 'Host disconnected. Waiting for them to come back…' : '';
  show(b, !!off);
}

function renderLobby() {
  screen('lobby');
  const host = isHost();
  $('lobby-code').textContent = code;
  show($('lobby-pin-wrap'), host && !!myPin);
  $('lobby-pin').textContent = myPin || '';
  // players
  const list = $('players');
  clear(list);
  const uids = slotUids();
  $('player-count').textContent = `(${uids.length}/${MAX_PLAYERS})`;
  for (const uid of uids) {
    const li = el('li', 'player' + (isOnline(uid) ? '' : ' offline'));
    li.dataset.uid = uid;
    li.append(el('span', 'pname', nameOf(uid)));
    if (uid === S.meta.hostUid) li.append(el('span', 'tag', 'host'));
    if (uid === me) li.append(el('span', 'tag you', 'you'));
    if (host && uid !== me) {
      const rm = el('button', 'btn mini warn', 'Remove');
      rm.type = 'button';
      rm.title = 'Free the seat. They can ask to join again.';
      rm.addEventListener('click', () => removePlayer(uid, false));
      const bn = el('button', 'btn mini danger', '🚫 Ban');
      bn.type = 'button';
      bn.title = 'Free the seat and block them from this room.';
      bn.addEventListener('click', () => removePlayer(uid, true));
      li.append(rm, bn);
    }
    list.append(li);
  }
  // requests (host only)
  const reqs = Object.entries(S.requests || {});
  show($('requests-card'), host && reqs.length > 0);
  const rl = $('requests');
  clear(rl);
  if (host) for (const [uid, r] of reqs) {
    const li = el('li', 'request');
    li.dataset.uid = uid;
    li.append(el('span', 'pname', (r && r.name) || '?'));
    const mk = (label, cls, fn) => { const b = el('button', 'btn mini ' + cls, label); b.type = 'button'; b.addEventListener('click', fn); return b; };
    const full = uids.length >= MAX_PLAYERS;
    const admitBtn = mk('✅ Admit', 'ok', () => admit(uid, r.name));
    admitBtn.disabled = full;
    li.append(admitBtn, mk('❌ Reject', 'warn', () => reject(uid)), mk('🚫 Ban', 'danger', () => ban(uid)));
    rl.append(li);
  }
  // settings
  for (const [id, key] of [['set-deck', 'deck'], ['set-rounds', 'totalRounds'], ['set-timer', 'timer']]) {
    const s = $(id);
    s.disabled = !host;
    if (document.activeElement !== s) s.value = String(S.meta[key]);
  }
  // a deck without questions cannot be chosen
  for (const o of $('set-deck').options) o.disabled = o.value !== 'mixed' && !!bank && !deckHasQuestions(o.value);
  show($('btn-start'), host);
  show($('btn-close'), host);
  show($('btn-leave'), !host);
  $('btn-start').disabled = uids.length < MIN_PLAYERS;
  $('btn-start').textContent = uids.length >= MIN_PLAYERS ? 'Start game' : `Need ${MIN_PLAYERS - uids.length} more player${uids.length === MIN_PLAYERS - 1 ? '' : 's'}`;
  show($('lobby-wait'), !host);
}

function optionLabel(q, i) {
  if (!q) return '';
  const v = q.options && q.options[i];
  return q.type === 'about' ? nameOf(v) : String(v ?? '');
}
function questionText(q) {
  if (!q || !bank) return '…';
  const item = bank[q.type] && bank[q.type][q.qid];
  return item ? item.q : '…';
}

function renderQuestion() {
  screen('question');
  const st = S.state, q = S.question;
  $('q-round').textContent = `Round ${st.round} of ${S.meta.totalRounds}`;
  $('q-kind').textContent = q ? (DECK_LABEL[q.type] || '') : '';
  $('q-text').textContent = questionText(q);
  const lockedPick = S.myPick && Number.isInteger(S.myPick.option) ? S.myPick.option : null;
  const lockedIn = lockedPick !== null || !!S.locked[me];
  document.querySelectorAll('#options .opt').forEach((b) => {
    const i = Number(b.dataset.i);
    b.querySelector('.otext').textContent = optionLabel(q, i);
    b.disabled = !q || lockedIn;
    b.classList.toggle('selected', lockedIn ? lockedPick === i : selected === i);
  });
  const lb = $('btn-lock');
  lb.disabled = !q || lockedIn || selected === null;
  lb.textContent = lockedIn ? '🔒 Locked in' : 'Lock in';
  const nLocked = slotUids().filter((u) => S.locked[u]).length;
  $('q-locked').textContent = `🔒 ${nLocked} of ${slotUids().length} locked in`;
  const waiting = slotUids().filter((u) => !S.locked[u]).map(nameOf);
  $('q-waiting').textContent = waiting.length && q ? `Waiting for: ${waiting.join(', ')}` : '';
  // double down: one per question (first come, first served), one per player per game
  const canDouble = !!q && !S.double && !S.myDouble;
  show($('btn-double'), canDouble);
  const note = $('q-double');
  if (S.double) note.textContent = S.double === me ? '⚡ You doubled down: 2 points if the crowd agrees' : `⚡ ${nameOf(S.double)} doubled down this round`;
  else if (S.myDouble) note.textContent = 'Your double down is used for this game';
  show(note, !!(S.double || S.myDouble));
  show($('btn-force'), isHost());
  show($('btn-skip'), isHost() && !!q);
  show($('btn-leave-q'), !isHost());
  show($('btn-end-q'), isHost());
  $('btn-force').disabled = nLocked < 2 || revealing;
  // timer
  const hasTimer = S.meta.timer > 0 && typeof st.deadline === 'number';
  show($('q-timer'), hasTimer);
  clearInterval(timerInterval);
  if (hasTimer || isHost()) {
    const tick = () => {
      if (hasTimer) {
        const left = Math.max(0, Math.ceil((st.deadline - serverNow()) / 1000));
        $('q-timer').textContent = `⏱ ${left}s`;
        $('q-timer').classList.toggle('urgent', left <= 5);
      }
      hostTick();
    };
    tick();
    timerInterval = setInterval(tick, 500);
  }
}

// Gone = chose to leave, or has been offline for a while. A short drop (switching apps) does not count.
function isGone(uid) {
  if (uid === me || isOnline(uid)) return false;
  const p = S.presence[uid];
  if (p && p.left) return true;
  const since = p ? p.lastSeen : S.question && S.question.at;
  return serverNow() - (since || 0) > AWAY_GRACE;
}

// Move to results when everyone still here has locked in (host only), or the timer ran out (the host
// first; if the host's phone is asleep, any other player's app does it a moment later).
function hostTick() {
  if (!code || !S.meta || !S.state || S.state.phase !== 'question' || revealing || !S.question) return;
  if (Date.now() < revealRetryAt) return;
  const uids = slotUids();
  const hasTimer = S.meta.timer > 0 && typeof S.state.deadline === 'number';
  const timeUp = hasTimer && serverNow() > S.state.deadline + (isHost() ? 1500 : 3500);
  const nLocked = uids.filter((u) => S.locked[u]).length;
  // one pick alone scores nothing: with a timer running, give the others the chance to come back
  const allLocked = isHost() && uids.every((u) => S.locked[u] || isGone(u)) && (nLocked >= 2 || (nLocked === 1 && !hasTimer));
  if (allLocked || timeUp) reveal();
}

async function reveal() {
  if (revealing) return;
  revealing = true;
  const c = code;
  try { await update(ref(db), { [`rooms/${c}/state/phase`]: 'results' }); }
  catch {
    revealing = false;
    revealRetryAt = Date.now() + 3000;
    if (code === c && isHost()) toast('Could not reveal. Retrying…');
  }
}

function outcomeText(res, q) {
  switch (res.reason) {
    case 'too_few': return '🤷 Not enough picks. No points.';
    case 'unanimous': return '🐑 Total hive mind! No points.';
    case 'split': return '🤝 Split crowd! No points.';
    default: return `🎯 Crowd pick: ${optionLabel(q, res.winningOption)}`;
  }
}

// Rows with shared places (ties share a place; names only order the display within a tie).
function placedRows(tot) {
  return withPlaces(slotUids().map((u) => [u, tot[u] || 0]))
    .sort((a, b) => a[2] - b[2] || nameOf(a[0]).localeCompare(nameOf(b[0])));
}

function renderScores(list, tot) {
  clear(list);
  const rows = placedRows(tot);
  const streakNow = streaks(gameRounds(), slotUids()).current;
  for (const [uid, score, place] of rows) {
    const li = el('li', 'score-row' + (isOnline(uid) ? '' : ' offline') + (uid === me ? ' me' : ''));
    li.dataset.uid = uid;
    li.dataset.name = nameOf(uid);
    li.dataset.score = String(score);
    li.dataset.place = String(place);
    li.append(el('span', 'place', String(place)), el('span', 'pname', nameOf(uid)));
    const run = streakNow[uid] || 0;
    if (run >= 2) { const b = el('span', 'streak', `🔥${run}`); li.dataset.streak = String(run); li.append(b); }
    li.append(el('span', 'pts', String(score)));
    list.append(li);
  }
  return rows;
}

function renderResults() {
  clearInterval(timerInterval);
  screen('results');
  const st = S.state, q = S.question;
  const k = rid(st.game, st.round);
  show($('btn-leave-r'), !isHost());
  $('r-round').textContent = `Round ${st.round} of ${S.meta.totalRounds}`;
  $('r-text').textContent = questionText(q);
  const picks = S.finished.get(k);
  const bars = $('bars');
  if (!picks || !q) {
    show($('r-double'), false);
    $('r-outcome').textContent = 'Revealing…';
    clear(bars);
    show($('btn-next'), false);
    show($('btn-end-r'), false);
    return;
  }
  const entry = picks;
  const res = scoreRound(entry.picks);
  $('r-outcome').textContent = outcomeText(res, q);
  const dn = $('r-double');
  if (entry.double) dn.textContent = res.winners.includes(entry.double)
    ? `⚡ ${nameOf(entry.double)} doubled down: +2!` : `⚡ ${nameOf(entry.double)} doubled down… and missed`;
  show(dn, !!entry.double);
  const roomKey = `${code}:${k}`;
  if (pendingSound === roomKey) {
    pendingSound = null;
    const missed = slotUids().filter((u) => !(u in entry.picks)).length;
    if (roundSound({ reason: res.reason, missed, timer: S.meta.timer }) === 'trombone') playTrombone();
  }
  if (lastStreakToast !== roomKey) {
    lastStreakToast = roomKey;
    const ended = streaks(gameRounds(), slotUids()).ended;
    if (ended.length) {
      const line = STREAK_LINES[randomInt(STREAK_LINES.length)];
      // in a big group many streaks can end together: announce the longest, count the rest
      const [top, ...rest] = [...ended].sort((a, b) => b.n - a.n);
      toast(line(nameOf(top.uid), top.n) + (rest.length ? ` (+${rest.length} more)` : ''));
    }
  }
  $('r-outcome').dataset.reason = res.reason;
  const total = Object.keys(entry.picks).length || 1;
  const barKey = `${code}:${k}`;
  if (bars.dataset.rid !== barKey) {
    clear(bars);
    bars.dataset.rid = barKey;
    for (let i = 0; i < 4; i++) {
      const row = el('div', `bar-row opt-${'abcd'[i]}` + (res.winningOption === i ? ' win' : ''));
      row.dataset.i = String(i);
      row.dataset.count = String(res.counts[i]);
      const head = el('div', 'bar-head');
      head.append(el('span', 'letter', 'ABCD'[i]), el('span', 'otext', optionLabel(q, i)), el('span', 'count', String(res.counts[i])));
      const track = el('div', 'bar-track');
      const fill = el('div', 'bar-fill');
      track.append(fill);
      const who = el('div', 'who', Object.entries(entry.picks).filter(([, o]) => o === i).map(([u]) => (u === entry.double ? '⚡' : '') + nameOf(u)).join(', '));
      row.append(head, track, who);
      bars.append(row);
      requestAnimationFrame(() => requestAnimationFrame(() => { fill.style.width = `${(res.counts[i] / total) * 100}%`; }));
    }
    if (res.winners.includes(me) && lastCelebrated !== barKey) { lastCelebrated = barKey; confetti(); }
  }
  renderScores($('r-scores'), totals());
  const host = isHost();
  show($('btn-next'), host);
  $('btn-next').textContent = st.round >= S.meta.totalRounds ? 'See final results' : 'Next round';
  show($('r-wait'), !host);
  show($('btn-end-r'), host && st.round < S.meta.totalRounds);
}

function renderFinal() {
  clearInterval(timerInterval);
  screen('final');
  const rows = renderScores($('f-scores'), totals());
  const pod = $('podium');
  clear(pod);
  // one step per PLACE (everyone tied shares the step), shown as 2nd - 1st - 3rd
  const medals = { 1: '🥇', 2: '🥈', 3: '🥉' };
  for (const place of [2, 1, 3]) {
    const group = rows.filter((r) => r[2] === place);
    if (!group.length) continue;
    const score = group[0][1];
    const step = el('div', `step step-${place}`);
    step.dataset.place = String(place);
    step.append(el('span', 'medal', medals[place]));
    for (const [uid] of group) step.append(el('span', 'pname', nameOf(uid)));
    step.append(el('span', 'pts', `${score} pt${score === 1 ? '' : 's'}${group.length > 1 ? ' each' : ''}`));
    pod.append(step);
  }
  const k = `${code}:final_${S.state.game}`;
  const mine = rows.find((r) => r[0] === me);
  if (mine && mine[2] === 1 && mine[1] > 0 && lastCelebrated !== k) { lastCelebrated = k; confetti(); }
  show($('f-early'), S.state.early === true);
  const aw = awards(gameRounds(), slotUids());
  const al = $('awards');
  clear(al);
  for (const a of aw) {
    const li = el('li', 'award');
    li.dataset.award = a.id;
    li.append(el('span', 'aemoji', a.emoji), el('span', 'atitle', a.title),
      el('span', 'awho', `${a.who.map(nameOf).join(' & ')} · ${a.detail}`));
    al.append(li);
  }
  show($('awards-card'), aw.length > 0);
  show($('btn-again'), isHost());
  show($('btn-close2'), isHost());
  show($('btn-leave2'), !isHost());
  show($('f-wait'), !isHost());
}

// ---------- host actions ----------
async function admit(uid, name) {
  const free = SLOTS.slice(1).find((k) => !S.slots[k]);
  if (!free) return toast(`The room is full (${MAX_PLAYERS} players).`);
  try {
    await update(ref(db), {
      [`rooms/${code}/slots/${free}`]: uid,
      [`rooms/${code}/players/${uid}`]: { name, joinedAt: serverTimestamp() },
      [`rooms/${code}/requests/${uid}`]: null,
    });
  } catch { toast('Could not admit that player.'); }
}
async function reject(uid) {
  await update(ref(db), { [`rooms/${code}/requests/${uid}`]: null }).catch(() => toast('Could not reject.'));
}
async function ban(uid) {
  await update(ref(db), { [`rooms/${code}/requests/${uid}`]: null, [`rooms/${code}/banned/${uid}`]: true })
    .catch(() => toast('Could not ban.'));
}
async function removePlayer(uid, banToo) {
  const slot = Object.keys(S.slots).find((k) => S.slots[k] === uid);
  if (!slot || slot === '0') return;
  if (banToo && !confirm(`Ban ${nameOf(uid)}? They can never rejoin this room.`)) return;
  const u = { [`rooms/${code}/slots/${slot}`]: null, [`rooms/${code}/players/${uid}`]: null };
  if (banToo) u[`rooms/${code}/banned/${uid}`] = true;
  await update(ref(db), u).catch(() => toast('Players can only be removed in the lobby.'));
}
async function closeRoom() {
  if (!isHost() || !code) return;
  if (!confirm('Close this room for everyone? This cannot be undone.')) return;
  const c = code;
  try {
    await onDisconnect(ref(db, `rooms/${c}/presence/${me}`)).cancel().catch(() => {});
    await update(ref(db), { [`rooms/${c}`]: null, [`roomIndex/${c}`]: null, [`roomSecrets/${c}`]: null, [`hostOf/${me}`]: null });
  } catch (e) { console.warn('close failed', e); return toast('Could not close the room.'); }
  showMsg('Room closed.');
}

// "End game now": jump to the final scores. From a question, the unrevealed round is dropped
// (round - 1) so it can never score; from results, the revealed round counts.
function endGameUpdate(c, st) {
  const u = { [`rooms/${c}/meta/status`]: 'ended' };
  if (st.phase === 'question') {
    // the unrevealed round never scores, and its picks stay private (rules check this flag)
    u[`rooms/${c}/rounds/${rid(st.game, st.round)}/dropped`] = true;
    u[`rooms/${c}/state`] = { phase: 'final', round: st.round - 1, game: st.game, early: true };
  } else {
    u[`rooms/${c}/state`] = { phase: 'final', round: st.round, game: st.game, early: true };
  }
  return u;
}
async function endGameNow() {
  if (!code || !S.state || !isHost()) return;
  if (S.state.phase !== 'question' && S.state.phase !== 'results') return;
  if (!confirm('End this game now for everyone? Only finished rounds will count.')) return;
  try { await update(ref(db), endGameUpdate(code, S.state)); }
  catch (e) { console.warn('end game failed', e); toast('Could not end the game.'); }
}

async function saveSetting(key, value) {
  if (!isHost()) return;
  await update(ref(db), { [`rooms/${code}/meta/${key}`]: value }).catch(() => toast('Could not save setting.'));
}

const deckHasQuestions = (t) => !!(bank && bank[t] && Object.keys(bank[t]).length);
// except: the question being skipped, which must not come straight back
function pickQuestion(except = null) {
  const deck = S.meta.deck;
  // Mixed (or a deck that has lost its questions): a random deck each round, among those that have some
  const idsOf = (t) => Object.keys((bank && bank[t]) || {}).filter((id) => id !== except);
  const live = DECKS.filter((t) => idsOf(t).length);
  if (!live.length) return { type: null, qid: null, needReset: false };
  const type = live.includes(deck) ? deck : live[randomInt(live.length)];
  const ids = idsOf(type);
  const fresh = ids.filter((id) => !S.used[id]);
  return { type, qid: (fresh.length ? fresh : ids)[randomInt((fresh.length ? fresh : ids).length)], needReset: !fresh.length };
}

// Starts a round, or (skip) swaps the question of the running one.
async function startRound(round, extra = {}, skip = null) {
  if (!bank) await loadBank();
  await serverClock();
  const { type, qid, needReset } = pickQuestion(skip);
  const item = qid && bank[type] && bank[type][qid];
  if (!item) throw new Error('question bank unavailable');
  let options;
  if (type !== 'about') options = shuffle(item.o);
  else {
    // fair draw: whoever has been an option least often this game goes first (ties at random)
    const uids = shuffle(leastShown(shuffle(slotUids()), gameRounds()));
    options = uids.length === 4 ? uids : shuffle([...uids, NOBODY]).slice(0, 4);
  }
  const game = S.state.game;
  const st = { phase: 'question', round, game };
  if (S.meta.timer > 0) st.deadline = Math.round(serverNow()) + S.meta.timer * 1000;
  const u = {
    ...extra,
    [`rooms/${code}/state`]: st,
    [`rooms/${code}/used/${qid}`]: true,
  };
  const question = { qid, type, options, at: serverTimestamp() };
  const path = `rooms/${code}/rounds/${rid(game, round)}`;
  if (skip) u[path] = { question };                       // also clears the picks and locks of the old question
  else u[`${path}/question`] = question;
  if (needReset) for (const id of Object.keys(S.used)) if (id !== qid && id !== skip) u[`rooms/${code}/used/${id}`] = null;
  await update(ref(db), u);
}

// Host: replace the current question with another one. Same round number; everyone picks again.
async function skipQuestion() {
  if (!code || !isHost() || !S.state || S.state.phase !== 'question' || !S.question || revealing) return;
  const old = S.question.qid;
  if (Object.keys(S.locked).length && !confirm('Skip this question? Picks already locked in will be cleared.')) return;
  if (!S.state || S.state.phase !== 'question' || !S.question || S.question.qid !== old) return;
  const btn = $('btn-skip');
  btn.disabled = true;
  // a double down used on this question is given back
  const extra = S.double ? { [`rooms/${code}/doubles/${S.state.game}/${S.double}`]: null } : {};
  try { await startRound(S.state.round, extra, old); }
  catch (e) { console.warn('skip failed', e); toast('Could not skip the question. Try again.'); }
  finally { btn.disabled = false; }
}

async function startGame() {
  if (slotUids().length < MIN_PLAYERS) return toast(`You need at least ${MIN_PLAYERS} players.`);
  const btn = $('btn-start');
  btn.disabled = true;
  const extra = { [`rooms/${code}/meta/status`]: 'playing' };
  try { await startRound(1, extra); } catch (e) { console.warn('start failed', e); toast('Could not start the game.'); btn.disabled = false; }
}

async function nextRound() {
  const st = S.state;
  $('btn-next').disabled = true;
  try {
    if (st.round >= S.meta.totalRounds) {
      await update(ref(db), { [`rooms/${code}/state/phase`]: 'final', [`rooms/${code}/meta/status`]: 'ended' });
    } else {
      await startRound(st.round + 1);
    }
  } catch (e) { console.warn('next round failed', e); toast('Could not continue. Try again.'); }
  finally { $('btn-next').disabled = false; }
}

async function playAgain() {
  try {
    await update(ref(db), {
      [`rooms/${code}/state`]: { phase: 'lobby', round: 0, game: S.state.game + 1 },
      [`rooms/${code}/meta/status`]: 'lobby',
    });
  } catch { return toast('Could not restart.'); }
  // free the seats of players who left during or after the last game (only possible once in the lobby)
  const u = {};
  for (const [slot, uid] of Object.entries(S.slots)) {
    if (slot === '0' || !uid || !(S.presence[uid] && S.presence[uid].left)) continue;
    u[`rooms/${code}/slots/${slot}`] = null;
    u[`rooms/${code}/players/${uid}`] = null;
  }
  if (Object.keys(u).length) await update(ref(db), u).catch(() => toast('Remove the players who left before you start.'));
}

// ---------- player actions ----------
async function doubleDown() {
  if (!code || !S.state || S.state.phase !== 'question' || !S.question || S.double || S.myDouble) return;
  const k = rid(S.state.game, S.state.round);
  $('btn-double').disabled = true;
  try {
    // both halves in one write: the rules check one per question and one per player per game
    await update(ref(db), {
      [`rooms/${code}/rounds/${k}/double`]: me,
      [`rooms/${code}/doubles/${S.state.game}/${me}`]: k,
    });
  } catch {
    toast(S.double ? `${nameOf(S.double)} got there first!` : 'Too late to double down.');
  } finally {
    $('btn-double').disabled = false;
    render();
  }
}
async function lockIn() {
  if (selected === null || !S.question || S.state.phase !== 'question') return;
  const k = rid(S.state.game, S.state.round);
  const q = S.question.qid;
  $('btn-lock').disabled = true;
  try {
    // One single, permanent write: pick + locked flag together.
    await update(ref(db), {
      [`rooms/${code}/rounds/${k}/picks/${me}`]: { option: selected, at: serverTimestamp(), qid: S.question.qid },
      [`rooms/${code}/rounds/${k}/locked/${me}`]: true,
    });
  } catch {
    // no message when the question was skipped under our finger: that has its own
    if (S.question && S.question.qid === q) toast('Too late, or already locked in.');
    render();
  }
}

async function leaveRoom() {
  const c = code;
  if (!c || isHost()) return;
  const inLobby = S.state && S.state.phase === 'lobby';
  const midGame = S.state && (S.state.phase === 'question' || S.state.phase === 'results');
  if (midGame && !confirm('Leave this game? You can come back with the room code until it ends.')) return;
  const slot = Object.keys(S.slots).find((k) => S.slots[k] === me);
  if (inLobby && slot) {
    // give the seat back (rules allow this only in the lobby); you can ask to join again later
    leaving = true;
    try {
      await onDisconnect(ref(db, `rooms/${c}/presence/${me}`)).cancel().catch(() => {});
      await update(ref(db), {
        [`rooms/${c}/slots/${slot}`]: null,
        [`rooms/${c}/players/${me}`]: null,
        [`rooms/${c}/presence/${me}`]: null,
      });
    } catch (e) {
      // e.g. the host started the game at the same moment: we are still seated, so stay in the room
      console.warn('leave failed', e);
      leaving = false;
      if (code === c) { setupPresence(); render(); }
      return toast('Could not leave (the game may have started).');
    }
  } else {
    // mid-game or final screen: keep the seat so your rounds still count and you can come back.
    // "left" tells the host's app not to wait for you, and to free the seat before the next game.
    leaving = true;
    await onDisconnect(ref(db, `rooms/${c}/presence/${me}`)).cancel().catch(() => {});
    await update(ref(db), { [`rooms/${c}/presence/${me}`]: { online: false, lastSeen: serverTimestamp(), left: true } }).catch(() => {});
  }
  exitRoom();
  screen('home');
}

async function share() {
  const url = new URL(location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', code);
  const text = `Join my Concur game! Room ${code}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Concur', text, url: url.toString() }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(url.toString()); toast('Link copied!'); }
  catch { toast(url.toString()); }
}

// ---------- confetti (self-written, no libraries) ----------
function confetti() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const c = $('confetti');
  const ctx = c.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  c.width = innerWidth * dpr; c.height = innerHeight * dpr;
  ctx.scale(dpr, dpr);
  const colors = ['#f43f5e', '#f59e0b', '#10b981', '#3b82f6', '#a855f7', '#facc15'];
  const parts = Array.from({ length: 140 }, () => ({
    x: innerWidth / 2 + (Math.random() - 0.5) * 80, y: innerHeight * 0.35,
    vx: (Math.random() - 0.5) * 12, vy: -Math.random() * 13 - 4,
    r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.3,
    w: 6 + Math.random() * 6, h: 4 + Math.random() * 4, color: colors[randomInt(colors.length)],
  }));
  c.classList.add('on');
  const start = performance.now();
  const frame = (t) => {
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of parts) {
      p.vy += 0.35; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r);
      ctx.fillStyle = p.color; ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); ctx.restore();
    }
    if (t - start < 2600) requestAnimationFrame(frame);
    else { ctx.clearRect(0, 0, innerWidth, innerHeight); c.classList.remove('on'); }
  };
  requestAnimationFrame(frame);
}

// ---------- wire up ----------
$('btn-create').addEventListener('click', createGame);
$('btn-join').addEventListener('click', joinGame);
$('btn-cancel-wait').addEventListener('click', cancelWait);
$('btn-share').addEventListener('click', share);
$('btn-start').addEventListener('click', startGame);
$('btn-lock').addEventListener('click', lockIn);
$('btn-double').addEventListener('click', doubleDown);
const soundBtn = $('btn-sound');
const paintSound = () => { soundBtn.textContent = isMuted() ? '🔇' : '🔊'; soundBtn.setAttribute('aria-label', isMuted() ? 'Sound off' : 'Sound on'); };
paintSound();
soundBtn.addEventListener('click', () => { setMuted(!isMuted()); paintSound(); });
$('btn-force').addEventListener('click', () => {
  if (slotUids().filter((u) => S.locked[u]).length >= 2) reveal();
});
$('btn-next').addEventListener('click', nextRound);
$('btn-skip').addEventListener('click', skipQuestion);
$('btn-end-q').addEventListener('click', endGameNow);
$('btn-end-r').addEventListener('click', endGameNow);
$('btn-again').addEventListener('click', playAgain);
$('btn-leave').addEventListener('click', leaveRoom);
$('btn-close').addEventListener('click', closeRoom);
$('btn-close2').addEventListener('click', closeRoom);
$('btn-leave2').addEventListener('click', leaveRoom);
$('btn-leave-q').addEventListener('click', leaveRoom);
$('btn-leave-r').addEventListener('click', leaveRoom);
$('btn-home').addEventListener('click', () => { exitRoom(); screen('home'); });
$('set-deck').addEventListener('change', (e) => saveSetting('deck', e.target.value));
$('set-rounds').addEventListener('change', (e) => saveSetting('totalRounds', Number(e.target.value)));
$('set-timer').addEventListener('change', (e) => saveSetting('timer', Number(e.target.value)));
$('join-code').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, ''); });
$('join-pin').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^0-9]/g, ''); });
document.querySelectorAll('#options .opt').forEach((b) => b.addEventListener('click', () => {
  if (b.disabled) return;
  selected = Number(b.dataset.i);
  selectedFor = `${code}:${roundKey}:${S.question && S.question.qid}`;
  render();
}));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !me) return;
  goOnline(db);
  if (code && S.meta) { roundKey = null; for (const u of roundUnsubs) u(); roundUnsubs = []; enterRoom(code); }
});
setInterval(() => { if (code && S.meta) renderBanner(); }, 5000);
