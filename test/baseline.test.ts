import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { applyBaseline } from '../src/baseline.ts';
import { comparePngBuffers, type VisualDiffResult } from '../src/png-diff.ts';
import { formatVerifyReport, type CheckFinding, type VerifyReport } from '../src/verify.ts';

function temporaryDirectory(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function accepted(findings: CheckFinding[], visual?: VisualDiffResult): VerifyReport {
  return {
    runId: 'accepted', status: 'differences', completedAt: '', source: {}, fileKey: 'file', nodeId: '1:1', appUrl: '',
    selector: 'main', viewport: { width: 128, height: 64 }, summary: { pass: 0, warn: 0, fail: findings.length },
    findings, recommendations: [], ...(visual ? { visual } : {}),
  };
}

const card: CheckFinding = { level: 'FAIL', category: 'layer', figmaId: '1:2', message: 'Layer "Card"',
  issues: ['pos (+5, +0)px (DOM 25,0 vs Figma 20,0)'] };
const label: CheckFinding = { level: 'FAIL', category: 'text', figmaId: '1:3', domSelector: 'p._title_a1b2_10',
  message: 'Label [1:3 <-> p._title_a1b2_10]: Expected "Save", found "Send"' };
const missing: CheckFinding = { level: 'FAIL', category: 'text', message: 'Missing 1/3 static Figma labels: "One"',
  missingLabels: ['One'], missingLayerIds: ['1:4'] };

test('a baseline accepts equal differences and reports changed values and added labels', () => {
  const baseline = accepted([card, label, missing]);
  const same = [card, { ...label, domSelector: 'p._title_a1b2_12', message: label.message.replace('_10', '_12') }, missing]
    .map(finding => ({ ...finding }));
  assert.deepEqual(applyBaseline(same, undefined, baseline), { runId: 'accepted', known: 3, new: 0 });
  assert.ok(same.every(finding => finding.known && finding.level === 'FAIL'));

  const moved: CheckFinding = { ...card, issues: ['pos (+50, +0)px (DOM 70,0 vs Figma 20,0)'] };
  const extra: CheckFinding = { ...missing, missingLabels: ['One', 'Two'], missingLayerIds: ['1:4', '1:5'] };
  assert.deepEqual(applyBaseline([moved, extra], undefined, baseline), { runId: 'accepted', known: 0, new: 2 });
  assert.match(extra.message, / \(new: Two\)$/);
});

test('a baseline tolerates small visual drift but not a larger or a new failed tile', t => {
  const image = (rows: number) => {
    const png = new PNG({ width: 64, height: 32 });
    png.data.fill(255);
    for (let p = 0; p < rows * png.width; p++) if (p % png.width < 32) png.data.writeUInt32BE(0x000000ff, 4 * p);
    return PNG.sync.write(png);
  };
  const dir = temporaryDirectory(t);
  const compare = (rows: number) => comparePngBuffers(image(0), image(rows), dir, { tileSize: 32, maxDiff: 90, maxRegionDiff: 15 });
  const count = (rows: number, baseline: VerifyReport) =>
    applyBaseline([{ level: 'FAIL', category: 'visual', message: 'Visual diff' }], compare(rows), baseline).new;
  const baseline = accepted([], compare(8));
  assert.equal(count(9, baseline), 0);
  assert.equal(count(10, baseline), 1);
  assert.equal(count(8, accepted([])), 1);
  const known = accepted([{ ...card, known: true }, { level: 'FAIL', category: 'visual', message: 'Visual diff', known: true }]);
  assert.match(formatVerifyReport(known), /\[FAIL known\] \(visual\) Visual diff/);
  assert.doesNotMatch(formatVerifyReport(known), /Card/);
});

test('the CLI fails only on new differences and refuses an unusable baseline', t => {
  const dir = temporaryDirectory(t);
  fs.mkdirSync(path.join(dir, 'figcheck-v1'));
  const bounds = (width: number, height: number) => ({ x: 0, y: 0, width, height });
  const document = { id: '1:1', type: 'FRAME', name: 'Screen', absoluteBoundingBox: bounds(320, 200), children: [
    { id: '1:2', type: 'FRAME', name: 'Panel', absoluteBoundingBox: bounds(320, 100), layoutMode: 'VERTICAL',
      paddingTop: 0, itemSpacing: 0, children: [] },
  ] };
  fs.writeFileSync(path.join(dir, 'figcheck-v1', 'fixtureFileKey__1_1-full.json'), JSON.stringify({ document, version: '42' }));
  const out = path.join(dir, 'out');
  const latest = path.join(out, 'verify-report.json');
  const run = (style: string, ...extra: string[]) => spawnSync(process.execPath, ['src/cli.ts', 'verify', 'fixtureFileKey:1:1',
    '--app', 'data:text/html,' + encodeURIComponent('<style>body{margin:0}main{' + style + '}</style><main></main>'),
    '--selector', 'main', '--only', 'Panel', '--out', out, '--offline', '--no-visual', '--wait', '0', ...extra],
  { encoding: 'utf8', env: { ...process.env, FIGCHECK_NO_LOG: '1', FIGCHECK_CACHE_DIR: dir } });
  const read = (): VerifyReport & { artifactDir: string } => JSON.parse(fs.readFileSync(latest, 'utf8'));

  assert.equal(run('width:320px;height:90px').status, 1);
  const first = read();
  const file = path.join(first.artifactDir, 'verify-report.json');
  const known = run('width:320px;height:90px', '--baseline', file);
  assert.equal(known.status, 0, known.stderr + known.stdout);
  assert.match(known.stdout, new RegExp('Baseline ' + first.runId + ' \\| 1 known, 0 new FAIL'));
  assert.equal(read().status, 'passed');
  assert.equal(read().summary.fail, 1);
  const regression = run('width:300px;height:90px', '--baseline', file);
  assert.equal(regression.status, 1);
  assert.match(regression.stdout, /1 known, 1 new FAIL/);
  assert.doesNotMatch(regression.stdout, /Root height/);

  const before = fs.readFileSync(latest, 'utf8');
  const overwritten = run('width:320px;height:90px', '--baseline', latest);
  assert.equal(overwritten.status, 2);
  assert.equal(fs.readFileSync(latest, 'utf8'), before);
  const viewport = run('width:320px;height:90px', '--baseline', file, '--viewport', '640x200');
  assert.equal(viewport.status, 2);
  assert.match(viewport.stderr, /different viewport/);
  const pending = path.join(dir, 'running.json');
  fs.writeFileSync(pending, JSON.stringify({ ...first, status: 'running' }));
  const incomplete = run('width:320px;height:90px', '--baseline', pending);
  assert.equal(incomplete.status, 2);
  assert.match(incomplete.stderr, /completed verify report/);
});
