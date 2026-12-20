#!/usr/bin/env node
// Lists the license of every installed dependency (all workspaces, production
// and development) and fails when any is denied or unknown under
// license-policy.json. See docs/licensing.md.
//
// `--dependency-review` prints the policy as GitHub Actions step outputs for
// actions/dependency-review-action instead.
import { classifyLicense, listInstalledLicenses, loadPolicy } from './lib/licenses.mjs';

const policy = loadPolicy();

if (process.argv.includes('--dependency-review')) {
  const exempt = [...policy.nonCodeOnly, ...policy.exceptions, ...policy.dependencyReviewOverrides]
    .flatMap((entry) => entry.packages)
    .map((name) => `pkg:npm/${name}`);
  console.log(`allow-licenses=${policy.allowed.join(', ')}`);
  console.log(`allow-dependencies-licenses=${exempt.join(', ')}`);
  process.exit(0);
}

const entries = listInstalledLicenses(['--recursive']);
const counts = { allowed: 0, exception: 0, denied: 0, unknown: 0 };
const failures = [];

for (const entry of entries) {
  const status = classifyLicense(entry.license, entry.name, policy);
  counts[status] += 1;
  console.log(`${status.padEnd(9)}  ${entry.license.padEnd(28)}  ${entry.name}@${entry.version}`);
  if (status === 'denied' || status === 'unknown') failures.push({ ...entry, status });
}

console.log(
  `\n${entries.length} packages: ${counts.allowed} allowed, ${counts.exception} by exception, ` +
    `${counts.denied} denied, ${counts.unknown} unknown.`,
);

if (failures.length > 0) {
  console.error('\nLicense check failed:');
  for (const f of failures) {
    console.error(`  ${f.status}: ${f.name}@${f.version} (${f.license})`);
  }
  console.error(
    '\nRemove or replace these dependencies. To request an exception, follow docs/licensing.md.',
  );
  process.exit(1);
}
