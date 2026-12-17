// Scout: deterministic findings only. Every work item carries evidence
// (a URL or a file+line), never an LLM claim.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fingerprint } from './queue.mjs';

async function getJson(url, headers = {}) {
  // Hard timeout: a hung egress must fail the scout source, never the shift.
  const res = await fetch(url, {
    headers: { 'User-Agent': 'foreman-night-crew', ...headers },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

export async function scoutSonar(projectKey, target) {
  if (!projectKey) return [];
  const base = 'https://sonarcloud.io/api';
  const data = await getJson(
    `${base}/issues/search?componentKeys=${encodeURIComponent(projectKey)}&resolved=false&ps=100`,
  );
  return (data.issues ?? []).map((issue) => ({
    fingerprint: fingerprint(issue.rule, issue.component, String(issue.line ?? ''), target),
    source: 'sonarqube',
    rule: issue.rule,
    title: issue.message,
    file: issue.component.split(':').pop(),
    line: issue.line ?? null,
    severity: { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 }[issue.severity] ?? 1,
    evidence: `https://sonarcloud.io/project/issues?id=${encodeURIComponent(projectKey)}&open=${issue.key}`,
    tier: 'B',
  }));
}

export async function sonarGate(projectKey) {
  if (!projectKey) return { status: 'UNKNOWN', reason: 'no SonarQube project configured' };
  const data = await getJson(
    `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`,
  );
  return { status: data.projectStatus?.status ?? 'UNKNOWN', conditions: data.projectStatus?.conditions ?? [] };
}

export async function scoutGitHub(ownerRepo, token, target) {
  if (!ownerRepo) return [];
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const prs = await getJson(`https://api.github.com/repos/${ownerRepo}/pulls?state=open&per_page=50`, headers);
  return prs
    .filter((pr) => !pr.head.ref.startsWith('foreman/'))
    .map((pr) => ({
      fingerprint: fingerprint('open-pr', String(pr.number), pr.head.sha, target),
      source: 'github',
      rule: 'open-pr',
      title: `Open PR #${pr.number}: ${pr.title}`,
      file: null,
      severity: 2,
      evidence: pr.html_url,
      tier: 'B',
    }));
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

// Docs drift: README documents npm scripts that do not exist (or vice versa),
// and source files carry leftover console.log / TODO debt.
export function scoutLocal(targetDir, target, baseSha = 'HEAD') {
  const items = [];
  const pkgPath = join(targetDir, 'package.json');
  const readmePath = join(targetDir, 'README.md');
  if (existsSync(pkgPath) && existsSync(readmePath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const readme = readFileSync(readmePath, 'utf8');
    const documented = [...readme.matchAll(/npm run ([a-z0-9:_-]+)/gi)].map((m) => m[1]);
    for (const script of new Set(documented)) {
      if (!pkg.scripts?.[script]) {
        items.push({
          fingerprint: fingerprint('docs-drift-script', 'README.md', script, target),
          overlapKey: `docs-drift-script|README.md|${script}|${baseSha}`,
          source: 'docs-drift',
          rule: 'docs-drift-script',
          title: `README documents "npm run ${script}" but package.json has no such script`,
          file: 'README.md',
          script,
          severity: 3,
          evidence: `README.md mentions npm run ${script}; package.json scripts: ${Object.keys(pkg.scripts ?? {}).join(', ') || '(none)'}`,
          tier: 'A',
        });
      }
    }
  }
  for (const file of walk(targetDir)) {
    if (!/\.(mjs|js|ts)$/.test(file) || file.includes('/test/')) continue;
    const rel = relative(targetDir, file);
    const lines = readFileSync(file, 'utf8').split('\n');
    // One work item per file: line-level items from the same base produced
    // overlapping duplicate PRs. The codemod removes every leftover line.
    const hits = lines
      .map((line, i) => ({ line: line.trim(), n: i + 1 }))
      .filter(({ line }) => /console\.log\(/.test(line));
    if (hits.length) {
      items.push({
        fingerprint: fingerprint('no-console-log', rel, baseSha, target),
        overlapKey: `no-console-log|${rel}|${baseSha}`,
        source: 'local-scan',
        rule: 'no-console-log',
        title: `Leftover console.log in ${rel} (${hits.length} line${hits.length === 1 ? '' : 's'})`,
        file: rel,
        line: hits[0].n,
        severity: 2,
        evidence: hits.map(({ line, n }) => `${rel}:${n}: ${line}`).join('; '),
        tier: 'A',
      });
    }
  }
  return items;
}
