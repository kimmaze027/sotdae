// Shared helpers for the dependency license check and the notices generator.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function loadPolicy() {
  return JSON.parse(readFileSync(join(repoRoot, 'license-policy.json'), 'utf8'));
}

/**
 * Runs `pnpm licenses list --json` with extra arguments and returns one entry
 * per installed package version: { name, version, path, license }.
 */
export function listInstalledLicenses(args) {
  const stdout = execFileSync('pnpm', ['licenses', 'list', '--json', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const trimmed = stdout.trim();
  // pnpm prints a plain-text message instead of JSON when nothing is installed.
  if (!trimmed.startsWith('{')) {
    throw new Error(`pnpm licenses list returned no JSON (did you run pnpm install?):\n${trimmed}`);
  }
  const byLicense = JSON.parse(trimmed);
  const entries = [];
  for (const [license, packages] of Object.entries(byLicense)) {
    for (const pkg of packages) {
      pkg.versions.forEach((version, i) => {
        entries.push({ name: pkg.name, version, path: pkg.paths[i], license });
      });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
  return entries;
}

// --- SPDX expression evaluation -------------------------------------------

function tokenize(expression) {
  return expression.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').trim().split(/\s+/);
}

/** Parses an SPDX expression into a tree; throws on malformed input. */
export function parseSpdx(expression) {
  const tokens = tokenize(expression);
  let pos = 0;
  const peek = () => tokens[pos]?.toUpperCase();
  const next = () => tokens[pos++];

  function parseOr() {
    let node = parseAnd();
    while (peek() === 'OR') {
      next();
      node = { op: 'OR', left: node, right: parseAnd() };
    }
    return node;
  }
  function parseAnd() {
    let node = parseWith();
    while (peek() === 'AND') {
      next();
      node = { op: 'AND', left: node, right: parseWith() };
    }
    return node;
  }
  function parseWith() {
    const node = parseAtom();
    if (peek() === 'WITH') {
      next();
      const exception = next();
      if (!exception) throw new Error('missing exception after WITH');
      return { ...node, exception };
    }
    return node;
  }
  function parseAtom() {
    const token = next();
    if (token === undefined) throw new Error('unexpected end of expression');
    if (token === '(') {
      const node = parseOr();
      if (next() !== ')') throw new Error('missing closing parenthesis');
      return node;
    }
    if (token === ')' || ['AND', 'OR', 'WITH'].includes(token.toUpperCase())) {
      throw new Error(`unexpected token "${token}"`);
    }
    return { id: token.replace(/\+$/, '') };
  }

  const tree = parseOr();
  if (pos !== tokens.length) throw new Error(`unexpected token "${tokens[pos]}"`);
  return tree;
}

// Higher rank wins for OR, lower rank wins for AND.
const RANK = { denied: 0, unknown: 1, exception: 2, allowed: 3 };

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

// SPDX license identifiers are case-insensitive.
const sameId = (a, b) => a.toLowerCase() === b.toLowerCase();

function classifyId(id, packageName, policy) {
  if (policy.exceptions.some((e) => sameId(e.license, id) && e.packages.includes(packageName))) {
    return 'exception';
  }
  if (policy.nonCodeOnly.some((e) => sameId(e.license, id) && e.packages.includes(packageName))) {
    return 'allowed';
  }
  if (policy.allowed.some((allowed) => sameId(allowed, id))) return 'allowed';
  if (policy.denied.some((pattern) => globToRegExp(pattern).test(id))) return 'denied';
  return 'unknown';
}

function evaluate(node, packageName, policy) {
  if (node.id) return classifyId(node.id, packageName, policy);
  const left = evaluate(node.left, packageName, policy);
  const right = evaluate(node.right, packageName, policy);
  const pick = node.op === 'OR' ? Math.max : Math.min;
  const rank = pick(RANK[left], RANK[right]);
  return Object.keys(RANK).find((status) => RANK[status] === rank);
}

/**
 * Returns "allowed", "exception", "denied", or "unknown" for a package's
 * declared license expression under the policy.
 */
export function classifyLicense(expression, packageName, policy) {
  if (!expression || /^unknown$/i.test(expression)) return 'unknown';
  let tree;
  try {
    tree = parseSpdx(expression);
  } catch {
    return 'unknown';
  }
  return evaluate(tree, packageName, policy);
}
