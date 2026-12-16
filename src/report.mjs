// Morning report: honest by construction — built only from queue state and
// the hash-chained log, including everything that failed or was parked.
export function morningReport({ runId, startedAt, endedAt, items, gate, logLines }) {
  const done = items.filter((i) => i.status === 'done');
  const parked = items.filter((i) => i.status === 'parked');
  const queued = items.filter((i) => i.status === 'queued' || i.status === 'leased');
  const md = [
    `# Morning Report — FOREMAN night shift`,
    ``,
    `- Run: \`${runId}\``,
    `- Shift: ${startedAt} → ${endedAt}`,
    `- Log lines (hash-chained): ${logLines}`,
    `- SonarQube gate on main: **${gate?.status ?? 'UNKNOWN'}**`,
    `- Fixed: **${done.length}** · Parked: **${parked.length}** · Still queued: **${queued.length}**`,
    ``,
    `## Fixed (PR opened only after tests + secret scan + diff guard + gate policy passed)`,
    ...(done.length
      ? done.map((i) => `- **${i.title}**\n  - evidence: ${i.evidence}\n  - result: ${i.result?.summary ?? ''}${i.result?.pr ? `\n  - PR: ${i.result.pr}` : ''}`)
      : ['- Nothing was fixed this shift. That is the honest result.']),
    ``,
    `## Parked (with reasons — nothing silently dropped)`,
    ...(parked.length
      ? parked.map((i) => `- **${i.title}** — ${i.result?.reason ?? 'parked'}\n  - evidence: ${i.evidence}`)
      : ['- Nothing parked.']),
    ``,
    `## Still queued for the next shift`,
    ...(queued.length ? queued.map((i) => `- ${i.title}`) : ['- Queue empty.']),
    ``,
    `Auto-merge stayed OFF all shift. A human merges; SonarQube decides what may merge.`,
    ``,
  ].join('\n');
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>FOREMAN Morning Report</title>
<style>body{font-family:system-ui;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.5}code{background:#eee;padding:.1em .3em;border-radius:4px}.ok{color:#137333}.bad{color:#b3261e}</style></head>
<body><h1>🌙 FOREMAN Morning Report</h1>
<p>Run <code>${esc(runId)}</code> · ${esc(startedAt)} → ${esc(endedAt)} · ${logLines} hash-chained log lines</p>
<p>SonarQube gate on main: <strong class="${gate?.status === 'OK' ? 'ok' : 'bad'}">${esc(gate?.status ?? 'UNKNOWN')}</strong> ·
Fixed <strong>${done.length}</strong> · Parked <strong>${parked.length}</strong> · Queued <strong>${queued.length}</strong></p>
<h2>Fixed</h2><ul>${done.map((i) => `<li>${esc(i.title)}${i.result?.pr ? ` — <a href="${esc(i.result.pr)}">PR</a>` : ''}</li>`).join('') || '<li>Nothing fixed this shift.</li>'}</ul>
<h2>Parked</h2><ul>${parked.map((i) => `<li>${esc(i.title)} — ${esc(i.result?.reason ?? '')}</li>`).join('') || '<li>Nothing parked.</li>'}</ul>
<p>Auto-merge stayed OFF. A human merges; SonarQube decides what may merge.</p></body></html>`;
  return { md, html };
}
