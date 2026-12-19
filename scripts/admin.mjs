// Admin tool. Uses YOUR Firebase CLI login (admin rights, bypasses the rules).
//   npm run admin -- status          show the lock and every room
//   npm run admin -- lock ABCDE      keep only room ABCDE, delete all others, block new rooms
//   npm run admin -- unlock          allow room creation again
//   npm run admin -- grant ABCDE     make the HOST of room ABCDE an admin (shows the Admin panel)
//   npm run admin -- revoke <uid>    remove an admin
//   npm run admin -- flush           delete every room (keeps questions and admins)
// Add --yes to skip the confirmation prompt.
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const PROJECT = 'concur-b5008';
const [cmd, arg] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const yes = process.argv.includes('--yes');

const fb = (...args) => execFileSync('firebase', [...args, '--project', PROJECT], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const getJSON = (path, shallow = false) => {
  const out = fb('database:get', path, ...(shallow ? ['--shallow'] : []));
  const v = JSON.parse(out.trim() || 'null');
  return v ?? {};
};
const confirm = async (q) => {
  if (yes) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${q} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
};
const fmtAge = (ms) => (typeof ms === 'number' ? `${Math.round((Date.now() - ms) / 60000)} min old` : 'unknown age');

async function status() {
  const config = getJSON('/config');
  const index = getJSON('/roomIndex');
  const rooms = Object.keys(getJSON('/rooms', true));
  console.log(`Room creation: ${config.creationLocked === true ? 'LOCKED' : 'open'}`);
  const codes = [...new Set([...rooms, ...Object.keys(index)])].sort();
  if (!codes.length) console.log('No rooms.');
  for (const c of codes) console.log(`  ${c}  ${fmtAge(index[c])}${rooms.includes(c) ? '' : '  (index only)'}`);
  const admins = Object.keys(config.admins || {});
  console.log(admins.length ? `Admins: ${admins.join(', ')}` : 'Admins: none');
}

// Writes a multi-path patch at the database root (null deletes).
function patchRoot(patch) {
  const dir = mkdtempSync(join(tmpdir(), 'concur-admin-'));
  try {
    const file = join(dir, 'patch.json');
    writeFileSync(file, JSON.stringify(patch));
    fb('database:update', '/', file, '--force');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function grant(c) {
  if (!/^[A-HJKMNP-Z]{5}$/.test(c || '')) throw new Error('Usage: npm run admin -- grant <ROOMCODE>  (create a room on the device first)');
  const meta = getJSON(`/rooms/${c}/meta`);
  if (!meta.hostUid) throw new Error(`Room ${c} does not exist.`);
  console.log(`The device that hosts ${c} (uid ${meta.hostUid}) will become an admin.`);
  if (!(await confirm('Proceed?'))) return console.log('Cancelled.');
  patchRoot({ [`config/admins/${meta.hostUid}`]: true });
  console.log('Done. Reload the page on that device: the Admin panel appears on the home screen.');
}

async function revoke(uid) {
  if (!uid) throw new Error('Usage: npm run admin -- revoke <uid>   (see "status" for the list)');
  if (!(await confirm(`Remove admin ${uid}?`))) return console.log('Cancelled.');
  patchRoot({ [`config/admins/${uid}`]: null });
  console.log('Admin removed.');
}

async function flush() {
  const rooms = Object.keys(getJSON('/rooms', true));
  console.log(rooms.length ? `Deleting ${rooms.length} room(s): ${rooms.join(', ')}` : 'No rooms; clearing leftovers.');
  if (!(await confirm('Delete every room?'))) return console.log('Cancelled.');
  patchRoot({ rooms: null, roomIndex: null, roomSecrets: null, hostOf: null });
  console.log('All rooms flushed.');
}

async function lock(keep) {
  if (!/^[A-HJKMNP-Z]{5}$/.test(keep || '')) throw new Error('Usage: npm run admin -- lock <ROOMCODE>');
  const meta = getJSON(`/rooms/${keep}/meta`);
  if (!meta.hostUid) throw new Error(`Room ${keep} does not exist.`);
  const index = getJSON('/roomIndex');
  const rooms = Object.keys(getJSON('/rooms', true));
  const pinRooms = Object.keys(getJSON('/roomSecrets', true));
  const hostOf = getJSON('/hostOf');
  const others = [...new Set([...rooms, ...Object.keys(index), ...pinRooms])].filter((c) => c !== keep).sort();
  const staleHosts = Object.entries(hostOf).filter(([, c]) => c !== keep).map(([u]) => u);
  console.log(`Keeping room ${keep} (host ${meta.hostUid}).`);
  console.log(others.length ? `Deleting ${others.length} other room(s): ${others.join(', ')}` : 'No other rooms to delete.');
  console.log('Then blocking all new room creation.');
  if (!(await confirm('Proceed?'))) return console.log('Cancelled.');
  const patch = {};
  for (const c of others) Object.assign(patch, { [`rooms/${c}`]: null, [`roomIndex/${c}`]: null, [`roomSecrets/${c}`]: null });
  for (const u of staleHosts) patch[`hostOf/${u}`] = null;
  patch['config/creationLocked'] = true;
  patchRoot(patch);
  console.log(`Done. Only ${keep} remains and room creation is LOCKED.`);
}

async function unlock() {
  if (!(await confirm('Allow anyone to create rooms again?'))) return console.log('Cancelled.');
  fb('database:remove', '/config/creationLocked', '--force');
  console.log('Room creation is open again.');
}

try {
  if (cmd === 'status') await status();
  else if (cmd === 'lock') await lock((arg || '').toUpperCase());
  else if (cmd === 'unlock') await unlock();
  else if (cmd === 'grant') await grant((arg || '').toUpperCase());
  else if (cmd === 'revoke') await revoke(arg);
  else if (cmd === 'flush') await flush();
  else console.log('Usage: npm run admin -- status | lock <CODE> | unlock | grant <CODE> | revoke <uid> | flush   [--yes]');
} catch (e) {
  console.error(e.stderr?.toString() || e.message);
  process.exit(1);
}
