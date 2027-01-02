// Generates database.rules.json. Rules have no functions, so shared conditions
// are built here as strings and inlined. Run: node rules/build-rules.mjs
import { writeFileSync } from 'node:fs';

const DAY = 86400000;
const R = "root.child('rooms/' + $code)";               // pre-write room
const up = (n) => 'newData' + '.parent()'.repeat(n);     // newData ancestor
const and = (...xs) => xs.map((x) => `(${x})`).join(' && ');
const or = (...xs) => xs.map((x) => `(${x})`).join(' || ');
const oneOf = (expr, vals) => or(...vals.map((v) => `${expr} === ${JSON.stringify(v)}`));
// Seats: slot 0 is the host, 1..MAX_PLAYERS-1 are guests. Keep MAX_PLAYERS in step with public/app.js.
const MAX_PLAYERS = 12;
const SLOTS = Array.from({ length: MAX_PLAYERS }, (_, i) => String(i));
const GUEST_SLOTS = SLOTS.slice(1);
const isGuestSlot = `$slot.matches(/^(${GUEST_SLOTS.join('|')})$/)`;

const signedIn = 'auth != null';
const notExpired = `${R}.child('meta/createdAt').val() > now - ${DAY}`;
const expired = `${R}.child('meta/createdAt').val() < now - ${DAY}`;
const isMember = or(...SLOTS.map((s) => `${R}.child('slots/${s}').val() === auth.uid`));
const isHost = `${R}.child('meta/hostUid').val() === auth.uid`;
const roomMissing = `!${R}.exists()`;
const lobby = `${R}.child('meta/status').val() === 'lobby'`;
const phase = `${R}.child('state/phase').val()`;
const currentRid = `${R}.child('state/game').val() + '_' + ${R}.child('state/round').val()`;
const memberRead = and(signedIn, isMember, notExpired);
const hostAlive = and(signedIn, isHost, notExpired);
// newData-relative room at a given depth below rooms/$code
const nRoom = (d) => up(d);
const nRoot = (d) => up(d + 2);
// creation: the same multi-path update creates meta with hostUid === me
const creating = (d) => and(signedIn, roomMissing, `${nRoom(d)}.child('meta/hostUid').val() === auth.uid`);
const nameOk = "newData.isString() && newData.val().length >= 1 && newData.val().length <= 20 && newData.val().matches(/^[A-Za-z0-9 ._\u0900-\u097F-]+$/)";
const isNow = 'newData.isNumber() && newData.val() === now';
const intIn = (lo, hi) => `newData.isNumber() && newData.val() % 1 === 0 && newData.val() >= ${lo} && newData.val() <= ${hi}`;
const NO = { '.validate': false };
// status <-> phase: lobby<->lobby, playing<->question|results, ended<->final
const STATUS_MATCHES_PHASE = (ph, st) => or(
  `${ph} === 'lobby' && ${st} === 'lobby'`,
  `(${ph} === 'question' || ${ph} === 'results') && ${st} === 'playing'`,
  `${ph} === 'final' && ${st} === 'ended'`
);
const obj = (o) => ({ ...o, $other: NO });
// Question decks: type -> qid prefix. "about" options are players; the others are 4 fixed options.
const QTYPES = { about: 'a', opinion: 'o', corporate: 'c', couple: 'r', popfood: 'f', genz: 'z' };
const QID_RE = `/^[${Object.values(QTYPES).join('')}][0-9]{3}$/`;
const TIMERS = [0, 15, 20, 30, 45, 60];

// ---------- rooms/$code/meta ----------
const metaCreate = and(
  signedIn,
  roomMissing,
  "$code.matches(/^[A-HJKMNP-Z]{5}$/)",
  "newData.child('hostUid').val() === auth.uid",
  "newData.child('createdAt').val() === now",
  "newData.child('status').val() === 'lobby'",
  "newData.parent().child('slots/0').val() === auth.uid",
  `${nRoot(1)}.child('limits/' + auth.uid + '/lastRoom').val() === now`,
  or(`!root.child('limits/' + auth.uid + '/lastRoom').exists()`, `root.child('limits/' + auth.uid + '/lastRoom').val() < now - 120000`),
  // one open room per host: hostOf/{uid} must point at this room in the same write
  `${nRoot(1)}.child('hostOf/' + auth.uid).val() === $code`,
  // admin lock (set with the Firebase CLI): no new rooms at all
  "root.child('config/creationLocked').val() !== true"
);
const metaHostUpdate = and(
  hostAlive,
  "newData.child('hostUid').val() === data.child('hostUid').val()",
  "newData.child('createdAt').val() === data.child('createdAt').val()",
  "newData.child('hasPin').val() === data.child('hasPin').val()",
  "newData.child('lastRequestAt').val() === data.child('lastRequestAt').val()",
  // deck / rounds / timer can only change in the lobby
  or(
    "data.child('status').val() === 'lobby'",
    and("newData.child('deck').val() === data.child('deck').val()",
        "newData.child('totalRounds').val() === data.child('totalRounds').val()",
        "newData.child('timer').val() === data.child('timer').val()")
  )
);
const meta = obj({
  '.read': memberRead,
  '.write': or(metaCreate, metaHostUpdate),
  '.validate': "newData.hasChildren(['hostUid', 'createdAt', 'hasPin', 'status', 'deck', 'totalRounds', 'timer'])",
  hostUid: { '.validate': 'newData.isString()' },
  createdAt: { '.validate': 'newData.isNumber()' },
  hasPin: {
    '.validate': and('newData.isBoolean()', or('newData.val() === false', `${nRoot(2)}.child('roomSecrets/' + $code + '/pin').exists()`)),
  },
  status: {
    '.validate': and(oneOf('newData.val()', ['lobby', 'playing', 'ended']), STATUS_MATCHES_PHASE(`${up(2)}.child('state/phase').val()`, 'newData.val()')),
    // a player with a pending request may see whether the game is running
    '.read': and(signedIn, notExpired, `${R}.child('requests/' + auth.uid).exists()`),
  },
  deck: { '.validate': oneOf('newData.val()', [...Object.keys(QTYPES), 'mixed']) },
  totalRounds: { '.validate': oneOf('newData.val()', [5, 10, 15, 20]) },
  timer: { '.validate': oneOf('newData.val()', TIMERS) },
  lastRequestAt: {
    // Any requester may set ONLY this field, to now, together with creating their own request.
    '.write': and(
      signedIn,
      notExpired,
      'newData.val() === now',
      or('!data.exists()', 'data.val() < now - 3000'),
      `!${R}.child('requests/' + auth.uid).exists()`,
      `${up(2)}.child('requests/' + auth.uid).exists()`
    ),
    '.validate': 'newData.isNumber()',
  },
});

// ---------- slots ----------
const slotUnique = and(...SLOTS.map((s) => `$slot === '${s}' || newData.parent().child('${s}').val() !== newData.val()`));
const slotAdmit = and(
  hostAlive,
  lobby,
  isGuestSlot,
  '!data.exists()',
  'newData.isString()',
  `${R}.child('requests/' + newData.val()).exists()`,
  `!${up(2)}.child('requests/' + newData.val()).exists()`,
  `${up(2)}.child('players/' + newData.val() + '/name').val() === ${R}.child('requests/' + newData.val() + '/name').val()`,
  slotUnique
);
const slotRemove = and(
  hostAlive,
  lobby,
  isGuestSlot,
  'data.exists()',
  '!newData.exists()',
  // ban is optional: "Remove" frees the seat (they may ask again), "Ban" also blocks them
  `!${up(2)}.child('players/' + data.val()).exists()`
);
const slotCreate = and(creating(2), "$slot === '0'", 'newData.val() === auth.uid');
const slotLeave = and(
  signedIn, notExpired, lobby,
  isGuestSlot,
  'data.val() === auth.uid',
  '!newData.exists()',
  `!${up(2)}.child('players/' + auth.uid).exists()`
);
const slots = {
  '.read': memberRead,
  $slot: {
    '.write': or(slotCreate, slotAdmit, slotRemove, slotLeave),
    '.validate': `$slot.matches(/^(${SLOTS.join('|')})$/) && newData.isString()`,
  },
};

// ---------- players ----------
const inNewSlot = (uidExpr, d) => or(...GUEST_SLOTS.map((s) => `${nRoom(d)}.child('slots/${s}').val() === ${uidExpr}`));
const inAnyNewSlot = (uidExpr, d) => or(...SLOTS.map((s) => `${nRoom(d)}.child('slots/${s}').val() === ${uidExpr}`));
const players = {
  '.read': memberRead,
  $uid: obj({
    '.write': or(
      and(creating(2), '$uid === auth.uid'),
      and(
        hostAlive,
        lobby,
        '!data.exists()',
        `${R}.child('requests/' + $uid).exists()`,
        `newData.child('name').val() === ${R}.child('requests/' + $uid + '/name').val()`,
        `!${up(2)}.child('requests/' + $uid).exists()`,
        inNewSlot('$uid', 2)
      ),
      and(
        hostAlive,
        lobby,
        '$uid !== auth.uid',
        '!newData.exists()',
        `!(${inAnyNewSlot('$uid', 2)})`
      ),
      // the player leaves on their own in the lobby (not banned; may request again)
      and(
        signedIn, notExpired, lobby,
        '$uid === auth.uid',
        `${R}.child('meta/hostUid').val() !== auth.uid`,
        '!newData.exists()',
        `!(${inAnyNewSlot('$uid', 2)})`
      )
    ),
    '.validate': "newData.hasChildren(['name', 'joinedAt'])",
    name: { '.validate': nameOk },
    joinedAt: { '.validate': isNow },
  }),
};

// ---------- presence ----------
const presence = {
  '.read': memberRead,
  $uid: obj({
    '.write': and(signedIn, '$uid === auth.uid', isMember, notExpired),
    '.validate': "newData.hasChildren(['online', 'lastSeen'])",
    online: { '.validate': 'newData.isBoolean()' },
    lastSeen: { '.validate': isNow },
    // the player chose to leave (not just a lost connection): the host frees the seat before the next game
    left: { '.validate': "newData.val() === true && newData.parent().child('online').val() === false" },
  }),
};

// ---------- requests ----------
const hasPin = `${R}.child('meta/hasPin').val() === true`;
const requestCreate = and(
  signedIn,
  '$uid === auth.uid',
  '!data.exists()',
  notExpired,
  lobby,
  `!${R}.child('banned/' + auth.uid).exists()`,
  `!(${isMember})`,
  or(`!(${hasPin})`, `newData.child('pin').val() === root.child('roomSecrets/' + $code + '/pin').val()`),
  `${nRoot(2)}.child('limits/' + auth.uid + '/lastJoin').val() === now`,
  `${up(2)}.child('meta/lastRequestAt').val() === now`
);
const requests = {
  '.read': hostAlive,
  $uid: obj({
    '.read': and(signedIn, '$uid === auth.uid', notExpired),
    '.write': or(requestCreate, and(hostAlive, '!newData.exists()'), and(signedIn, '$uid === auth.uid', '!newData.exists()')),
    '.validate': "newData.hasChildren(['name', 'at'])",
    name: { '.validate': nameOk },
    at: { '.validate': isNow },
    pin: { '.validate': "newData.isString() && newData.val().matches(/^[0-9]{4}$/)" },
  }),
};

// ---------- banned ----------
const banned = {
  $uid: {
    '.read': and(signedIn, or('$uid === auth.uid', isHost), notExpired),
    '.write': and(hostAlive, '$uid !== auth.uid', '!data.exists()', 'newData.val() === true'),
    '.validate': 'newData.val() === true',
  },
};

// ---------- state ----------
const oP = "data.child('phase').val()", nP = "newData.child('phase').val()";
const oR = "data.child('round').val()", nR = "newData.child('round').val()";
const oG = "data.child('game').val()", nG = "newData.child('game').val()";
const sameRG = and(`${nR} === ${oR}`, `${nG} === ${oG}`);
// the host plus at least 2 guests
const threePlus = `${GUEST_SLOTS.map((s) => `(${up(1)}.child('slots/${s}').exists() ? 1 : 0)`).join(' + ')} >= 2`;
const transition = or(
  // creation
  and('!data.exists()', `${nP} === 'lobby'`, `${nR} === 0`, `${nG} === 1`),
  // no phase/round/game change (e.g. host re-writing the same state)
  and(`${nP} === ${oP}`, sameRG),
  // lobby -> question: round 1 of the same game, at least 3 players
  and(`${oP} === 'lobby'`, `${nP} === 'question'`, `${nR} === 1`, `${nG} === ${oG}`, threePlus),
  // question -> results: same round
  and(`${oP} === 'question'`, `${nP} === 'results'`, sameRG),
  // results -> question: only the NEXT round (never the same or an earlier one)
  and(`${oP} === 'results'`, `${nP} === 'question'`, `${nR} === ${oR} + 1`, `${nG} === ${oG}`),
  // results -> final: same round
  and(`${oP} === 'results'`, `${nP} === 'final'`, sameRG),
  // question -> final ("End game now"): the unrevealed round is dropped (round - 1), so it never scores
  and(`${oP} === 'question'`, `${nP} === 'final'`, `${nR} === ${oR} - 1`, `${nG} === ${oG}`, "newData.child('early').val() === true",
      `${up(1)}.child('rounds/' + ${oG} + '_' + ${oR} + '/dropped').val() === true`),
  // final -> lobby: a new game, round 0
  and(`${oP} === 'final'`, `${nP} === 'lobby'`, `${nR} === 0`, `${nG} === ${oG} + 1`)
);
// Once the timer is over (and picks are closed) any player may reveal, so a sleeping host phone cannot
// freeze the round. Nothing but the phase may change.
const timeUpReveal = and(
  signedIn, isMember, notExpired,
  `${oP} === 'question'`, `${nP} === 'results'`, sameRG,
  `${R}.child('meta/timer').val() > 0`,
  "data.child('deadline').isNumber()",
  "newData.child('deadline').val() === data.child('deadline').val()",
  "now > data.child('deadline').val() + 2000"
);
const state = obj({
  '.read': memberRead,
  '.write': or(and(creating(1)), hostAlive, timeUpReveal),
  '.validate': and(
    "newData.hasChildren(['phase', 'round', 'game'])",
    transition,
    STATUS_MATCHES_PHASE(nP, `${up(1)}.child('meta/status').val()`)
  ),
  phase: { '.validate': oneOf('newData.val()', ['lobby', 'question', 'results', 'final']) },
  round: { '.validate': and(intIn(0, 20), `newData.val() <= ${up(2)}.child('meta/totalRounds').val()`) },
  deadline: { '.validate': 'newData.isNumber()' },
  game: { '.validate': intIn(1, 100000) },
  // set when a game was ended early; only allowed on the final screen
  early: { '.validate': "newData.val() === true && newData.parent().child('phase').val() === 'final'" },
});

// ---------- used ----------
const used = {
  '.read': memberRead,
  $qid: {
    '.write': hostAlive,
    '.validate': `$qid.matches(${QID_RE}) && newData.val() === true`,
  },
};

// ---------- rounds ----------
// question at depth 2 below rooms/$code/rounds/$rid -> room is up(3) from question
const qType = "newData.child('type').val()";
const qid = "newData.child('qid').val()";
const optPairs = [];
for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++)
  optPairs.push(`newData.child('options/${i}').val() !== newData.child('options/${j}').val()`);
const question = obj({
  '.read': memberRead,
  '.write': and(
    hostAlive,
    '!data.exists()',
    `${up(3)}.child('state/game').val() + '_' + ${up(3)}.child('state/round').val() === $rid`,
    `root.child('questionBank/' + ${qType} + '/' + ${qid}).exists()`
  ),
  '.validate': and("newData.hasChildren(['qid', 'type', 'options', 'at'])", ...optPairs),
  qid: { '.validate': `newData.isString() && newData.val().matches(${QID_RE})` },
  type: {
    // the type must match the qid's prefix (see QTYPES)
    '.validate': or(...Object.entries(QTYPES).map(([t, p]) =>
      `newData.val() === '${t}' && newData.parent().child('qid').val().beginsWith('${p}')`)),
  },
  at: { '.validate': isNow },
  options: {
    '.validate': "newData.hasChildren(['0', '1', '2', '3'])",
    $i: {
      '.validate': and(
        '$i.matches(/^[0-3]$/)',
        'newData.isString()',
        or(
          and(
            // 4-option decks: every option must be one of that bank question's own options
            "newData.parent().parent().child('type').val() !== 'about'",
            or(...[0, 1, 2, 3].map((k) => `newData.val() === root.child('questionBank/' + newData.parent().parent().child('type').val() + '/' + newData.parent().parent().child('qid').val() + '/o/${k}').val()`))
          ),
          and(
            "newData.parent().parent().child('type').val() === 'about'",
            or("newData.val() === 'NOBODY'", ...SLOTS.map((s) => `newData.val() === ${R}.child('slots/${s}').val()`))
          )
        )
      ),
    },
  },
});

const timerOk = or(`${R}.child('meta/timer').val() === 0`, `now < ${R}.child('state/deadline').val() + 2000`);
const pickWindow = and(
  signedIn,
  '$uid === auth.uid',
  isMember,
  notExpired,
  '!data.exists()',
  `${phase} === 'question'`,
  `${currentRid} === $rid`,
  `${R}.child('rounds/' + $rid + '/question').exists()`,
  timerOk
);
// Double down: one player per question (first come, first served) and one per player per game.
// rounds/$rid/double = uid, written together with doubles/{game}/{uid} = $rid.
const doubleWrite = and(
  signedIn, isMember, notExpired,
  '!data.exists()',
  'newData.val() === auth.uid',
  `${phase} === 'question'`,
  `${currentRid} === $rid`,
  `${R}.child('rounds/' + $rid + '/question').exists()`,
  timerOk,
  `${up(3)}.child('doubles/' + ${R}.child('state/game').val() + '/' + auth.uid).val() === $rid`
);
const doubles = {
  '.read': memberRead,
  $game: {
    $uid: {
      '.write': or(
        and(
          signedIn, '$uid === auth.uid', isMember, notExpired,
          '!data.exists()',
          `${R}.child('state/game').val() + '' === $game`,
          `${up(3)}.child('rounds/' + newData.val() + '/double').val() === auth.uid`
        ),
        // the host skips the question it was used on: the player gets it back
        and(
          hostAlive,
          '!newData.exists()',
          `data.val() === ${currentRid}`,
          `${phase} === 'question'`,
          `!${up(3)}.child('rounds/' + data.val() + '/double').exists()`,
          `${up(3)}.child('rounds/' + data.val() + '/question/qid').val() !== ${R}.child('rounds/' + data.val() + '/question/qid').val()`
        )
      ),
      '.validate': `newData.val() === ${currentRid}`,
    },
  },
};
// "Skip question" (host only): the whole current round node is replaced by a different question in one
// write. Nothing else may survive: picks and locks go, and a double down on it is handed back.
// This write also covers the paths below $rid, so every part of the new question is checked here.
const nQ = "newData.child('question')";
const nBank = `root.child('questionBank/' + ${nQ}.child('type').val() + '/' + ${nQ}.child('qid').val())`;
const skipOptions = and(...[0, 1, 2, 3].map((i) => {
  const v = `${nQ}.child('options/${i}').val()`;
  return or(
    and(`${nQ}.child('type').val() !== 'about'`, or(...[0, 1, 2, 3].map((k) => `${v} === ${nBank}.child('o/${k}').val()`))),
    and(`${nQ}.child('type').val() === 'about'`, or(`${v} === 'NOBODY'`, ...SLOTS.map((s) => `${v} === ${R}.child('slots/${s}').val()`)))
  );
}));
const skipQuestion = and(
  hostAlive,
  `${phase} === 'question'`,
  `${currentRid} === $rid`,
  `${up(2)}.child('state/phase').val() === 'question'`,
  `${up(2)}.child('state/game').val() + '_' + ${up(2)}.child('state/round').val() === $rid`,
  "data.child('question').exists()",
  `${nQ}.child('qid').val() !== data.child('question/qid').val()`,
  `${nQ}.child('at').val() === now`,
  `${nBank}.exists()`,
  ...['picks', 'locked', 'double', 'dropped'].map((k) => `!newData.child('${k}').exists()`),
  or("!data.child('double').exists()", `!${up(2)}.child('doubles/' + ${R}.child('state/game').val() + '/' + data.child('double').val()).exists()`),
  skipOptions
);
const picksReadable = and(
  or(`${currentRid} !== $rid`, `${phase} === 'results'`, `${phase} === 'final'`),
  // a round abandoned by "End game now" was never revealed: its picks stay private forever
  `!${R}.child('rounds/' + $rid + '/dropped').exists()`
);
const rounds = {
  $rid: obj({
    '.write': skipQuestion,
    question,
    // set only by the host, only for the current round, only in the same write that ends the game early
    dropped: {
      '.read': memberRead,
      '.write': and(hostAlive, '!data.exists()', `${phase} === 'question'`, `${currentRid} === $rid`, `${up(3)}.child('state/phase').val() === 'final'`),
      '.validate': 'newData.val() === true',
    },
    double: { '.read': memberRead, '.write': doubleWrite, '.validate': 'newData.isString()' },
    locked: {
      '.read': memberRead,
      $uid: {
        '.write': and(pickWindow, `${up(2)}.child('picks/' + $uid + '/option').exists()`),
        '.validate': 'newData.val() === true',
      },
    },
    picks: {
      '.read': and(memberRead, picksReadable),
      $uid: obj({
        '.read': and(signedIn, '$uid === auth.uid'),
        '.write': and(pickWindow, `${up(2)}.child('locked/' + $uid).val() === true`),
        '.validate': "newData.hasChildren(['option', 'at'])",
        option: { '.validate': intIn(0, 3) },
        // the question this pick was made for: a pick that crosses a "Skip question" is refused
        qid: { '.validate': `newData.val() === ${R}.child('rounds/' + $rid + '/question/qid').val()` },
        at: { '.validate': isNow },
      }),
    },
  }),
};

// ---------- assemble ----------
const rules = {
  rules: obj({
    questionBank: {
      '.read': signedIn,
      $type: { $qid: {} },
    },
    // Admin switches (written only with the Firebase CLI / console, which bypass rules).
    config: obj({
      creationLocked: { '.read': signedIn },
    }),
    // hostOf/{uid} = code of the one room this user hosts.
    hostOf: {
      $uid: {
        '.read': and(signedIn, '$uid === auth.uid'),
        '.write': or(
          // set together with creating that room; any previous room must be gone or expired
          and(
            signedIn,
            '$uid === auth.uid',
            'newData.isString()',
            `${up(2)}.child('rooms/' + newData.val() + '/meta/hostUid').val() === auth.uid`,
            `!root.child('rooms/' + newData.val()).exists()`,
            or('!data.exists()', `!root.child('rooms/' + data.val()).exists()`, `root.child('rooms/' + data.val() + '/meta/createdAt').val() < now - ${DAY}`)
          ),
          // cleared once the room it points to no longer exists (after this write)
          and(signedIn, '!newData.exists()', `!${up(2)}.child('rooms/' + data.val()).exists()`)
        ),
        '.validate': "newData.isString() && newData.val().matches(/^[A-HJKMNP-Z]{5}$/)",
      },
    },
    roomIndex: {
      '.read': and(signedIn, 'query.orderByValue === true', 'query.limitToFirst <= 20'),
      '.indexOn': ['.value'],
      $code: {
        '.write': or(
          and(signedIn, '!data.exists()', roomMissing, "$code.matches(/^[A-HJKMNP-Z]{5}$/)", `${up(2)}.child('rooms/' + $code + '/meta/hostUid').val() === auth.uid`),
          and(signedIn, '!newData.exists()', or(`data.val() < now - ${DAY}`, `!${up(2)}.child('rooms/' + $code).exists()`))
        ),
        '.validate': isNow,
      },
    },
    roomSecrets: {
      $code: obj({
        '.read': and(signedIn, isHost, notExpired),
        '.write': or(
          and(signedIn, '!data.exists()', roomMissing, `${up(2)}.child('rooms/' + $code + '/meta/hostUid').val() === auth.uid`),
          and(signedIn, '!newData.exists()', or(expired, `!${up(2)}.child('rooms/' + $code).exists()`))
        ),
        pin: { '.validate': "newData.isString() && newData.val().matches(/^[0-9]{4}$/)" },
      }),
    },
    limits: {
      $uid: obj({
        '.read': and(signedIn, '$uid === auth.uid'),
        lastRoom: {
          '.write': and(signedIn, '$uid === auth.uid', 'newData.val() === now', or('!data.exists()', 'data.val() < now - 120000')),
          '.validate': 'newData.isNumber()',
        },
        lastJoin: {
          '.write': and(signedIn, '$uid === auth.uid', 'newData.val() === now', or('!data.exists()', 'data.val() < now - 10000')),
          '.validate': 'newData.isNumber()',
        },
      }),
    },
    rooms: {
      $code: obj({
        '.write': or(
          and(signedIn, '!newData.exists()', expired),
          and(signedIn, '!newData.exists()', isHost, `!${up(2)}.child('hostOf/' + auth.uid).exists()`)
        ),
        meta,
        slots,
        players,
        presence,
        requests,
        banned,
        state,
        used,
        rounds,
        doubles,
      }),
    },
  }),
};

writeFileSync(new URL('../database.rules.json', import.meta.url), JSON.stringify(rules, null, 2) + '\n');
console.log('wrote database.rules.json');
