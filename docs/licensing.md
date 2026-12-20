# Licensing

Sotdae is licensed under the [Apache License, Version 2.0](../LICENSE).
Copyright 2026 The Sotdae Authors.

This document is the dependency license policy. The machine-readable copy is
[`license-policy.json`](../license-policy.json); `pnpm license:check` enforces it
locally and in CI, and the dependency review job enforces it on pull requests.

## Allowed licenses

Dependencies, including transitive and development dependencies, may use:

| License | Notes |
| --- | --- |
| MIT | |
| Apache-2.0 | |
| BSD-2-Clause, BSD-3-Clause | |
| ISC, 0BSD | |
| CC0-1.0, Unlicense | |
| Zlib | |
| BlueOak-1.0.0 | |
| Python-2.0 | |
| CC-BY-4.0 | **Non-code only** (data, documentation, fonts). Each package is listed by name in `license-policy.json` under `nonCodeOnly`. |

A dual-licensed package (`A OR B`) is accepted when at least one option is
allowed; we use it under that option. A package licensed `A AND B` needs every
part allowed.

## Denied licenses

The build fails on any of these:

- GPL, LGPL, and AGPL (every version, including `-or-later` and `WITH` exceptions)
- SSPL, BUSL, EUPL
- MPL-2.0 (needs a legal review; denied until then, except the package
  exceptions below)
- CC-BY-NC and CC-BY-ND variants
- **Unknown**: a missing license field, a non-SPDX license string, or
  `SEE LICENSE IN ...`. A license we cannot identify is treated as denied.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm license:check` | Lists the license of every installed package (all workspaces, production and development) and exits non-zero on a denied or unknown license. |
| `pnpm license:notices` | Regenerates [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) from the production dependencies of `apps/mobile`. Commit the result. |
| `pnpm license:notices:check` | Fails when `THIRD_PARTY_NOTICES.md` is out of date. CI runs it. |

Run `pnpm install` first; the commands read the installed packages through
`pnpm licenses list`.

## Requesting an exception

An exception allows one named package under one license. It never allows a
license in general.

1. Open a pull request that adds an entry to `exceptions` in
   `license-policy.json` with:
   - `license`: the SPDX identifier;
   - `packages`: the exact package names, including platform-specific binary
     packages;
   - `reason`: why the package is needed, why no allowed alternative works,
     and how it is used (build-time only or shipped in the app; modified or
     unmodified);
   - `requestedIn`: the pull request URL.
2. Explain the request in the pull request description.
3. The owner approves the exception by merging that pull request. Until then,
   CI stays red for the dependency.

Review exceptions when the package's major version changes and remove them
when the package is gone.

### Current exceptions

| Package | License | Reason |
| --- | --- | --- |
| `lightningcss` and its `lightningcss-<platform>` binaries | MPL-2.0 | Required by Expo's Metro configuration (`expo` → `@expo/cli` → `@expo/metro-config`). Runs at build time only, unmodified, and is not part of the app bundle. MPL-2.0 is file-level copyleft, which allows this use. |

## Dependency review overrides

GitHub's dependency review reads licenses from its own scanner, not from
`package.json`. For a few packages the scanner reports an extra license that
the package's own metadata and license file do not declare, such as a
public-domain dedication or a Unicode data notice next to MIT.
`dependencyReviewOverrides` in `license-policy.json` lists those packages with
the declared license, the detected expression, and why the extra detection is
harmless. They are excluded from the dependency review license check only;
`pnpm license:check` still checks their declared license. Adding an entry
follows the same pull request approval as an exception.

## Third-party code in the repository

Code, assets, or text copied into this repository (rather than installed as a
dependency) must use an allowed license, keep its copyright and license
notice, and be declared in the pull request that adds it. See
[CONTRIBUTING.md](../CONTRIBUTING.md#third-party-code-and-dependencies).

`apps/mobile` was created from Expo's `blank-typescript` template, which is
MIT-licensed; its license is kept in
[`LICENSES/MIT-expo-template.txt`](../LICENSES/MIT-expo-template.txt).
