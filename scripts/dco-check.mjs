#!/usr/bin/env node
// Developer Certificate of Origin check: every non-merge commit in BASE..HEAD
// must carry a `Signed-off-by:` trailer that matches its author.
//
// Usage: node scripts/dco-check.mjs [base] [head]   (defaults: origin/main HEAD)
import { execFileSync } from 'node:child_process';

const [base = 'origin/main', head = 'HEAD'] = process.argv.slice(2);

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

const commits = git('rev-list', '--no-merges', '--reverse', `${base}..${head}`).split('\n').filter(Boolean);

const failures = [];
for (const sha of commits) {
  const [name, email, subject] = git('show', '-s', '--format=%an%x00%ae%x00%s', sha).split('\0');
  const signoffs = git('show', '-s', '--format=%(trailers:key=Signed-off-by,valueonly)', sha)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const expected = `${name} <${email}>`.toLowerCase();
  const ok = signoffs.some((value) => value.toLowerCase() === expected);
  console.log(`${ok ? 'ok     ' : 'MISSING'}  ${sha.slice(0, 12)}  ${subject.trim()}`);
  if (!ok) failures.push({ sha, expected: `${name} <${email}>` });
}

if (commits.length === 0) {
  console.log(`No commits in ${base}..${head}.`);
}

if (failures.length > 0) {
  console.error('\nDCO check failed. These commits need a matching sign-off:');
  for (const f of failures) console.error(`  ${f.sha.slice(0, 12)}  expected "Signed-off-by: ${f.expected}"`);
  console.error(
    '\nSign off with `git commit -s`. To fix existing commits: `git rebase --signoff <base>` and force-push.',
  );
  process.exit(1);
}
console.log(`\nAll ${commits.length} commits are signed off.`);
