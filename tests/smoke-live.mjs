// Smoke test against the LIVE site: page loads, App Check gets a token,
// anonymous sign-in works and a room can be created. Usage: node tests/smoke-live.mjs [url]
import { chromium, devices } from '@playwright/test';

const URL = process.argv[2] || 'https://rachit-p.github.io/concur/';
const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['iPhone 15'], defaultBrowserType: undefined });
const page = await context.newPage();
const seen = { appCheck: null, signUp: null, csp: [], errors: [] };

page.on('response', async (r) => {
  const u = r.url();
  if (u.includes('content-firebaseappcheck.googleapis.com') && u.includes(':exchange')) {
    seen.appCheck = r.status();
    if (r.status() !== 200) seen.errors.push('appCheck exchange: ' + (await r.text().catch(() => '')).slice(0, 400));
  }
  if (r.status() >= 400) seen.errors.push(`HTTP ${r.status()} ${u.split('?')[0]}`);
  if (u.includes('identitytoolkit.googleapis.com') && u.includes('accounts:signUp')) {
    seen.signUp = r.status();
    if (r.status() !== 200) seen.errors.push('signUp: ' + (await r.text().catch(() => '')).slice(0, 300));
  }
});
page.on('console', (m) => {
  const t = m.text();
  if (/Content Security Policy|Refused to (load|connect|execute|apply|frame)/i.test(t)) seen.csp.push(t);
  if (m.type() === 'error' || /auth\/|permission_denied|appCheck\//.test(t)) seen.errors.push(t.slice(0, 300));
});

const rows = [];
const step = (name, ok, detail = '') => rows.push({ name, ok, detail });
let code = null;
try {
  const resp = await page.goto(URL, { waitUntil: 'load' });
  step('Page loads (HTTP 200)', resp && resp.status() === 200, String(resp && resp.status()));
  const html = await resp.text();
  const stamp = (html.match(/app\.js\?v=([a-z0-9]+)/) || [])[1];
  step('Assets are version-stamped (cache busting)', !!stamp && /styles\.css\?v=/.test(html), stamp ? `v=${stamp}` : 'not stamped');
  await page.locator('#screen-home').waitFor({ state: 'visible', timeout: 30000 });
  step('Anonymous sign-in', (await page.locator('body').getAttribute('data-uid')) !== null, `signUp HTTP ${seen.signUp}`);
  await page.fill('#name', 'Smoke');
  await page.click('#btn-create');
  await page.locator('#screen-lobby, #home-error:not([hidden])').first().waitFor({ timeout: 30000 });
  if (await page.locator('#screen-lobby').isVisible()) {
    code = (await page.locator('#lobby-code').textContent()).trim();
    step('Room created', /^[A-HJKMNP-Z]{5}$/.test(code), code);
  } else {
    step('Room created', false, await page.locator('#home-error').textContent());
  }
  await page.waitForTimeout(2000);
  step('App Check token exchange', seen.appCheck === 200, `HTTP ${seen.appCheck}`);
  step('No CSP violations', seen.csp.length === 0, seen.csp.join(' | '));
} catch (e) {
  step('Smoke run', false, e.message);
}
await browser.close();
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  (' + r.detail + ')' : ''}`);
if (seen.errors.length) console.log('Console/network errors:\n- ' + [...new Set(seen.errors)].join('\n- '));
process.exit(rows.every((r) => r.ok) ? 0 : 1);
