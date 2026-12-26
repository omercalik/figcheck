import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { buildDesignContract, type ContractLayer } from '../src/contract.ts';
import { dynamicAreas, signalFindings } from '../src/dynamic.ts';
import { reviewGridBorders } from '../src/grid-borders.ts';
import { applyBaseline } from '../src/baseline.ts';
import type { IrContainer } from '../src/ir.ts';
import { matchFigmaLayersToDom, type DomElementSample } from '../src/layer-match.ts';
import { parseArgs } from '../src/options.ts';
import { pixelTargets, reviewPaintFindings } from '../src/pixel-evidence.ts';
import { comparePngBuffers } from '../src/png-diff.ts';
import { buildRecommendations } from '../src/recommendations.ts';
import { visualRegions } from '../src/verification-run.ts';
import { evaluateVerification, formatVerifyReport, runVerify, type CheckFinding, type VerifyReport } from '../src/verify.ts';

function workspace(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-diagnostics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const viewport = { width: 96, height: 48 };
const box = { x: 8, y: 8, w: 80, h: 32 };
const root: DomElementSample = {
  domIndex: 0, selector: 'main', tag: 'main', kind: 'root', box: { x: 0, y: 0, w: 96, h: 48 },
};
const wrapper: DomElementSample = {
  domIndex: 1, parentDomIndex: 0, selector: '#wrapper', tag: 'span', kind: 'container', box,
};
const control: DomElementSample = {
  domIndex: 2, parentDomIndex: 1, selector: '#control', tag: 'select', kind: 'text', box, text: 'Compact',
  bgHex: '#11151a', borderWidth: 1, borderHex: '#5f6369', radii: [6, 6, 6, 6], padding: [8, 12, 8, 12],
};
const field: ContractLayer = {
  id: 'field', name: 'Layout', path: 'Page > Layout', depth: 1, parentId: 'page', kind: 'container', box,
  bg: '#11151a', borderWidth: 1, borderColor: '#5f6369', radius: 6, padding: [8, 12, 8, 12],
};
const label: ContractLayer = {
  id: 'value', name: 'Value', path: 'Page > Layout > Value', depth: 2, parentId: field.id,
  kind: 'text', text: 'Compact', box,
};

function page() {
  return buildDesignContract('file', 'page', { k: 'box', id: 'page', name: 'Page', x: 0, y: 0, w: 96, h: 48 });
}

function matchControl(children: DomElementSample[], parent = wrapper) {
  return matchFigmaLayersToDom([field, label], [root, { ...parent, figmaId: field.id }, ...children], { viewport }).report;
}

test('the selected value keeps its text match while its select provides the paint for a transparent wrapper', () => {
  const arrow: DomElementSample = { ...control, domIndex: 3, kind: 'media', tag: 'img', text: undefined,
    box: { x: 70, y: 18, w: 8, h: 8 } };
  const report = matchControl([control, arrow]);
  const [outer, text] = report.matches;
  assert.equal(outer?.domSelector, '#wrapper');
  assert.equal(text?.domSelector, '#control');
  assert.equal(outer?.styleSource?.selector, '#control');
  assert.ok(outer?.styleSource?.wrapperIssues.some(i => i.startsWith('border none')));
  assert.deepEqual(outer?.issues, []);
  assert.equal(report.summary.matched, 2);
  assert.equal(report.summary.conformancePercent, 100);
});

test('wrong nested paint, spacing and wrapper position stay visible', () => {
  const moved = { ...box, x: box.x + 8 };
  const report = matchControl([{ ...control, box: moved, borderHex: '#ff0000', padding: [0, 0, 0, 0] }],
    { ...wrapper, box: moved });
  const issues = report.matches[0]?.issues.join(' ') ?? '';
  assert.match(issues, /pos /);
  assert.match(issues, /border #ff0000/);
  assert.match(issues, /padding /);
});

test('a competing, misaligned or separately bound descendant cannot supply a convenient style', () => {
  const alternate = { ...control, domIndex: 3, selector: '#alternate' };
  for (const result of [
    matchControl([control, alternate]),
    matchControl([{ ...control, box: { ...box, w: 70 } }]),
    matchControl([control], { ...wrapper, borderHex: '#cc0000', borderWidth: 1 }),
    matchFigmaLayersToDom([field, { ...label, parentId: 'elsewhere' }],
      [root, { ...wrapper, figmaId: field.id }, { ...control, figmaId: label.id }], { viewport }).report,
  ]) {
    assert.equal(result.matches[0]?.styleSource, undefined);
    assert.ok(result.matches[0]?.issues.some(i => i.startsWith('border ')));
  }
});

test('a transparent intermediate element does not hide a nested control', () => {
  const middle = { ...wrapper, domIndex: 4, parentDomIndex: 1 };
  const report = matchControl([middle, { ...control, parentDomIndex: 4 }]);
  assert.equal(report.matches[0]?.styleSource?.domIndex, control.domIndex);
});

test('a single full-size flex control supplies styles despite a declared gap, unlike siblings or grid tracks', () => {
  const parent = { ...wrapper, tag: 'label', display: 'flex', rowGap: 8, columnGap: 8 };
  const match = matchControl([control], parent).matches[0];
  assert.equal(match?.styleSource?.selector, '#control');
  assert.deepEqual(match?.issues, []);
  const icon: DomElementSample = {
    ...wrapper, domIndex: 3, parentDomIndex: 1, tag: 'img', kind: 'media', box: { ...box, w: 8 },
  };
  assert.equal(matchControl([control, icon], parent).matches[0]?.styleSource, undefined);
  assert.equal(matchControl([control], { ...parent, display: 'grid' }).matches[0]?.styleSource, undefined);
  assert.equal(matchControl([control], { ...parent, padding: [0, 1, 0, 1] }).matches[0]?.styleSource, undefined);
});

test('nested paint keeps intermediate opacity and identifies the control that supplies the padding', () => {
  const contract = page();
  const middle = { ...wrapper, domIndex: 4, parentDomIndex: 1, opacity: 0.5 };
  contract.layers.push({ ...field, opacity: 1 }, label);
  const { findings, layerMatching } = evaluateVerification(contract, {
    elements: [root, { ...wrapper, figmaId: field.id, opacity: 0.5 }, middle,
      { ...control, opacity: 0.5, parentDomIndex: 4, padding: [0, 9, 0, 9] }],
    rootWidth: 96, rootHeight: 48, colors: [], texts: [], fontFamilies: [],
    clippedTextCount: 0, horizontalScroll: false, mediaTallerThanParent: 0,
  });
  const match = layerMatching?.matches.find(m => m.figmaId === field.id);
  assert.ok(match);
  assert.ok(match.issues.some(issue => issue.startsWith('opacity 0.125 ')));
  const group = buildRecommendations(contract, findings, layerMatching).find(r => r.action === 'geometry');
  assert.equal(group?.example.selector, '#control');
  assert.equal(match.domSelector, '#wrapper');
});

const countGroup: ContractLayer = {
  id: 'count', name: 'Count', path: 'Page > Count', depth: 1, kind: 'container', parentId: 'page',
  box, padding: [0, 0, 0, 0], gap: 2, labelText: '3',
};
const badge: ContractLayer = {
  ...field, borderColor: undefined, borderWidth: undefined, id: 'badge', parentId: 'count', depth: 2, name: 'Badge', path: 'Page > Count > Badge',
  directTexts: ['3'], labelText: '3',
};
const badgeElement: DomElementSample = {
  ...control, borderWidth: 0, borderHex: undefined, parentDomIndex: 0, tag: 'span', text: '3', hasBoxVisual: true, box: { ...box, x: box.x + 1 },
};

test('one painted label owns the DOM match while its transparent group is measured once', () => {
  const contract = page();
  contract.layers.push(countGroup, badge);
  const { findings, layerMatching } = evaluateVerification(contract, {
    elements: [root, badgeElement], rootWidth: 96, rootHeight: 48, colors: [], texts: [], fontFamilies: [],
    clippedTextCount: 0, horizontalScroll: false, mediaTallerThanParent: 0,
  });
  assert.ok(layerMatching);
  assert.deepEqual(layerMatching.matches.map(m => m.figmaId), ['page', 'badge']);
  assert.deepEqual(layerMatching.measuredGroups.map(m => m.figmaId), ['count']);
  assert.equal(layerMatching.summary.unmatchedFigma, 0);
  assert.equal(layerMatching.summary.coveragePercent, 66.7);
  assert.deepEqual(findings.filter(f => f.level === 'FAIL'), []);
});

test('the inferred label still reports incorrect paint, padding and corners', () => {
  const cases: [Partial<DomElementSample>, string][] = [
    [{ bgHex: '#ffffff' }, 'bg '],
    [{ padding: [0, 0, 0, 0] }, 'padding '],
    [{ radii: [0, 0, 0, 0] }, 'radius '],
  ];
  for (const [change, issue] of cases) {
    const { report } = matchFigmaLayersToDom([countGroup, badge], [root, { ...badgeElement, ...change }], { viewport });
    assert.ok(report.matches.find(m => m.figmaId === badge.id)?.issues.some(s => s.startsWith(issue)));
  }
});

test('painted parents, ambiguous labels, drift and explicit bindings keep their own checks', () => {
  const match = (group: ContractLayer, node: DomElementSample, extra: ContractLayer[] = []) =>
    matchFigmaLayersToDom([group, badge, ...extra], [root, node], { viewport }).report;
  for (const report of [
    match({ ...countGroup, bg: '#000000' }, badgeElement),
    match({ ...countGroup, borderWidth: 1 }, badgeElement),
    match({ ...countGroup, padding: [0, 4, 0, 4] }, badgeElement),
    match(countGroup, { ...badgeElement, text: '4' }),
    match(countGroup, { ...badgeElement, box: { ...box, x: 20 } }),
    match(countGroup, { ...badgeElement, figmaId: 'count' }),
    match(countGroup, badgeElement, [{ ...badge, id: 'other' }]),
  ]) {
    assert.equal(report.measuredGroups.length, 0);
    assert.ok(report.unmatchedFigma.length > 0);
  }
});

function png(replace?: (x: number, y: number) => number | undefined) {
  const image = new PNG({ width: viewport.width, height: viewport.height });
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const dx = x - box.x, dy = y - box.y;
      const border = dx >= 0 && dy >= 0 && dx < box.w && dy < box.h
        && (dx === 0 || dy === 0 || dx === box.w - 1 || dy === box.h - 1);
      image.data.writeUInt32BE(replace?.(x, y) ?? (border ? 0x5f6369ff : 0xffffffff), (y * image.width + x) * 4);
    }
  }
  return PNG.sync.write(image);
}

test('only a visible inferred arrow with a small font-only difference can be reviewed', t => {
  const dir = workspace(t);
  const glyphBox = { x: 18, y: 12, w: 12, h: 12 };
  const arrow = (size: number) => png((x, y) =>
    x >= 22 && x < 22 + size && y >= 15 && y < 18 ? 0x303030ff : undefined);
  const reference = arrow(3);
  function review(text: string, image: Buffer, change: Partial<DomElementSample> = {}, masked = false) {
    const contract = page();
    contract.layers.push({ ...label, parentId: 'page', depth: 1, text, fontFamily: 'Primary',
      box: glyphBox, color: '#303030', fontSize: 12 });
    const dom: DomElementSample = { ...wrapper, kind: 'text', box: glyphBox, text,
      fontFamily: 'Primary', actualFonts: ['Fallback'], fontSize: 12, colorHex: '#303030', ...change };
    const { findings, layerMatching } = evaluateVerification(contract, {
      elements: [root, dom], rootWidth: 96, rootHeight: 48, colors: [], texts: [], fontFamilies: ['Primary'],
      clippedTextCount: 0, horizontalScroll: false, mediaTallerThanParent: 0,
    });
    assert.ok(layerMatching);
    const visual = comparePngBuffers(reference, image, dir, {
      evidenceTargets: pixelTargets(contract, layerMatching),
      masks: masked ? [{ ...glyphBox, w: 1, name: 'mask', id: 'mask' }] : [],
    });
    reviewPaintFindings(findings, layerMatching, visual.layerEvidence);
    const finding = findings.find(f => f.category === 'typography' && f.figmaId === label.id);
    assert.ok(finding);
    if (finding.level === 'WARN') {
      const advice = buildRecommendations(contract, findings, layerMatching, visual);
      assert.ok(advice.some(r => r.action === 'symbol' && r.priority === 'review'));
    }
    return finding.level;
  }
  assert.equal(review('▾', arrow(2)), 'WARN');
  const stray = png((x, y) => (x >= 22 && x <= 24 && y >= 15 && y < 18) || (x === 28 && y === 20)
    ? 0x303030ff : undefined);
  assert.equal(review('▾', stray), 'FAIL');
  assert.equal(review('A', reference), 'FAIL');
  assert.equal(review('▾', arrow(0)), 'FAIL');
  assert.equal(review('▾', arrow(1)), 'FAIL');
  assert.equal(review('▾', reference, { fontSize: 20 }), 'FAIL');
  assert.equal(review('▾', reference, { figmaId: label.id }), 'FAIL');
  assert.equal(review('▾', reference, { box: { ...glyphBox, x: 21 } }), 'FAIL');
  assert.equal(review('▾', reference, {}, true), 'FAIL');
});

function borderResult(domBox = box) {
  const contract = page();
  contract.layers.push({ ...field, bg: undefined, radius: undefined, padding: undefined });
  const { findings, layerMatching } = evaluateVerification(contract, {
    elements: [root, { ...wrapper, box: domBox }], rootWidth: 96, rootHeight: 48, colors: [], texts: [], fontFamilies: [],
    clippedTextCount: 0, horizontalScroll: false, mediaTallerThanParent: 0,
  });
  assert.ok(layerMatching);
  const targets = pixelTargets(contract, layerMatching);
  const finding = findings.find(f => f.figmaId === field.id);
  assert.ok(finding);
  assert.equal(finding.level, 'FAIL');
  return { contract, findings, layerMatching, targets, finding };
}

test('unchanged border pixels contradict a missing CSS border even if the contents differ', t => {
  const { findings, layerMatching, targets, finding } = borderResult();
  const image = png((x, y) => x === 40 && y === 20 ? 0x000000ff : undefined);
  const visual = comparePngBuffers(png(), image, workspace(t), { evidenceTargets: targets });
  assert.deepEqual(visual.layerEvidence[0]?.border, { expected: 220, identical: 220, allSides: true });
  assert.equal(visual.layerEvidence[0]?.differentRgba, 1);
  reviewPaintFindings(findings, layerMatching, visual.layerEvidence);
  assert.equal(finding.level, 'WARN');
  assert.ok(finding.pixelReview?.length);
  assert.equal(layerMatching.summary.mismatchedLayers, 1);
});

test('one changed edge pixel, a mask, a clipped area or a flat fill cannot clear a border failure', t => {
  const dir = workspace(t);
  const edge = png((x, y) => x === 8 && y === 8 ? 0x5f636aff : undefined);
  const mask = { ...box, id: 'mask', name: 'Mask', w: 1 };
  const flat = png(() => 0x5f6369ff);
  const { findings, finding, targets, layerMatching } = borderResult();
  const target = targets[0];
  assert.ok(target);
  for (const visual of [
    comparePngBuffers(png(), edge, dir, { evidenceTargets: targets }),
    comparePngBuffers(png(), png(), dir, { evidenceTargets: targets, masks: [mask] }),
    comparePngBuffers(png(), png(), dir, { evidenceTargets: targets, masks: [{ ...mask, ...box }] }),
    comparePngBuffers(png(), png(), dir, { evidenceTargets: [{ ...target, box: { ...box, x: -1 } }] }),
    comparePngBuffers(flat, flat, dir, { evidenceTargets: targets }),
  ]) {
    reviewPaintFindings(findings, layerMatching, visual.layerEvidence);
    assert.equal(finding.level, 'FAIL');
  }
});

test('a line around a slightly smaller element replaces its border only when all four sides are drawn', t => {
  const dir = workspace(t);
  const { findings, finding, targets, layerMatching } = borderResult({ x: 9, y: 9, w: 78, h: 30 });
  const review = (image: Buffer) => {
    reviewPaintFindings(findings, layerMatching, comparePngBuffers(png(), image, dir, { evidenceTargets: targets }).layerEvidence);
    return finding.level;
  };
  assert.equal(review(png((x) => x === 87 ? 0xffffffff : undefined)), 'FAIL');
  assert.equal(review(png(() => 0x5f6369ff)), 'FAIL');
  assert.equal(review(png()), 'WARN');
});

test('border evidence does not clear independent spacing or explicitly bound checks', t => {
  const { findings, finding, targets, layerMatching } = borderResult();
  const visual = comparePngBuffers(png(), png(), workspace(t), { evidenceTargets: targets });
  const explicit = layerMatching.matches.find(m => m.figmaId === field.id);
  assert.ok(explicit);
  const bound: CheckFinding = { ...finding };
  reviewPaintFindings([bound], { ...layerMatching, matches: [{ ...explicit, method: 'layer-map' }] }, visual.layerEvidence);
  assert.equal(bound.pixelReview, undefined);
  assert.equal(bound.level, 'FAIL');
  finding.issues?.push('padding 0/0/0/0px (Figma: 8/8/8/8px)');
  reviewPaintFindings(findings, layerMatching, visual.layerEvidence);
  assert.equal(finding.pixelReview?.length, 1);
  assert.equal(finding.level, 'FAIL');
});

function gridReport(t: TestContext, variant: 'frame' | 'broken' | 'masked' | 'explicit' | 'incomplete' | 'flat') {
  const contract = page();
  const elements = [root];
  for (let i = 0; i < 9; i++) {
    const id = 'cell-' + i;
    const rect = { x: 5 + (i % 3) * 11, y: 5 + Math.floor(i / 3) * 11, w: 10, h: 10 };
    if (variant === 'incomplete' && i === 4) continue;
    contract.layers.push({ ...field, id, box: rect, radius: undefined, bg: undefined, padding: undefined });
    elements.push({ ...wrapper, domIndex: i + 1, box: rect, selector: '#' + id,
      figmaId: variant === 'explicit' && !i ? id : undefined });
  }
  const { findings, layerMatching } = evaluateVerification(contract, {
    elements, rootWidth: 96, rootHeight: 48, colors: [], texts: [], fontFamilies: [],
    clippedTextCount: 0, horizontalScroll: false, mediaTallerThanParent: 0,
  });
  assert.ok(layerMatching);
  const image = (design: boolean) => png((x, y) => {
    const inside = x >= 5 && y >= 5 && x <= 36 && y <= 36;
    if (design && inside && variant === 'flat') return 0x5f6369ff;
    const frame = design && (x === 5 || y === 5 || x === 36 || y === 36);
    const gap = x === 15 || y === 15 || x === 26 || y === 26;
    const hole = !design && variant === 'broken' && x === 15 && y === 9;
    return inside && (frame || gap) && !hole ? 0x5f6369ff : 0xffffffff;
  });
  const visual = comparePngBuffers(image(true), image(false), workspace(t), {
    evidenceTargets: pixelTargets(contract, layerMatching),
    masks: variant === 'masked' ? [{ x: 15, y: 11, w: 1, h: 1, name: 'divider', id: 'mask' }] : [],
  });
  reviewPaintFindings(findings, layerMatching, visual.layerEvidence);
  reviewGridBorders(findings, visual.gridBorders ?? []);
  const report = {
    runId: 'grid', status: 'differences', completedAt: '', source: {}, fileKey: 'file', nodeId: 'page',
    appUrl: '', viewport, selector: 'main', findings, visual, layerMatching,
    recommendations: buildRecommendations(contract, findings, layerMatching, visual),
    summary: { pass: 0, warn: 0, fail: findings.filter(f => f.level === 'FAIL').length },
  } satisfies VerifyReport;
  return report;
}

test('grid summaries retain the perimeter findings and their baseline identities', t => {
  const report = gridReport(t, 'frame');
  assert.equal(report.summary.fail, 8);
  assert.equal(report.findings.filter(f => f.grid).length, 8);
  assert.equal(report.recommendations.filter(r => r.action === 'grid').length, 1);
  assert.equal(report.recommendations.find(r => r.action === 'grid')?.findingIndexes.length, 8);
  assert.equal(formatVerifyReport(report).split('[FAIL] (grid)').length, 2);
  assert.equal(formatVerifyReport(report, true).split('[FAIL] (layer)').length, 9);
  const same = gridReport(t, 'frame');
  assert.equal(applyBaseline(same.findings, same.visual, report).known, 8);
  const broken = gridReport(t, 'broken');
  assert.ok(broken.findings.some(f => f.detail === 'divider' && f.level === 'FAIL'));
  assert.ok(!broken.findings.some(f => f.grid));
  assert.ok(broken.recommendations.some(r => r.action === 'divider'));
  assert.equal(applyBaseline(broken.findings, broken.visual, report).new, 1);
});

test('masked, incomplete, flat and explicitly bound grids keep their cell findings', t => {
  for (const report of [gridReport(t, 'masked'), gridReport(t, 'explicit'), gridReport(t, 'incomplete'), gridReport(t, 'flat')]) {
    assert.deepEqual(report.visual.gridBorders, []);
    assert.ok(report.summary.fail > 0);
    assert.ok(!report.findings.some(f => f.grid));
  }
});

test('clocks, values, counters and signal graphics have distinct hints without changing label checks', () => {
  const contract = page();
  for (const [i, text] of ['09:30:11', '92.5', '3 waveforms', 'MRN 123', 'Save', '2x2', 'HIGH'].entries()) {
    contract.texts.push({ text, layerId: String(i), box, fontFamily: 'Arial', fontSize: 12, fontWeight: 400, dynamicHint: [0, 1, 3].includes(i) });
  }
  contract.layers.push(
    { ...field, id: 'signal', kind: 'media', name: 'Wave path' },
    { ...field, id: 'grid', kind: 'media', name: 'Monitor grid', path: 'Signal > Monitor grid' },
    { ...field, id: 'icon', kind: 'media', name: 'Signal', box: { ...box, w: 24, h: 24 } },
    { ...field, id: 'chart', kind: 'media', name: 'Plot' },
  );
  const hints = dynamicAreas(contract, visualRegions(contract, 'chart,0'));
  assert.deepEqual(hints.map(a => a.reason), ['explicit', 'value', 'counter', 'identifier', 'signal', 'explicit']);
  assert.equal(hints.some(a => 'text' in a || 'name' in a), false);
  assert.equal(contract.texts[2]?.dynamicHint, false);
  assert.equal(parseArgs(['verify', 'url', '--dynamic', 'chart,0']).flags.get('dynamic'), 'chart,0');
  assert.throws(() => parseArgs(['verify', 'url', '--dynamic', '0', '--no-visual']), /Visual options/);
  assert.throws(() => visualRegions(contract, 'unknown'), /Unknown region/);
});

test('signal coverage distinguishes a moving trace from an empty, dotted or filled area', t => {
  const dir = workspace(t);
  const contract = page();
  contract.layers.push({ ...field, kind: 'media', name: 'Sparkline', color: '#0088aa' });
  const areas = dynamicAreas(contract, visualRegions(contract, field.id));
  const trace = (shift: number) => png((x, y) => y === 14 + (x + shift) % 12 ? 0x0088aaff : 0xffffffff);
  const blank = png(() => 0xffffffff);
  const check = (actual: Buffer, reference = trace(0)) =>
    comparePngBuffers(reference, actual, dir, { dynamicAreas: areas });
  const moving = check(trace(6));
  assert.equal(moving.dynamic.areas[0]?.signal?.status, 'present');
  assert.deepEqual(signalFindings(moving), []);
  const missing = check(blank);
  assert.equal(missing.status, 'PASS');
  assert.equal(missing.dynamic.areas[0]?.signal?.status, 'missing');
  const failures = signalFindings(missing);
  assert.equal(failures[0]?.detail, 'signal');
  assert.equal(check(png((x, y) => x === 25 && y === 20 ? 0x0088aaff : 0xffffffff))
    .dynamic.areas[0]?.signal?.status, 'missing');
  assert.equal(check(png(() => 0x0088aaff)).dynamic.areas[0]?.signal?.status, 'filled');
  assert.equal(check(blank, blank).dynamic.areas[0]?.signal?.status, 'inconclusive');
  const masked = comparePngBuffers(trace(0), blank, dir, { dynamicAreas: areas,
    masks: [{ ...box, w: 1, name: 'skip', id: 'skip' }] });
  assert.equal(masked.dynamic.areas[0]?.signal, undefined);
  assert.deepEqual(signalFindings(masked), []);
  const known: CheckFinding = { level: 'FAIL', category: 'layer', figmaId: field.id,
    message: 'Unmatched signal', detail: 'unmatched' };
  const baseline: VerifyReport = {
    runId: 'trace', status: 'differences', completedAt: '', source: {}, fileKey: 'file', nodeId: 'page',
    appUrl: '', viewport, selector: 'main', findings: [known], visual: moving, recommendations: [],
    summary: { pass: 0, warn: 0, fail: 1 },
  };
  assert.deepEqual(applyBaseline([{ ...known }, ...failures], missing, baseline), { runId: 'trace', known: 1, new: 1 });
  assert.equal(buildRecommendations(contract, failures, undefined, missing)[0]?.action, 'signal');
});

test('dynamic pixels are counted once outside masks and never relax the thresholds', t => {
  const dir = workspace(t);
  const a = png(() => 0xffffffff);
  const b = png(() => 0x000000ff);
  const left = { id: 'a', reason: 'value' as const, x: 0, y: 0, w: 16, h: 16 };
  const second = { ...left, id: 'b', x: 8 };
  const mask = { x: 0, y: 0, w: 4, h: 16, id: 'mask', name: 'Mask' };
  const result = comparePngBuffers(a, b, dir, {
    masks: [mask], dynamicAreas: [left, second], tileSize: 16, regions: [{ ...left, name: 'First' }],
  });
  assert.equal(result.dynamic.totalPixels, 320);
  assert.equal(result.dynamic.diffPixels, 320);
  assert.equal(result.dynamic.areas[0]?.diffPixels, 192);
  assert.equal(result.dynamic.areas[1]?.diffPixels, 256);
  assert.equal(result.dynamic.otherDiffPixels, 96 * 48 - 384);
  assert.equal(result.dynamic.otherDiffPercent, 100);
  assert.equal(result.tiles[0]?.dynamicDiffPixels, 192);
  assert.equal(result.regions[0]?.dynamicDiffPixels, 192);
  assert.equal(result.diffPercent, 100);
  assert.equal(result.status, 'FAIL');
  const all = comparePngBuffers(a, b, dir, { dynamicAreas: [{ ...left, w: 96, h: 48 }] });
  assert.equal(all.dynamic.otherDiffPercent, null);
  assert.equal(all.status, 'FAIL');
});

test('two equally plausible candidates lower confidence without changing the chosen match or its findings', () => {
  const duplicate = { ...wrapper, domIndex: 2, selector: '.other' };
  const tied = matchFigmaLayersToDom([field], [root, wrapper, duplicate], { viewport }).report;
  assert.equal(tied.matches[0]?.confidence, 'low');
  assert.match(tied.matches[0]?.confidenceReason ?? '', /candidate/);
  assert.equal(tied.summary.mismatchedLayers, 1);
  assert.equal(tied.summary.confidence.low, 1);
  const bound = matchFigmaLayersToDom([field], [root, wrapper, duplicate], { viewport,
    explicitBindings: [{ key: field.id, domIndex: 2, selector: '.other' }] }).report;
  assert.equal(bound.matches[0]?.confidence, 'high');
  assert.equal(bound.summary.mismatchedLayers, 1);
  const names = matchFigmaLayersToDom([field], [root, { ...wrapper, figmaName: field.name }], { viewport }).report;
  assert.equal(names.matches[0]?.confidence, 'medium');
});

test('confidence accounts for shared text and never equates identical icon bounds with certain artwork', () => {
  const media: ContractLayer = { ...field, id: 'icon', kind: 'media' };
  const icon: DomElementSample = { ...wrapper, kind: 'media', tag: 'svg' };
  assert.equal(matchFigmaLayersToDom([media], [root, icon], { viewport }).report.matches[0]?.confidence, 'medium');
  const combined = matchFigmaLayersToDom([field, label], [root, { ...control, parentDomIndex: 0, figmaId: 'field' }], { viewport }).report;
  assert.equal(combined.combinedText.length, 1);
  assert.equal(Object.values(combined.summary.confidence).reduce((sum, n) => sum + n, 0), 2);
});

test('recommendations group instances by component ID and separate similarly named controls', () => {
  const contract = buildDesignContract('file', 'page', {
    k: 'box', name: 'Page', id: 'page', x: 0, y: 0, w: 300, h: 50,
    kids: ['a', 'a', 'b'].map<IrContainer>((cid, i) => ({
      k: 'cmp', name: 'Picker', id: 'picker' + i, cid, x: i * 100, y: 0, w: 80, h: 30,
      kids: [{ k: 'txt', name: 'Value', id: 'value' + i, txt: 'Option', t: 'Arial', fontFamily: 'Arial',
        fontSize: 12, fontWeight: 400, x: i * 100, y: 0, w: 80, h: 30 }],
    })),
  });
  const findings: CheckFinding[] = [0, 1, 2].map(i => ({
    level: 'FAIL', category: 'typography', message: 'font-size', figmaId: 'value' + i,
    issues: ['font-size 18px (Figma: 12px)'], domSelector: '#option' + i,
  }));
  findings.push({ level: 'FAIL', category: 'layer', detail: 'binding', message: 'Missing target' });
  const recommendations = buildRecommendations(contract, findings);
  assert.equal(recommendations.length, 3);
  assert.equal(recommendations[0]?.action, 'binding');
  assert.equal(recommendations[1]?.componentId, 'a');
  assert.deepEqual(recommendations[1]?.instanceIds, ['picker0', 'picker1']);
  assert.deepEqual(recommendations[1]?.findingIndexes, [0, 1]);
  assert.equal(recommendations[1]?.example.selector, '#option0');
  assert.equal(recommendations[2]?.componentId, 'b');
});

test('uncertain matches request a binding and data hints do not hide a missing static label', t => {
  const contract = page();
  contract.layers.push(field, label);
  const report = matchFigmaLayersToDom([field], [root, wrapper, { ...wrapper, domIndex: 2 }], { viewport }).report;
  const visual = comparePngBuffers(png(), png(), workspace(t), {
    dynamicAreas: [{ ...box, id: label.id, reason: 'counter' }],
  });
  const findings: CheckFinding[] = [
    { level: 'FAIL', category: 'layer', figmaId: field.id, message: 'Missing border' },
    { level: 'FAIL', category: 'text', missingLayerIds: [label.id], message: 'Missing label' },
  ];
  const suggestions = buildRecommendations(contract, findings, report, visual);
  assert.ok(suggestions.some(s => s.action === 'match' && s.priority === 'inspect'));
  assert.ok(suggestions.some(s => s.action === 'dynamic' && s.priority === 'inspect'));
  assert.ok(findings.every(f => f.level === 'FAIL'));
});

test('Chromium reports the nested style source and a real border error even without a reference image', async t => {
  const contract = page();
  contract.layers.push({ ...field, borderColor: '#ff0000' }, label);
  const html = `<style>
    body{margin:0}main{width:96px;height:48px;padding:8px;box-sizing:border-box}
    span,select{display:block;width:80px;height:32px;box-sizing:border-box}
    #wrapper{display:flex;gap:8px}
    select{background:#11151a;border:1px solid #5f6369;border-radius:6px;padding:8px 12px}
    </style><main><span id="wrapper" data-figma-id="field"><select id="control"><option>Compact</option></select></span></main>`;
  const result = await runVerify(contract, { appUrl: 'data:text/html,' + encodeURIComponent(html),
    selector: 'main', noVisual: true, waitMs: 0, outDir: workspace(t) });
  const match = result.layerMatching?.matches.find(m => m.figmaId === field.id);
  assert.equal(match?.styleSource?.selector, '#control');
  assert.equal(result.visual, undefined);
  assert.equal(result.status, 'differences');
  assert.ok(result.findings.some(f => f.level === 'FAIL' && f.message.includes('border #5f6369')));
  assert.ok(result.recommendations.some(s => s.action === 'style' && s.example.selector === '#control'));
  const formatted = formatVerifyReport(result);
  assert.match(formatted, /Match confidence/);
  assert.match(formatted, /Component recommendations/);
});

test('only a pinned, unmasked screenshot can soften a border painted by an inset shadow', async t => {
  const dir = workspace(t);
  const previous = process.env.FIGCHECK_CACHE_DIR;
  process.env.FIGCHECK_CACHE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = previous;
  });
  const cache = path.join(dir, 'figcheck-v1');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'file__page-pinned-v42.png'), png());
  fs.writeFileSync(path.join(cache, 'file__page-v41.png'), png());
  const { contract } = borderResult();
  const html = `<style>
    body{margin:0}main{position:relative;width:96px;height:48px;background:white}
    div{position:absolute;left:8px;top:8px;width:80px;height:32px;box-shadow:inset 0 0 0 1px #5f6369}
    </style><main><div></div></main>`;
  const opts = { appUrl: 'data:text/html,' + encodeURIComponent(html), selector: 'main', outDir: dir,
    waitMs: 0, offline: true, version: '42' };
  const result = await runVerify(contract, opts);
  assert.equal(result.status, 'passed');
  assert.equal(result.findings.find(f => f.figmaId === field.id)?.level, 'WARN');
  assert.equal(result.recommendations[0]?.action, 'border');
  const masked = await runVerify(contract, { ...opts, visualOptions: { masks: visualRegions(contract, field.id) } });
  assert.equal(masked.status, 'differences');
  const legacy = await runVerify(contract, { ...opts, version: '41' });
  assert.equal(legacy.source.image, 'legacy-unverified');
  assert.equal(legacy.status, 'differences');
});
