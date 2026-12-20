# Security Policy

Sotdae lets a phone watch and steer coding agents that run on your own
computers, so a vulnerability can expose source code, credentials, or shell
access on those machines. We take reports seriously.

## Supported versions

The project is pre-alpha. Only the latest commit on `main` receives security
fixes until the first public release; this table will list release lines after
that.

| Version | Supported |
| ------- | --------- |
| `main`  | Yes       |

## Reporting a vulnerability

**Do not open a public issue, pull request, or discussion for a security
problem.**

Report it privately through GitHub Security Advisories:

1. Open <https://github.com/kimmaze027/sotdae/security/advisories/new>
   (or the **Security** tab → **Report a vulnerability**).
2. Describe the issue, the affected component and commit, reproduction steps,
   and the impact you expect.

Only the maintainers can read the report. We aim to acknowledge it within
7 days and to agree on a fix and disclosure timeline with you. We credit
reporters in the published advisory unless you ask us not to.

## Scope

In scope: code in this repository and the release builds made from it.

Out of scope: vulnerabilities in third-party dependencies that are already
public (report those upstream; we track them through dependency review), and
findings that need a device or computer that is already fully compromised.
