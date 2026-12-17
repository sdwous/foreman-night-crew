// Surgeon: one bounded item at a time, in an isolated worktree.
// Tier-A items have deterministic codemods (reviewed by Tirion when available);
// everything else is handed to the Tirion CLI headlessly. A fix is only
// accepted after the Verifier passes — this module never merges anything.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets, safeError } from './security.mjs';

export function tirionAvailable() {
  try {
    execFileSync('/home/hatch/.local/bin/tirion', ['--version'], { stdio: 'pipe', timeout: 15000, env: { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin' } });
    return true;
  } catch {
    return false;
  }
}

export function runTirion(prompt, cwd, timeoutMs = 45 * 60 * 1000) {
  // One local-model Tirion turn prompt-processes ~8.3k tokens at
  // ~10 tok/s on a small VM, so the old 10-minute cap always timed out.
  // Env defaults keep the run free/local; explicit env wins.
  const out = execFileSync('/home/hatch/.local/bin/tirion', ['--prompt', prompt], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      TIRION_OFFLINE: '1',
      TIRION_BUILD_PROVIDER_PROFILE: 'ollama',
      OLLAMA_NUM_CTX: '16384',
      ...process.env,
      PATH: '/usr/local/bin:/usr/bin:/bin',
    },
  });
  return redactSecrets(out).slice(-4000);
}

const codemods = {
  'docs-drift-script'(item, worktree) {
    const pkgPath = join(worktree, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkg.scripts = pkg.scripts ?? {};
    // Point the documented script at the real test entry if that is the intent,
    // otherwise add a harmless placeholder that fails loudly instead of silently.
    pkg.scripts[item.script] = item.script.includes('test')
      ? 'node --test'
      : item.script.includes('lint')
        ? 'for f in src/*.mjs; do node --check "$f" || exit 1; done'
        : `echo "TODO: implement ${item.script}" && exit 1`;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    return `added missing "${item.script}" script to package.json`;
  },
  'no-console-log'(item, worktree) {
    const path = join(worktree, item.file);
    const lines = readFileSync(path, 'utf8').split('\n');
    const kept = lines.filter((l) => !/^\s*console\.log\(.*\);?\s*$/.test(l));
    if (kept.length === lines.length) throw new Error('console.log line not safely removable');
    writeFileSync(path, kept.join('\n'));
    return `removed ${lines.length - kept.length} console.log line(s) from ${item.file}`;
  },
};

export function applyFix(item, worktree, { useTirion = true, requireTirion = false } = {}) {
  const codemod = codemods[item.rule];
  if (codemod) {
    const summary = codemod(item, worktree);
    let tirionNote = 'tirion not available on this host; deterministic codemod only';
    if (useTirion && tirionAvailable()) {
      // One retry: a local-model Tirion turn can die transiently (Ollama
      // restart / memory pressure) and must not park the whole item.
      let lastErr = null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          runTirion(
            `Review this automated fix for "${item.title}". Evidence: ${item.evidence}. ` +
              'If the change in the working tree is wrong or incomplete, correct it. ' +
              'Do not weaken tests. Do not commit secrets. Keep SonarQube checks passing.',
            worktree,
          );
          tirionNote = 'tirion reviewed the codemod in the worktree';
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (lastErr) {
        tirionNote = `tirion review failed after 2 attempts (${safeError(lastErr, 240)}); codemod kept for verifier`;
        if (requireTirion) throw new Error(tirionNote);
      }
    } else if (requireTirion) {
      throw new Error('tirion required for a qualifying shift but not available on this host');
    }
    return { summary, tirionNote, tirionUsed: tirionNote.startsWith('tirion reviewed') };
  }
  if (useTirion && tirionAvailable()) {
    runTirion(
      `Fix exactly this issue and nothing else: ${item.title}. Evidence: ${item.evidence}. ` +
        `Only touch files related to ${item.file ?? 'the issue'}. Do not weaken tests or the ` +
        'quality gate. Do not commit secrets. Keep SonarQube checks passing.',
      worktree,
    );
    return { summary: 'tirion headless fix applied', tirionNote: 'tirion --prompt', tirionUsed: true };
  }
  throw new Error(`no deterministic codemod for ${item.rule} and tirion unavailable`);
}

export function git(cwd, args, env = {}) {
  try {
    return execFileSync('/usr/bin/git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin', ...env },
    }).trim();
  } catch (err) {
    // Git echoes remote URLs (with credentials) in push errors. Never let
    // a raw git error escape this module.
    throw new Error(safeError(err, 500));
  }
}

// Push without putting the token in argv or in the remote URL: the auth
// header travels via GIT_CONFIG_* environment variables only.
export function gitPush(worktree, ownerRepo, token, branch) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return git(
    worktree,
    // --force only ever rewrites our own foreman/<fingerprint> branch,
    // so a SIGKILL between push and PR-open resumes cleanly instead of
    // dying on a non-fast-forward rejection.
    ['push', '--force', '-u', `https://github.com/${ownerRepo}.git`, branch],
    {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      GIT_TERMINAL_PROMPT: '0',
    },
  );
}

export function makeWorktree(targetDir, branch, dest) {
  if (existsSync(dest)) {
    git(targetDir, ['worktree', 'remove', '--force', dest]);
  }
  // A crashed earlier shift can leave this branch checked out in a stale
  // worktree; remove any such worktree or branch -D silently fails and
  // worktree add dies with "branch already exists".
  try {
    git(targetDir, ['worktree', 'prune']);
    const list = git(targetDir, ['worktree', 'list', '--porcelain']);
    let current = null;
    for (const line of list.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice(9);
      if (line === `branch refs/heads/${branch}` && current && current !== dest) {
        git(targetDir, ['worktree', 'remove', '--force', current]);
      }
    }
  } catch { /* best effort; branch delete below is the real gate */ }
  try {
    git(targetDir, ['branch', '-D', branch]);
  } catch { /* branch may not exist */ }
  git(targetDir, ['worktree', 'add', '-b', branch, dest, 'HEAD']);
  return dest;
}

export function dropWorktree(targetDir, dest) {
  try {
    git(targetDir, ['worktree', 'remove', '--force', dest]);
  } catch { /* already gone */ }
}
