// Static safety checks over the published folder and the repo.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;
const pub = join(root, 'public');
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });

const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const ownFiles = walk(pub).filter((p) => /\.(js|html|css|json)$/.test(p) && !p.includes('/vendor/'));

// 1. No HTML-injection sinks in our code.
const sinks = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
const sinkHits = ownFiles.filter((p) => sinks.test(readFileSync(p, 'utf8'))).map((p) => relative(root, p));
check('No innerHTML/outerHTML/insertAdjacentHTML/document.write in public/', sinkHits.length === 0, sinkHits.join(', '));

// Also no eval-like constructs in our code or the vendor bundle (CSP has no 'unsafe-eval').
const evalHits = walk(pub).filter((p) => p.endsWith('.js') && /\beval\s*\(|new Function\s*\(/.test(readFileSync(p, 'utf8'))).map((p) => relative(root, p));
check('No eval / new Function in any shipped JS', evalHits.length === 0, evalHits.join(', '));

// 2. index.html: no inline scripts, styles or handlers.
const html = readFileSync(join(pub, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
check('index.html has no inline <script> bodies', scripts.every((m) => /\bsrc=/.test(m[1]) && m[2].trim() === ''));
check('index.html has no <style> blocks', !/<style\b/i.test(html));
check('index.html has no style="" attributes', !/\sstyle\s*=/i.test(html));
check('index.html has no on* event handler attributes', !/\son[a-z]+\s*=/i.test(html));
check('index.html has no javascript: URLs', !/javascript:/i.test(html));

// CSP sanity.
const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
check('CSP present with default-src none', csp.includes("default-src 'none'"));
check("CSP has no 'unsafe-inline' or 'unsafe-eval'", !/unsafe-inline|unsafe-eval/.test(csp));
check('CSP locks base-uri, form-action, object-src', ["base-uri 'none'", "form-action 'none'", "object-src 'none'"].every((d) => csp.includes(d)));
check('Referrer policy is no-referrer', /<meta name="referrer" content="no-referrer">/.test(html));

// 3. Debug token / emulators only on localhost.
const app = readFileSync(join(pub, 'app.js'), 'utf8');
// Every use must be exactly the guarded form below, so on the live hostname
// (rachit-p.github.io) debug mode and the emulators can never switch on.
const count = (re) => (app.match(re) || []).length;
const isLocalDef = count(/^const IS_LOCAL = location\.hostname === 'localhost' \|\| location\.hostname === '127\.0\.0\.1';$/m) === 1;
const isLocalOnlyDef = count(/\bIS_LOCAL\s*=/g) === 1;
const debugGuarded = count(/FIREBASE_APPCHECK_DEBUG_TOKEN/g) === 1 &&
  count(/^if \(IS_LOCAL\) self\.FIREBASE_APPCHECK_DEBUG_TOKEN = true;$/m) === 1;
const localBlock = /^if \(IS_LOCAL\) \{\n  connectAuthEmulator\([^\n]*\);\n  connectDatabaseEmulator\([^\n]*\);\n\}$/m.test(app);
const emuCalls = count(/connectAuthEmulator\(/g) === 1 && count(/connectDatabaseEmulator\(/g) === 1;
check('App Check debug token and emulators are only enabled on localhost',
  isLocalDef && isLocalOnlyDef && debugGuarded && localBlock && emuCalls,
  JSON.stringify({ isLocalDef, isLocalOnlyDef, debugGuarded, localBlock, emuCalls }));
check('Auth has no popup/redirect resolver (no apis.google.com script)', !/getAuth\(|browserPopupRedirectResolver/.test(app));
check('No hard-coded debug token string', !/FIREBASE_APPCHECK_DEBUG_TOKEN\s*=\s*['"]/.test(app));
check('App Check is initialised before auth/database', app.indexOf('initializeAppCheck(app') > 0 && app.indexOf('initializeAppCheck(app') < app.indexOf('initializeAuth(app') && app.indexOf('initializeAppCheck(app') < app.indexOf('getDatabase(app)'));

// 4. No secrets anywhere in the repo. Same pattern as the build doc's `git grep`, run over
// tracked AND new (not ignored) files so it also works before the first commit.
// Excluded: the build doc itself, this checker (it contains the pattern), and the
// third-party Firebase bundle (the word appears there only as SDK field names).
const PATTERN = /secret|private_key|BEGIN (RSA|PRIVATE)/;
// These files only REFER to the GitHub secret / the key's field name (no value), so they are
// held to the strict pattern: an actual PEM block or a filled-in "private_key": "..." still fails.
const REFERENCE_ONLY = new Set(['scripts/rtdb-auth.mjs', '.github/workflows/questions-add.yml', '.github/workflows/questions-replace.yml', '.github/workflows/game-offline.yml', '.github/workflows/game-online.yml']);
const STRICT = /BEGIN (RSA |EC )?PRIVATE KEY|"private_key"\s*:\s*"|-----BEGIN/;
const EXCLUDE = new Set(['PSYCH_GAME_BUILD.md', 'tests/static-checks.mjs', 'public/vendor/firebase.bundle.js', 'package-lock.json']);
const repoFiles = execSync('git ls-files --cached --others --exclude-standard', { cwd: root, encoding: 'utf8' })
  .split('\n').filter((f) => f && !EXCLUDE.has(f));
const secretHits = [];
for (const f of repoFiles) {
  let text;
  try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
  text.split('\n').forEach((line, i) => { if ((REFERENCE_ONLY.has(f) ? STRICT : PATTERN).test(line)) secretHits.push(`${f}:${i + 1}`); });
}
check('No secrets in the repo (secret|private_key|BEGIN RSA/PRIVATE)', secretHits.length === 0, secretHits.join(', '));

// 5. README records the vendor bundle's real SHA-256.
const { createHash } = await import('node:crypto');
const bundleHash = createHash('sha256').update(readFileSync(join(pub, 'vendor/firebase.bundle.js'))).digest('hex');
check('README records the vendor bundle SHA-256', readFileSync(join(root, 'README.md'), 'utf8').includes(bundleHash), bundleHash);

let failed = 0;
console.log('\nStatic checks');
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || !r.detail ? '' : '  -> ' + r.detail}`);
  if (!r.ok) failed++;
}
if (failed) { console.error(`${failed} static check(s) failed`); process.exit(1); }
console.log('All static checks passed');
