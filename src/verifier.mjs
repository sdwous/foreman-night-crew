// Verifier: the only path to a PR. Tests, secret scan, diff guard and the
// SonarQube quality gate must all pass. Nothing merges here — ever.
// Auto-merge is OFF by default and stays off unless policy is explicitly enabled.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './surgeon.mjs';
import { sonarGate } from './scout.mjs';

const SECRET_PATTERNS = [
  /ghp_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{30,}/,
  /sk-[A-Za-z0-9]{32,}/,
  /-----BEGIN (RSA |EC )?PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
];

export function diffGuard(worktree, { maxLines = 400, denylist = [/^\.env/, /package-lock\.json$/] } = {}) {
  const stat = git(worktree, ['diff', '--stat', 'HEAD']);
  const files = git(worktree, ['diff', '--name-only', 'HEAD']).split('\n').filter(Boolean);
  const numstat = git(worktree, ['diff', '--numstat', 'HEAD']);
  let lines = 0;
  for (const row of numstat.split('\n').filter(Boolean)) {
    const [add, del] = row.split('\t');
    lines += (parseInt(add, 10) || 0) + (parseInt(del, 10) || 0);
  }
  const denied = files.filter((f) => denylist.some((re) => re.test(f)));
  return {
    ok: files.length > 0 && lines <= maxLines && denied.length === 0,
    files,
    lines,
    denied,
    stat,
    reason: files.length === 0 ? 'empty diff' : denied.length ? `denylisted files: ${denied.join(', ')}` : lines > maxLines ? `diff too large: ${lines} lines` : null,
  };
}

export function secretScan(worktree) {
  const diff = git(worktree, ['diff', 'HEAD']);
  const hits = SECRET_PATTERNS.filter((re) => re.test(diff)).map(String);
  return { ok: hits.length === 0, hits };
}

export function runTests(worktree) {
  try {
    const pkg = JSON.parse(readFileSync(join(worktree, 'package.json'), 'utf8'));
    const [cmd, args] = pkg.scripts?.test ? ['npm', ['test', '--silent']] : ['node', ['--test']];
    const out = execFileSync(cmd, args, {
      cwd: worktree,
      encoding: 'utf8',
      timeout: 5 * 60 * 1000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, tail: out.slice(-1000) };
  } catch (err) {
    return { ok: false, tail: `${err.stdout ?? ''}${err.stderr ?? ''}`.slice(-1500) };
  }
}

export async function verify(item, worktree, config) {
  const checks = [];
  const guard = diffGuard(worktree, config.diffGuard);
  checks.push({ name: 'diff-guard', ok: guard.ok, detail: guard.reason ?? `${guard.files.length} file(s), ${guard.lines} line(s)` });
  const secrets = secretScan(worktree);
  checks.push({ name: 'secret-scan', ok: secrets.ok, detail: secrets.ok ? 'clean' : `patterns matched: ${secrets.hits.join(', ')}` });
  const tests = runTests(worktree);
  checks.push({ name: 'tests', ok: tests.ok, detail: tests.ok ? 'npm test passed' : tests.tail });
  let gate = { status: 'UNKNOWN' };
  if (config.sonarProject) {
    try {
      gate = await sonarGate(config.sonarProject);
    } catch (err) {
      gate = { status: 'UNKNOWN', reason: err.message };
    }
    // The gate that decides merges is the branch analysis after push; here we
    // record the current main gate and refuse to open a PR into a red main
    // unless the fix itself is the gate repair (tier A docs/log fixes).
    checks.push({
      name: 'sonarqube-gate-main',
      ok: gate.status === 'OK' || item.tier === 'A',
      detail: `main gate=${gate.status}${item.tier === 'A' ? ' (tier A fix allowed to open PR for branch analysis)' : ''}`,
    });
  } else {
    checks.push({ name: 'sonarqube-gate-main', ok: true, detail: 'SonarQube project not configured yet — PR opens for branch analysis; merge stays blocked until the quality gate passes' });
  }
  return { ok: checks.every((c) => c.ok), checks, guard, gate };
}

// Idempotent PR: search by branch first, never duplicate.
export async function openPrIdempotent(ownerRepo, token, { branch, title, body }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'foreman-night-crew',
  };
  const owner = ownerRepo.split('/')[0];
  const existing = await fetch(
    `https://api.github.com/repos/${ownerRepo}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`,
    { headers },
  ).then((r) => r.json());
  if (Array.isArray(existing) && existing.length) {
    return { created: false, url: existing[0].html_url, number: existing[0].number };
  }
  const res = await fetch(`https://api.github.com/repos/${ownerRepo}/pulls`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, head: branch, base: 'main' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`create PR failed HTTP ${res.status}: ${data.message ?? ''}`);
  return { created: true, url: data.html_url, number: data.number };
}
