// Connects to the Realtime Database as the service account (used by the GitHub Actions scripts).
// Auth: a Firebase service-account JSON in env FIREBASE_SERVICE_ACCOUNT (a GitHub secret). Never printed.
// Inside the Firebase emulators (tests) it talks to the emulator instead and needs no key.
import { createSign } from 'node:crypto';

const NS = 'concur-b5008-default-rtdb';
const LIVE = `https://${NS}.asia-southeast1.firebasedatabase.app`;
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

async function accessToken() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('Missing secret FIREBASE_SERVICE_ACCOUNT (see README, "Run it from GitHub").');
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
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

// Returns { url(path), headers }: url('questionBank') is that path's REST address.
export async function connect() {
  const emulator = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  const token = emulator ? 'owner' : await accessToken();
  return {
    url: (path) => (emulator ? `http://${emulator}/${path}.json?ns=${NS}` : `${LIVE}/${path}.json`),
    headers: { authorization: `Bearer ${token}` },
  };
}
