// Used by the "Game offline" / "Game online" GitHub Actions.
//   node scripts/rtdb-power.mjs offline|online
// Reads the CURRENT database rules, and only changes them if they are not already in the wanted state.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { connect } from './rtdb-auth.mjs';

const mode = process.argv[2];
if (mode !== 'offline' && mode !== 'online') throw new Error('Usage: rtdb-power.mjs offline|online');

const wanted = JSON.parse(readFileSync(mode === 'offline' ? 'database.offline.rules.json' : 'database.rules.json', 'utf8'));
const db = await connect();
const url = db.url('.settings/rules');
const auth = db.headers;

const cur = await fetch(url, { headers: auth });
if (!cur.ok) throw new Error(`Could not read current rules (HTTP ${cur.status}). The service account needs the "Firebase Realtime Database Admin" role.`);
const current = JSON.parse(await cur.text());
const isOffline = current.rules && current.rules['.read'] === false && current.rules['.write'] === false && Object.keys(current.rules).length === 2;
console.log(`Database is currently: ${isOffline ? 'OFFLINE (locked)' : 'ONLINE (game rules)'}`);

if (isDeepStrictEqual(current, wanted)) {
  console.log(`Already ${mode}. Nothing to change.`);
} else {
  const put = await fetch(url, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(wanted) });
  if (!put.ok) throw new Error(`Could not publish rules (HTTP ${put.status}): ${(await put.text()).slice(0, 300)}`);
  console.log(`Database is now ${mode.toUpperCase()}.`);
}
