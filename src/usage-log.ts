import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface UsageLogRecord {
  cmd: string;
  durationMs: number;
  status: 'ok' | 'differences' | 'error';
  cacheHit?: boolean;
  rawBytes?: number;
  outputChars?: number;
  changes?: number;
  assets?: { unique: number; references: number };
  verification?: { pass: number; warn: number; fail: number; known?: number; matched?: number; total?: number; diffPercent?: number };
}

const REPORT_HEADER = `# figcheck usage report

Local command statistics. Keep this report private. Do not add design links, account names
or project data to notes. Token estimates use four characters per token.
Set \`FIGCHECK_NO_LOG=1\` to disable logging.

`;

export function defaultReportPath(): string | undefined {
  const override = process.env.FIGCHECK_USAGE_REPORT;
  if (override && override.trim()) return override.trim();
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const existing = path.resolve(thisDir, '..', 'USAGE-REPORT.md');
  return fs.existsSync(existing) ? existing : undefined;
}

export function detectCaller(): string {
  const caller = process.env.FIGCHECK_CALLER;
  if (caller) return ['cli', 'claude', 'codex', 'antigravity'].includes(caller) ? caller : 'cli';
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_SSE_PORT || process.env.CLAUDE_CODE_ENTRYPOINT) {
    return 'claude';
  }
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_CI || process.env.CODEX_SANDBOX) {
    return 'codex';
  }
  if (process.env.ANTIGRAVITY_AGENT || process.env.GEMINI_CLI || process.env.AGY_CONVERSATION_ID) {
    return 'antigravity';
  }
  return 'cli';
}

function formatLocalTimestamp(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

export function publicUrl(value: string): string {
  if (value.startsWith('data:')) return 'data:[omitted]';
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    const node = url.searchParams.get('node-id');
    url.search = '';
    url.hash = '';
    if (node && /^(?:www\.)?figma\.com$/i.test(url.hostname) && /^[I0-9:;-]+$/.test(node)) {
      url.searchParams.set('node-id', node);
    }
    return url.href;
  } catch {
    return '[invalid URL]';
  }
}

export function publicMessage(value: string): string {
  return value.replace(/(?:https?:\/\/|file:\/\/|data:)[^\s"'`]+/gi, publicUrl)
    .replace(/((?:token|api[-_]?key|password|secret|authorization)\s*[=:]\s*)[^\s,]+/gi, '$1[omitted]')
    .replace(/[\r\n`]+/g, ' ');
}

export function appendUsageEntry(record: UsageLogRecord, reportPath = defaultReportPath()): string | null {
  if (!reportPath || process.env.FIGCHECK_NO_LOG === '1') return null;
  if (!['outline', 'spec', 'diff', 'assets', 'verify'].includes(record.cmd)) return null;

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  if (!fs.existsSync(reportPath)) {
    fs.writeFileSync(reportPath, REPORT_HEADER, 'utf8');
  }

  const ts = formatLocalTimestamp(new Date());
  const caller = detectCaller();
  const lines: string[] = [
    `## ${ts} · ${caller} — \`figcheck ${record.cmd}\``,
    `- status: ${record.status} · duration: ${(record.durationMs / 1000).toFixed(2)}s${record.cacheHit !== undefined ? ` · cache: ${record.cacheHit ? 'hit' : 'miss'}` : ''}`,
  ];

  if (record.outputChars !== undefined) {
    const outTok = Math.round(record.outputChars / 4);
    if (record.rawBytes !== undefined && record.rawBytes > 0) {
      const rawTok = Math.round(record.rawBytes / 4);
      const savedTok = Math.max(0, rawTok - outTok);
      const pct = (100 - (record.outputChars / record.rawBytes) * 100).toFixed(2);
      lines.push(`- output: ${record.outputChars.toLocaleString()} chars (≈ ${outTok.toLocaleString()} tok) vs raw Figma JSON: ${record.rawBytes.toLocaleString()} bytes (≈ ${rawTok.toLocaleString()} tok)`);
      lines.push(`- **saved ≈ ${savedTok.toLocaleString()} tok (-${pct}%)**`);
    } else {
      lines.push(`- output: ${record.outputChars.toLocaleString()} chars (≈ ${outTok.toLocaleString()} tok)`);
    }
  }

  if (record.changes !== undefined) lines.push(`- diff changes: ${record.changes}`);
  if (record.assets) lines.push(`- assets exported: ${record.assets.unique} unique (${record.assets.references} refs)`);
  const result = record.verification;
  if (result) {
    const layers = result.total === undefined ? '' : ` · layers: ${result.matched}/${result.total}`;
    const visual = result.diffPercent === undefined ? '' : ` · visual diff: ${result.diffPercent}%`;
    const known = result.known === undefined ? '' : ` (${result.known} known)`;
    lines.push(`- verify summary: ${result.pass} PASS, ${result.warn} WARN, ${result.fail} FAIL${known}${layers}${visual}`);
  }

  lines.push('- [ ] _commentary pending: what it was for, what genuinely helped, missing features, surprises/errors_');
  lines.push('');

  fs.appendFileSync(reportPath, lines.join('\n') + '\n', 'utf8');
  return reportPath;
}
