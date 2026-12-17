// Secret redaction and scanning. Every log line, queue checkpoint, error
// message and PR body passes through here before it can be persisted or
// published. Fail closed: if a secret pattern survives redaction, the
// caller must refuse to write/publish.
const PATTERNS = [
  // GitHub tokens: classic, OAuth (gho_), user-to-server, server-to-server,
  // refresh, and fine-grained PATs.
  { name: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'github-fine-grained-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  // Credentials embedded in URLs: https://user:pass@host / x-access-token:tok@
  { name: 'url-credentials', re: /(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+:[^/@\s]+@/gi, replace: '$1[REDACTED]@' },
  // Authorization headers and bearer tokens.
  { name: 'authorization-header', re: /\b(Authorization\s*[:=]\s*)(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: '$1[REDACTED]' },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/g },
  // Common provider keys.
  { name: 'openai-style-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  // Generic assignments: token=..., "api_key": "...", password: ...
  {
    name: 'credential-assignment',
    re: /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|token)\s*["']?\s*[:=]\s*["']?)[^\s"',}]{8,}/gi,
    replace: '$1[REDACTED]',
  },
];

export function redactSecrets(value) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (const { re, replace } of PATTERNS) {
    out = out.replace(re, replace ?? '[REDACTED]');
  }
  return out;
}

// Deep-redact every string in a JSON-safe structure.
export function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}

export function findSecrets(text) {
  if (typeof text !== 'string') return [];
  const hits = [];
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) hits.push(name);
    re.lastIndex = 0;
  }
  return hits;
}

// Redact, then verify nothing secret-shaped remains. Throws if it does.
export function assertNoSecrets(text, context = 'value') {
  const hits = findSecrets(text);
  if (hits.length) {
    throw new Error(`secret pattern survived redaction in ${context}: ${hits.join(', ')}`);
  }
  return text;
}

export function safeError(err, max = 300) {
  const raw = err?.stderr?.toString?.() || err?.message || String(err);
  return assertNoSecrets(redactSecrets(raw), 'error message').slice(0, max);
}
