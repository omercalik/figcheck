import fs from 'node:fs';
import path from 'node:path';
import type { VisualDiffResult } from './png-diff.ts';
import type { CheckFinding, VerifyReport } from './verify.ts';

// Identical captures with moving waveforms changed a tile by up to 3.4 percentage points.
const VISUAL_DRIFT = 5;

type Target = Pick<VerifyReport, 'fileKey' | 'nodeId' | 'source' | 'viewport' | 'selector'>;

const targetFields: Array<[string, (target: Target) => string | undefined]> = [
  ['Figma file', t => t.fileKey],
  ['frame', t => t.source.frameId],
  ['layer', t => t.nodeId],
  ['design version', t => t.source.version],
  ['viewport', t => t.viewport.width + 'x' + t.viewport.height],
  ['selector', t => t.selector],
];

function isCompletedReport(value: unknown): value is VerifyReport {
  return typeof value === 'object' && value !== null
    && 'status' in value && (value.status === 'passed' || value.status === 'differences')
    && 'findings' in value && Array.isArray(value.findings)
    && 'source' in value && typeof value.source === 'object' && value.source !== null
    && 'viewport' in value && typeof value.viewport === 'object' && value.viewport !== null;
}

export function loadBaseline(file: string | undefined, outDir: string): VerifyReport | undefined {
  if (!file) return undefined;
  // Every run overwrites this file, so a failed run would become the next baseline.
  if (path.relative(path.resolve(outDir, 'verify-report.json'), path.resolve(file)) === '') {
    throw new Error('--baseline cannot use the latest report in --out. Use the report in runs/<run-id>/ or a copy.');
  }
  const report: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isCompletedReport(report)) throw new Error('--baseline must be a completed verify report');
  return report;
}

export function checkBaselineTarget(baseline: Target, current: Target): void {
  const different = targetFields.filter(([, read]) => read(baseline) !== read(current)).map(([name]) => name);
  if (different.length) throw new Error('The baseline has a different ' + different.join(', ') + '. Accept a new report for this target.');
}

function parts(finding: CheckFinding): Array<{ key: string; text: string }> {
  if (finding.missingLayerIds) {
    return finding.missingLayerIds.map((id, i) => ({ key: 'missing|' + id, text: finding.missingLabels?.[i] ?? id }));
  }
  // Generated class names in the selector can change with every stylesheet edit.
  const issues = finding.issues?.length ? finding.issues : [finding.message.replace(finding.domSelector ?? '', '')];
  return issues.map(issue => ({ key: (finding.figmaId ?? '') + '|' + issue, text: issue }));
}

function newVisualIssues(finding: CheckFinding, visual: VisualDiffResult, accepted?: VisualDiffResult): string[] {
  const grew = (now: number | null, before?: number | null) => typeof before !== 'number' || (now ?? 0) > before + VISUAL_DRIFT;
  const known = [...(accepted?.tiles ?? []), ...(accepted?.regions ?? [])];
  const areas = [...visual.tiles, ...visual.regions].filter(area => area.status === 'FAIL'
    && grew(area.diffPercent, known.find(k => k.id === area.id && k.w === area.w && k.h === area.h)?.diffPercent));
  const issues = areas.map(area => ({ id: area.id, text: area.name + ' ' + area.diffPercent + '%' }));
  if (finding.figmaId) return issues.filter(issue => issue.id === finding.figmaId).map(issue => issue.text);
  const { width, height } = visual.implSize;
  if (visual.sizeMismatch && (accepted?.implSize.width !== width || accepted.implSize.height !== height)) {
    issues.unshift({ id: '', text: 'size ' + width + 'x' + height });
  }
  if (visual.globalStatus === 'FAIL' && grew(visual.diffPercent, accepted?.diffPercent)) {
    issues.unshift({ id: '', text: 'global ' + visual.diffPercent + '%' });
  }
  return issues.map(issue => issue.text);
}

export function applyBaseline(
  findings: CheckFinding[], visual: VisualDiffResult | undefined, baseline: VerifyReport,
): { runId: string; known: number; new: number } {
  const accepted = new Set(baseline.findings.filter(f => f.level === 'FAIL').flatMap(parts).map(part => part.key));
  const counts = { runId: baseline.runId, known: 0, new: 0 };
  for (const finding of findings) {
    if (finding.level !== 'FAIL') continue;
    const all = parts(finding);
    const added = finding.category === 'visual' && visual
      ? newVisualIssues(finding, visual, baseline.visual)
      : all.filter(part => !accepted.has(part.key)).map(part => part.text);
    if (!added.length) {
      finding.known = true;
      counts.known++;
      continue;
    }
    counts.new++;
    if (finding.category === 'visual' || added.length < all.length) finding.message += ' (new: ' + added.join(', ') + ')';
  }
  return counts;
}
