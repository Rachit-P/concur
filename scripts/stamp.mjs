// Cache busting for deploys: appends ?v=<version> to every local JS/CSS/manifest URL,
// so phones never mix old cached files with a new release. Run on the CI copy only.
//   node scripts/stamp.mjs <version> [dir=public]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const v = (process.argv[2] || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
if (!v) { console.error('usage: node scripts/stamp.mjs <version> [dir]'); process.exit(1); }
const dir = process.argv[3] || 'public';
const edit = (file, fn) => {
  const p = join(dir, file);
  const before = readFileSync(p, 'utf8');
  const after = fn(before);
  if (after === before) throw new Error(`stamp: nothing changed in ${file}`);
  writeFileSync(p, after);
};
edit('index.html', (s) => s.replace(/(href|src)="(app\.js|styles\.css|manifest\.json)"/g, `$1="$2?v=${v}"`));
edit('app.js', (s) => s.replace(/from '\.\/(vendor\/firebase\.bundle|firebase-config|scoring|sound)\.js'/g, `from './$1.js?v=${v}'`));
console.log(`stamped assets with v=${v}`);
