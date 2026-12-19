// Used by the "Game offline" / "Game online" GitHub Actions.
//   node scripts/rtdb-power.mjs offline|online
// Reads the CURRENT database rules, and only changes them if they are not already in the wanted state.
// Auth: a Firebase service-account JSON in env FIREBASE_SERVICE_ACCOUNT (a GitHub secret). Never printed.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const DB = 'https://concur-b5008-default-rtdb.asia-southeast1.firebasedatabase.app';
const mode = process.argv[2];
if (mode !== 'offline' && mode !== 'online') throw new Error('Usage: rtdb-power.mjs offline|online');
if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('Missing secret FIREBASE_SERVICE_ACCOUNT (see README, "Run it from GitHub").');

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const claims = b64({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 600,
  });
  const sig = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(sa.private_key, 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${sig}` }),
  });
  if (!r.ok) throw new Error(`Google login failed (HTTP ${r.status}). Is the service-account key valid?`);
  return (await r.json()).access_token;
}

const wanted = JSON.parse(readFileSync(mode === 'offline' ? 'database.offline.rules.json' : 'database.rules.json', 'utf8'));
const token = await accessToken();
const url = `${DB}/.settings/rules.json`;
const auth = { authorization: `Bearer ${token}` };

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
