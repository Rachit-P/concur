# Build & Deploy: "Concur" v1 — a free "think like the crowd" party game

> **How to use this file:** Do Part A yourself (about 15 minutes, mostly clicking). Then open a terminal in an empty folder, start Claude Code, and say:
> **"Read PSYCH_GAME_BUILD.md and execute Part B end to end."**

**What v1 is:** a 4-player test build. Every question has 4 options, and everyone secretly picks the one they think most of the group will pick. If one option gets the most picks, the players who chose it each score a point. A tie for the top spot, or everyone picking the same option, scores nothing. v1 includes **all** the planned security. Version 2 only adds game features (listed at the end).

---

## PART A — Manual setup (you do this once)

### A1. Install the tools Claude Code will use
On your laptop:
- **Node.js 18+** — https://nodejs.org
- **Git** — https://git-scm.com
- **GitHub CLI** — https://cli.github.com
- **Firebase CLI** — `npm install -g firebase-tools`
- **Java 11+** — needed for the Firebase local test emulator: https://adoptium.net

### A2. Give Claude Code access (log in once; Claude Code reuses these sessions)
```bash
gh auth login        # GitHub.com → HTTPS → Login with a web browser
firebase login       # the same Google account as your Firebase project
gh auth status && firebase projects:list   # both should work
```
You never paste passwords or tokens into Claude Code. It uses these logged-in sessions.

### A3. Firebase project `concur` (free Spark plan)
1. Project created ✅. Note the exact **Project ID** (Project settings → General). It may have a suffix, like `concur-1a2b3`.
2. **Build → Realtime Database → Create Database** → location **asia-southeast1 (Singapore)** → **locked mode**.
3. **Build → Authentication → Get started → Sign-in method → Anonymous → Enable.**
4. **Stay on Spark. Never upgrade to Blaze and never add a card.** The worst a bot attack can do on Spark is pause the game until next month. It can never create a bill.

### A4. GitHub repo `concur`
Repo created ✅. It must be **Public** (Pages is free for public repos) and empty.

### A5. reCAPTCHA key for App Check (bot protection, about 3 minutes)
1. https://www.google.com/recaptcha/admin/create (or reCAPTCHA in Google Cloud Console for the same project) → **reCAPTCHA v3** (or **Enterprise** if that's what the console offers) → domains: `<your-github-username>.github.io` and `localhost`.
2. Copy the **site key** (public) and the **secret key** (private).
3. Firebase Console → **App Check → Apps** → your web app → reCAPTCHA → paste the **secret key** → Save. If no web app is listed yet, Claude Code will pause after creating it (B1) and ask you to do this then.
4. If the provider settings show a **minimum score / risk threshold**, set it to **0.5**. If there's a **token TTL**, set it to **1 hour**.
5. **Don't click "Enforce" yet.** Claude Code tells you when (B9).
6. ⚠️ The secret key goes **only** into the Firebase console. Never paste it into chat, code or the repo.

### A6. Values for Claude Code
```
FIREBASE_PROJECT_ID = concur        # exact Project ID from Firebase → Project settings (may have a suffix)
GITHUB_USER         = <your-github-username>
GITHUB_REPO         = concur
GAME_TITLE          = Concur
RECAPTCHA_SITE_KEY  = <public site key from A5>   # site key only, NEVER the secret key
RECAPTCHA_TYPE      = v3                          # or "enterprise"
```

---

## PART B — Instructions for Claude Code (execute end to end)

You are building and deploying **Concur v1**, a 4-player multiple-choice party game where players score by picking the option most others pick. Use the values from A6. Work in the current (empty) directory. Don't ask for confirmation between steps. Stop only when a command fails in a way you can't fix, or when a manual console action from the user is truly required. In that case, say exactly what to click, then wait.

**Guiding principle:** the browser is never trusted. Every rule about who can read or write what, when, and how much is enforced in `database.rules.json` and covered by an automated test. The UI just mirrors those rules.

### B0. Preflight
- Run `gh auth status`, `firebase projects:list`, `node -v` (18+), `java -version` (11+) and `git --version`. If any fail, stop and name the Part A step to redo.
- Confirm that FIREBASE_PROJECT_ID is in the project list (if the ID has a suffix, use the real one), and run `gh repo view $GITHUB_USER/$GITHUB_REPO`.

### B1. Firebase web config
- `firebase apps:list WEB --project $FIREBASE_PROJECT_ID`. If there are none: `firebase apps:create WEB "concur-web" --project $FIREBASE_PROJECT_ID`, then **pause and ask the user to finish A5 step 3** for this app.
- `firebase apps:sdkconfig WEB <appId> --project $FIREBASE_PROJECT_ID` → save it into `public/firebase-config.js` as `export const firebaseConfig = {...}`. Make sure `databaseURL` is there. If it isn't, find it with `firebase database:instances:list`.
- The web config is public by design. Security comes from the rules, auth and App Check.

### B2. Project layout
```
public/                     # the only folder that's published
  index.html                # markup only: NO inline <script>, NO inline style="" attributes, NO on* handlers
  app.js                    # game logic (ES module)
  scoring.js                # pure scoring function (shared with tests)
  styles.css
  firebase-config.js
  vendor/firebase.bundle.js # self-hosted Firebase SDK (see B5)
  manifest.json, icon.svg
seed/questions.json         # question bank, uploaded to the database
database.rules.json
firebase.json               # { "database": { "rules": "database.rules.json" }, "emulators": { "auth": {"port":9099}, "database": {"port":9000}, "ui": {"enabled": false} } }
.firebaserc
tests/                      # unit, rules, spam and end-to-end tests
.github/workflows/pages.yml # publishes public/ to GitHub Pages
README.md
```
No frameworks. The only build step is the one-time vendor bundle in B5.

### B3. Game rules v1 (implement exactly)

**Players and joining**
- **Max 4 players in total, including the host.** The game can start with 3 or 4 approved players (4 is the intended test).
- Home screen: **Create game** (enter your name) or **Join game** (name + room code, plus a PIN if the room has one).
- Room code: **5 letters** from `ABCDEFGHJKMNPQRSTUVWXYZ` (no I, L or O), about 4.9 million combinations, generated with `crypto.getRandomValues`. Retry if the code is taken.
- **Optional 4-digit room PIN**, set by the host when creating the room (default: on, randomly generated, shown to the host so they can share it alongside the code).
- **Manual approval only:** joining creates a **join request**. The host's lobby shows requests with the name and **✅ Admit / ❌ Reject / 🚫 Ban** buttons. There is no auto-approve. A pending player sees "Waiting for the host to let you in…" and can't read anything else in the room.
- Removing or banning a player adds their uid to the room's ban list, and they can never request to join that room again.
- Once the game has started, new join requests are refused.
- Share button: `navigator.share` with `?room=CODE` (the PIN is never put in the link), falling back to copying the link. Opening a `?room=CODE` link fills in the code.
- Anonymous sign-in on every device. Store `{room, name}` in localStorage so a player who refreshes rejoins. Because the uid stays the same, they keep their seat.
- Track online status with `onDisconnect()` and grey out offline players. If the host is offline for more than 60 s, show "Host disconnected" to everyone. There's no automatic host transfer in v1: the host just reopens the page to continue.

**Lobby (host settings)**
- Deck: **About Us** ("Who's most likely to…", where the options are the players), **Opinions** (fixed 4 options) or **Mixed** (default).
- Rounds: 5, 10 (default) or 15. Pick timer: 20 s (default), 30 s or off.

**Round flow** (`state.phase`: `lobby` → `question` → `results` → … → `final`)
1. **question:** the host's client picks an unused random question from the question bank (B4) and writes it to the round.
   - *Opinions:* the 4 options are the question's options, shuffled.
   - *About Us:* the 4 options are the **uids of the approved players**, shown as their names and shuffled. With 3 players, the 4th option is the special value `"NOBODY"`, shown as "Nobody, honestly".
   - Each player taps an option and then **Lock in**. Locking in is a **single, permanent write**: nothing is written before it, and it can't be changed after. Show "🔒 X of Y locked in" with no pick details.
   - The round moves to results when every approved online player has locked in, or the timer runs out (the host's client watches both). The host can also **Force reveal** once 2 or more players have locked in.
2. **results:** picks become readable. Every client calculates the result itself (see scoring), animates the bar for each option, and shows who picked what.
3. Host taps **Next round**. After the last round → **final**: podium, full scoreboard, **Play again** (same players and room, with a new game counter so scores reset).

**Scoring (pure function in `scoring.js`, unit-tested)**
```
scoreRound(picks: {uid: optionIndex}) → { counts[4], winningOption | null, reason, winners[] }
```
- Count only players who locked in.
- Fewer than 2 picks → nobody scores (`reason: "too_few"`).
- Everyone who picked chose the same option → nobody scores (`"unanimous"`, shown as "🐑 Total hive mind! No points.").
- Exactly one option has the highest count → every player who chose it gets **+1** (`"crowd"`, shown as "🎯 Crowd pick: …").
- Two or more options tie for the highest count → nobody scores (`"split"`, shown as "🤝 Split crowd! No points.").
- Unit tests at minimum: 3–1 (the 3 score), 4–0 (nobody), 2–2 (nobody), 2–1–1 (the 2 score), 1–1–1–1 (nobody), 2–1 with 3 players (the 2 score), 1–1–1 (nobody), a single pick (nobody), no picks (nobody).

**Anti-cheat by design:** there is **no stored score anywhere**. Every client calculates the scoreboard by running `scoreRound` over the revealed picks of every finished round in the current game. The host only controls *when* phases change, never *what the results are*. Picks can only be written by their owner, once, and they're unreadable to everyone (the host included) until `results`. Questions can't be changed once written and must come from the question bank, which the rules check.

### B4. Questions: seeded from JSON (no random generator in v1)
- Create `seed/questions.json`:
```json
{
  "about":   { "a001": { "q": "Who's most likely to reply 'on my way' while still in bed?" }, "...": {} },
  "opinion": { "o001": { "q": "Best chai-time snack?", "o": ["Parle-G", "Samosa", "Bread pakora", "Rusk"] }, "...": {} }
}
```
- **About:** at least 60 questions. **Opinion:** at least 60 items with exactly 4 options each.
  - Audience: young adults in India. Use college/office/family/Bollywood/cricket/food/WhatsApp-group humour.
  - Keep it playful, never hurtful: nothing explicit, no slurs, nothing about appearance, weight, caste, religion, money troubles or relationships.
  - In opinion questions, all 4 options should be believable favourites, so the crowd's pick isn't obvious.
  - Length limits: question ≤ 150 characters, option ≤ 40 characters, IDs match `^[ao][0-9]{3}$`.
- Write `tests/validate-questions.mjs` to check the schema, the lengths, that there are no duplicate questions, and that every opinion has exactly 4 unique options. Run it before seeding.
- Seed it: `firebase database:set /questionBank seed/questions.json --project $FIREBASE_PROJECT_ID --force`. The CLI uses admin rights, so the rules don't block it.
- Clients can **read** `questionBank` (signed in, App Check verified) but can **never write** to it. To change questions later, edit the JSON and run the same command again. No redeploy is needed.

### B5. Self-hosted Firebase SDK (no third-party JavaScript at runtime)
- Run `npm i -D firebase esbuild` (find the current stable version with `npm view firebase version` and pin it exactly).
- Create `tests/vendor-entry.js`, which re-exports only what's used: `initializeApp`; `initializeAppCheck`, `ReCaptchaV3Provider` / `ReCaptchaEnterpriseProvider`; `getAuth`, `signInAnonymously`, `onAuthStateChanged`; and `getDatabase`, `ref`, `get`, `set`, `update`, `remove`, `onValue`, `onDisconnect`, `serverTimestamp`, `query`, `orderByValue`, `limitToFirst`, `connectDatabaseEmulator`, `connectAuthEmulator`.
- Bundle it: `npx esbuild tests/vendor-entry.js --bundle --format=esm --minify --outfile=public/vendor/firebase.bundle.js`. Commit the output, and record the Firebase version and the file's SHA-256 in the README.
- The only remaining third-party script is Google's reCAPTCHA, which App Check needs and can't be self-hosted.

### B6. Security rules (`database.rules.json`)

**Data model**
```
questionBank/{about|opinion}/{qid}          read: signed-in; write: never
roomIndex/{code}: createdAt                 read: signed-in (timestamps only); write: by the room's creator, or delete when older than 24 h
roomSecrets/{code}: { pin }                 read: the room's host only; write: host at creation only
limits/{uid}: { lastRoom, lastJoin }        read/write: that uid only, with the rate-limit checks below
rooms/{code}/
  meta:     { hostUid, createdAt, hasPin, status: "lobby"|"playing"|"ended",
              deck, totalRounds, timer, game, lastRequestAt }
  slots/{0..3}: uid                         # fixed seats = hard cap of 4; slot 0 = host
  players/{uid}: { name, joinedAt }
  presence/{uid}: { online, lastSeen }
  requests/{uid}: { name, at, pin? }
  banned/{uid}: true
  state:    { phase, round, deadline, game }
  used/{qid}: true
  rounds/{game}_{r}/
    question: { qid, type: "about"|"opinion", options: [4], at }
    locked/{uid}: true
    picks/{uid}: { option: 0..3, at }
```

**Rules to enforce (every one of these gets a test in B8)**
1. **Global:** `auth != null` for everything. No `.read` or `.write` at the root, `rooms/`, `roomIndex/` (list allowed only for the cleanup query; it only holds timestamps), `roomSecrets/` or `limits/`. `"$other": { ".validate": false }` at **every** level, so unexpected keys can't be written.
2. **Membership** helper (repeated inline, since rules have no functions): a user counts as a member of `$code` if one of `slots/0..3` equals `auth.uid`. Only members can read `meta`, `slots`, `players`, `presence`, `state` and `rounds`. Non-members can only read **their own** `requests/{uid}` (to see if they're still waiting) and `banned/{auth.uid}`.
3. **Room creation:** only if the room doesn't exist, `meta.hostUid === auth.uid`, `slots/0 === auth.uid`, `createdAt === now`, and `status === "lobby"`. The code must match `^[A-HJKMNP-Z]{5}$`. Create the room, `roomIndex`, `roomSecrets` and `limits/{uid}/lastRoom` in **one multi-path update**. The rule checks that `limits/{uid}/lastRoom` is being set to `now` and that its previous value is missing or more than **120 s** old.
4. **Join requests:**
   - Only allowed if `status === "lobby"`, the user isn't in `banned`, and isn't already a member.
   - `name` must be 1–20 characters and match `^[\p{L}\p{N} ._-]+$`. (If the rules' regex doesn't support `\p`, use `^[A-Za-z0-9 ._\u0900-\u097F-]+$`.)
   - If `meta.hasPin`, the request's `pin` must equal `root.child('roomSecrets/'+$code+'/pin').val()`. The rules can read secrets that clients can't.
   - **Rate limits:** `limits/{uid}/lastJoin` is updated in the same write and must be more than **10 s** old. `meta.lastRequestAt` is also updated in the same write (any requester may set **only** this field, to `now`) and must be more than **3 s** old, which stops a flood against one room. A user can only have one request per room.
5. **Admitting a player** (host only): one multi-path update that writes `slots/{n}` (n from 1 to 3, and only if that slot is empty), `players/{uid}` (name copied from the request) and deletes `requests/{uid}`. A slot can only hold a uid that has a pending request. With only 4 slot keys (`$slot` matching `^[0-3]$`), a 5th player is impossible.
6. **Reject/ban** (host only): delete the request and, for a ban, write `banned/{uid}: true`. Removing a player in the lobby clears their slot and player entry and adds them to `banned`. Only the host can write `banned`, and only to add entries.
7. **Host-only writes:** `meta` (except `lastRequestAt`), `state` and `rounds/*/question`. A non-host can never write these.
8. **Questions must come from the bank and can't be changed:** `rounds/$rid/question` can only be written if it doesn't exist yet, `qid` exists in `questionBank/{type}`, and `at === now`.
   - For `opinion`, each `options[i]` must be one of that question's 4 options.
   - For `about`, each option must be either a uid present in `slots` or the string `"NOBODY"`.
9. **Picks:** `rounds/$rid/picks/{uid}` and `locked/{uid}` must be written together in one update, by that uid only, by a member, while `state.phase === "question"` and `$rid` is the current round. They can only be written if they don't already exist (one write, never edited), with `option` an integer from 0 to 3 and `at === now`. If the timer is on, the write must happen before `state.deadline + 2000`.
10. **Pick privacy:** `picks/{uid}` can be read by its owner at any time, and by **other members (the host included) only when `state.phase` is `results` or `final`**, or when `$rid` is an earlier round. `locked/` can be read by members at any time, since it contains no choices.
11. **Presence:** a member can write only their own `presence/{uid}` (`online` boolean, `lastSeen === now`).
12. **Expiry (no server needed):** once `meta.createdAt < now - 86400000` (24 h), nobody can read the room, and **any** signed-in user may delete the whole `rooms/{code}`, `roomIndex/{code}` and `roomSecrets/{code}`. When creating a room, the client runs a query on `roomIndex` ordered by value with `limitToFirst(20)`, and deletes rooms older than 24 h. Add `".indexOn": [".value"]` on `roomIndex`.

Deploy: `firebase deploy --only database --project $FIREBASE_PROJECT_ID` (only after B8 passes).

### B7. App security and UI (iPhone Safari first)

**App Check:** call `initializeAppCheck` with the provider that matches `RECAPTCHA_TYPE` and `isTokenAutoRefreshEnabled: true`, **before** auth or any database call. Only when `location.hostname === 'localhost'`, set `self.FIREBASE_APPCHECK_DEBUG_TOKEN = true` and connect to the emulators. Never ship debug mode: add a test that greps the deployed `app.js` path logic to confirm this.

**Content-Security-Policy** (`<meta http-equiv>` in `index.html`; adjust the origins to whatever is actually required, and test that it works):
```
default-src 'none';
script-src 'self' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/;
style-src 'self';
img-src 'self' data:;
font-src 'self';
connect-src 'self' https://*.firebasedatabase.app wss://*.firebasedatabase.app https://*.googleapis.com https://content-firebaseappcheck.googleapis.com;
frame-src https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/;
base-uri 'none'; form-action 'none'; object-src 'none';
```
- No `'unsafe-inline'` and no `'unsafe-eval'`. Use system fonts or a font file in `public/`, not Google Fonts, so no extra origins are needed. Write the confetti yourself in `app.js`.
- Add `<meta name="referrer" content="no-referrer">`.

**Output safety:** render every value from the database (names, questions, options) with `textContent` only. Never use `innerHTML`, `insertAdjacentHTML` or `document.write`. Add a test that greps `public/` for those words and fails if it finds them.

**Name filter:** trim the name, collapse spaces, allow 1–20 characters, and check it against a small blocklist of offensive words in `app.js`. The rules also enforce the length and allowed characters.

**UI:**
- Mobile-first, one column, buttons ≥ 48 px, inputs ≥ 16 px (stops iOS from zooming in), safe-area insets, light and dark mode.
- A bold, playful look: gradient background, chunky cards, 4 big coloured option buttons (A/B/C/D).
- Animated result bars, and confetti for winners.
- On `visibilitychange` back to visible, resubscribe to the room.
- `manifest.json` plus `apple-mobile-web-app-capable`, so it can be added to the Home Screen.
- No ads, no analytics, no tracking.

### B8. Tests (all must pass before deploying)
Run everything against the **Firebase Emulator Suite**: `firebase emulators:exec --only auth,database "npm test"`.
1. **Unit:** `node --test tests/scoring.test.mjs` covers every case in B3.
2. **Questions:** `node tests/validate-questions.mjs`.
3. **Rules** (`@firebase/rules-unit-testing`): check that each of these is **denied**:
   - signed-out access of any kind; listing `rooms/` or `roomSecrets/`; writing to `questionBank`;
   - a second room from the same uid within 120 s; a join request within 10 s of the last one; requests to one room less than 3 s apart;
   - a join request with the wrong PIN, when banned, when the game has started, or with a 21-character or invalid name;
   - a 5th player (writing `slots/4`, or overwriting a filled slot); a non-host admitting, banning or writing `meta`, `state` or `question`; a player writing their own slot;
   - a pending (non-member) player reading `players`, `state`, `rounds` or another player's request; reading `roomSecrets` as a non-host;
   - a question with a `qid` that isn't in the bank, with made-up options, or rewritten after creation;
   - a pick of `4`, `-1`, `"A"` or `1.5`; a second pick or a changed pick; picking for another uid; picking outside `question`, for a past round, or after the deadline;
   - reading another player's pick during `question`, **including as the host**;
   - any unexpected extra field anywhere; reading a room older than 24 h.

   And check that each of these is **allowed**: the happy path for everything above, and anyone deleting a room older than 24 h.
4. **Spam simulation:** 5 anonymous users each try to create 50 rooms, send 100 join requests and write 200 picks in a tight loop. Print a pass/fail table showing that almost everything is rejected and that no room ever has more than 4 slots filled.
5. **End-to-end** (Playwright, 4 browser contexts against the emulators): the host creates a PIN room, 3 players request to join, the host admits all 3, and they play 4 rounds forced into outcomes of **3–1, 4–0, 2–2 and 2–1–1**. Check that:
   - picks are hidden until the reveal;
   - the scoreboard on **all 4 devices** matches the rules after each round;
   - a locked pick can't be changed;
   - a refreshed player rejoins in the same seat;
   - a banned player can't request to join again;
   - there are no CSP violations in the console.
6. **Static checks:**
   - no `innerHTML` (or similar) in `public/`;
   - no inline scripts, styles or event handlers in `index.html`;
   - no debug token enabled outside localhost;
   - `git grep -nE "secret|private_key|BEGIN (RSA|PRIVATE)"` finds nothing outside this doc.

Commit all tests. Fix any failure and run the tests again until everything is green.

### B9. Deploy
1. Deploy the rules: `firebase deploy --only database --project $FIREBASE_PROJECT_ID`.
2. Seed the questions (B4), if that hasn't been done yet.
3. Create `.github/workflows/pages.yml` using the official `actions/upload-pages-artifact` + `actions/deploy-pages` actions, uploading **only `public/`**, with `permissions: pages: write, id-token: write, contents: read`, triggered on pushes to `main`. Pin the actions to full commit SHAs.
4. Push:
```bash
git init -b main && git add . && git commit -m "Concur v1"
git remote add origin https://github.com/$GITHUB_USER/$GITHUB_REPO.git
git push -u origin main
gh api -X POST repos/$GITHUB_USER/$GITHUB_REPO/pages -f build_type=workflow   # use -X PUT if Pages already exists
```
5. Watch the run with `gh run watch` until it succeeds. The live URL is `https://$GITHUB_USER.github.io/$GITHUB_REPO/`.
6. Turn on secret scanning and push protection: `gh api -X PATCH repos/$GITHUB_USER/$GITHUB_REPO -F "security_and_analysis[secret_scanning][status]=enabled" -F "security_and_analysis[secret_scanning_push_protection][status]=enabled"`. Block force pushes to `main` with a branch protection rule or ruleset. If either isn't available, skip it and report that.
7. Smoke test on the live site: the page loads, App Check gets a token, anonymous sign-in works, and a room can be created. If you see `auth/unauthorized-domain`, have the user add `$GITHUB_USER.github.io` under Firebase → Authentication → Settings → **Authorized domains**.
8. **Switch on App Check enforcement:** ask the user to create a room on their phone and play one round with a second device. Then tell them: *Firebase Console → App Check → APIs → **Realtime Database** → check that "Verified requests" is close to 100% → **Enforce**. Do the same for **Authentication** if it's listed.* Wait for confirmation, then run the smoke test again.

### B10. Final report to the user
1. The live link.
2. A WhatsApp message ready to paste: *"Concur night 🎯 Open this on your phone: <link> — tap Join, enter the code and PIN I send, and wait for me to let you in."*
3. How to play: the host creates a game → shares the code and PIN → admits the 3 friends → starts.
4. How to update: edit the files → `git commit -am "update" && git push` (it redeploys automatically). To change questions: edit `seed/questions.json` → run the seed command again.
5. A security summary: the test pass/fail table, whether App Check is enforced, whether secret scanning was turned on, and anything that was skipped.
6. **Emergency stop:** Firebase Console → Realtime Database → Rules → replace them with `{"rules": {".read": false, ".write": false}}` → Publish. Redeploy the real rules later with `firebase deploy --only database`. On Spark, the worst case is the game pausing, never a bill.

---

## Version 2 backlog (not in v1, don't build)
- More players (up to 12), with optional auto-approve
- Double Down, Rebel Round (the least-picked option scores), Hot Seat predictions, streak bonus, double-points final round
- Reveal drama (drumroll, emoji reactions), group Hall of Fame across games
- Themed and opt-in 18+ decks, custom questions written by players
- Automatic host transfer
