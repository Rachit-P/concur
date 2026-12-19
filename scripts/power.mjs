// Take the whole app offline / bring it back.
//   npm run offline   unpublish the website AND lock the database (nobody can read or write anything)
//   npm run online    restore the database rules, republish the website
// Data (questions, rooms) is kept; only access is switched off. Spark plan, no cost either way.
import { execFileSync } from 'node:child_process';

const PROJECT = 'concur-b5008';
const REPO = 'Rachit-P/concur';
const run = (cmd, args, { allowFail = false } = {}) => {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const last = out.trim().split('\n').filter((l) => /released|Deploy complete|Error/i.test(l)).pop();
    if (last) console.log('  ' + last.trim());
    return true;
  } catch (e) {
    if (!allowFail) throw e;
    console.log('  (skipped: ' + String(e.stderr || e.message).trim().split('\n')[0] + ')');
    return false;
  }
};
const deployRules = (config) => run('firebase', ['deploy', '--only', 'database', '--project', PROJECT, '--config', config]);

const cmd = process.argv[2];
if (cmd === 'offline') {
  deployRules('firebase.offline.json');                                   // 1. database locked: no reads, no writes
  run('gh', ['api', '-X', 'DELETE', `repos/${REPO}/pages`], { allowFail: true }); // 2. website unpublished
  console.log('\nOFFLINE. The site returns 404 and the database refuses everyone. Bring it back with: npm run online');
} else if (cmd === 'online') {
  deployRules('firebase.json');                                           // 1. real rules back
  run('gh', ['api', '-X', 'POST', `repos/${REPO}/pages`, '-f', 'build_type=workflow'], { allowFail: true }); // 2. Pages on (ignored if already on)
  run('gh', ['workflow', 'run', 'pages.yml', '--repo', REPO, '--ref', 'main']); // 3. republish the site
  console.log('\nONLINE in about a minute: https://rachit-p.github.io/concur/  (check: npm run admin -- status)');
} else {
  console.log('Usage: npm run offline | npm run online');
  process.exit(1);
}
