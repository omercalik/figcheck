import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { buildDesignContract, type ContractLayer } from '../src/contract.ts';
import { diffRawIr } from '../src/diff.ts';
import { fetchFigmaImages, fetchFigmaNode, type FigmaNode, type FigmaPaint } from '../src/figma-api.ts';
import { collapseRepeats, collectAssets, extractRawIr, renderDsl } from '../src/ir.ts';
import { checkTextStyleIssues, matchFigmaLayersToDom, type DomElementSample } from '../src/layer-match.ts';
import { parseArgs, parseWidths } from '../src/options.ts';
import { comparePngBuffers } from '../src/png-diff.ts';
import { designViewport, selectDesign, selectDiffPairs } from '../src/regions.ts';
import { measureGroups } from '../src/group-analysis.ts';
import { publicMessage, publicUrl } from '../src/usage-log.ts';
import { visualRegions } from '../src/verification-run.ts';
import { evaluateVerification, fetchCachedFigmaPng, formatVerifyReport, responsiveFindings, runVerify, waitForVisible, type VerifyReport } from '../src/verify.ts';
import { chromium } from 'playwright-core';

// Linux runners have no Arial. Chromium renders it as Liberation Sans there.
const systemFont = process.platform === 'linux' ? 'Liberation Sans' : 'Arial';

function temporaryDirectory(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-regression-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function design(x = 0, offset = 12, width = 320): FigmaNode {
  return {
    id: '1:1', name: 'Page', type: 'FRAME',
    absoluteBoundingBox: { x, y: x, width: 1440, height: 1024 },
    children: [{
      id: '1:2', name: 'Panel', type: 'FRAME', layoutMode: 'HORIZONTAL',
      absoluteBoundingBox: { x: x + offset, y: x + 20, width, height: 100 },
      children: [{
        id: '1:3', name: 'Title', type: 'TEXT', characters: 'Save',
        style: { fontFamily: systemFont, fontSize: 12, fontWeight: 400 },
        absoluteBoundingBox: { x: x + offset + 8, y: x + 28, width: 40, height: 16 },
      }],
    }],
  };
}

test('region selection rejects missing, partial, ambiguous and nested requests before flattening', () => {
  const source = design();
  const panel = source.children?.[0];
  assert.ok(panel);
  assert.throws(() => selectDesign(source, ['Ghost'], {}), /Unknown region/);
  assert.throws(() => selectDesign(source, ['Panel', 'Ghost'], {}), /Ghost/);
  assert.throws(() => selectDesign(source, ['Panel', 'Title'], {}), /contain each other/);
  assert.throws(() => selectDesign(source, ['Panel', '1:2'], {}), /distinct/);
  const scoped = selectDesign(source, ['Page > Panel'], {});
  assert.ok(scoped.k === 'box' && scoped.id === '1:2' && scoped.w === 320);
  assert.deepEqual(designViewport(source), { width: 1440, height: 1024 });
  assert.deepEqual(designViewport(source, '1280x720'), { width: 1280, height: 720 });
  assert.throws(() => designViewport(source, '10x0'), /viewport/);
  source.children?.push({ ...panel, id: '1:4' });
  assert.throws(() => selectDesign(source, ['Panel'], {}), /Ambiguous.*1:2.*1:4/);
  const second = selectDesign(source, ['1-4'], {});
  assert.ok(second.k === 'box' && second.id === '1:4');
});

test('default chrome handles component namespaces and keeps explicitly selected content', () => {
  for (const name of ['Library/Navbar', 'Library/Web/Footer']) {
    const source = design();
    const panel = source.children?.[0];
    assert.ok(panel);
    panel.name = name;
    panel.type = 'INSTANCE';
    const compact = selectDesign(source, [], { collapseNames: 'chrome' });
    assert.ok(compact.k === 'box' && compact.kids?.[0]?.k === 'ref');
    const selected = selectDesign(source, ['1:2'], { collapseNames: 'chrome' });
    assert.match(renderDsl(selected), /Save/);
    const [pair] = selectDiffPairs(source, source, ['1:2'], 'chrome');
    assert.ok(pair?.before && pair.after);
    assert.match(renderDsl(pair.before), /Save/);
    assert.match(renderDsl(pair.after), /Save/);
    assert.match(renderDsl(selectDesign(source, [], { collapseNames: new Set() })), /Save/);
  }
});

test('ordinary footers and navigation frames keep their content and changes', () => {
  for (const name of ['Footer', 'Navbar', 'Library/Footer', 'Library/Navbar']) {
    const source = design();
    const panel = source.children?.[0];
    assert.ok(panel);
    panel.name = name;
    const before = selectDesign(source, [], { collapseNames: 'chrome' });
    assert.match(renderDsl(before), /Save/);
    const text = panel.children?.[0];
    assert.ok(text);
    text.characters = 'Cancel';
    const after = selectDesign(source, [], { collapseNames: 'chrome' });
    assert.ok(diffRawIr(before, after).length > 0);
    if (!name.includes('/')) {
      panel.type = 'INSTANCE';
      assert.match(renderDsl(selectDesign(source, [], { collapseNames: 'chrome' })), /Cancel/);
    }
  }
});

test('custom collapse names are exact and do not change the default for unrelated content', () => {
  const source = design();
  const panel = source.children?.[0];
  assert.ok(panel);
  panel.name = 'Library/Footer details';
  panel.type = 'INSTANCE';
  assert.match(renderDsl(selectDesign(source, [], { collapseNames: 'chrome' })), /Save/);
  panel.name = 'Library/Footer';
  const names = new Set(['Footer']);
  assert.match(renderDsl(selectDesign(source, [], { collapseNames: names })), /Save/);
  names.add(panel.name);
  assert.doesNotMatch(renderDsl(selectDesign(source, [], { collapseNames: names })), /Save/);
  assert.match(renderDsl(selectDesign(source, [panel.name], { collapseNames: names })), /Save/);
  assert.ok(names.has(panel.name));
});

test('diff ignores canvas movement but detects parent movement once and auto layout resizing', () => {
  const tree = (x: number, offset: number, width: number) => selectDesign(design(x, offset, width), [], {});
  const a = tree(0, 12, 320);
  assert.deepEqual(diffRawIr(a, tree(200, 12, 320)), []);
  assert.deepEqual(diffRawIr(a, tree(200, 36, 320)).map(d => d.path), ['root/Panel.position']);
  assert.deepEqual(diffRawIr(a, tree(200, 12, 360)).map(d => d.path), ['root/Panel.size']);
  assert.match(renderDsl(a, 0, { x: 0, y: 0 }), /1:2 x:12 y:20 w:320 h:100/);
});

test('scoped diff keeps the parent origin, reports one-sided layers and refuses partial or overlapping requests', () => {
  const compare = (after: FigmaNode, keys = ['Panel']) => selectDiffPairs(design(), after, keys, new Set());
  const [moved] = compare(design(200, 36));
  assert.ok(moved?.before && moved.after);
  const changes = diffRawIr(moved.before, moved.after, moved.key, moved.parents);
  assert.deepEqual(changes.map(c => c.path), ['root/Panel.position']);
  assert.match(changes[0]?.detail ?? '', /12,20 -> 36,20/);
  const [stationary] = compare(design(200));
  assert.ok(stationary?.before && stationary.after);
  assert.deepEqual(diffRawIr(stationary.before, stationary.after, stationary.key, stationary.parents), []);
  const [removed] = compare({ ...design(), children: [] });
  assert.ok(removed?.before && !removed.after);
  assert.throws(() => compare(design(), ['Panel', 'Ghost']), /Unknown region/);
  assert.throws(() => compare(design(), ['Panel', 'Title']), /contain each other/);
  assert.throws(() => compare(design(), ['Panel', '1:2']), /distinct/);
});

test('a scoped child reports its moving parent once and ignores canvas translation', () => {
  const changes = (offset: number) => {
    const [pair] = selectDiffPairs(design(), design(200, offset), ['Title'], new Set());
    assert.ok(pair?.before && pair.after);
    return diffRawIr(pair.before, pair.after, pair.key, pair.parents);
  };
  assert.deepEqual(changes(12), []);
  const moved = changes(268);
  assert.deepEqual(moved.map(e => e.path), ['root/Title.parentOffset']);
  assert.match(moved[0]?.detail ?? '', /12,20 -> 268,20/);
});

test('repeat compression preserves nested typography, stroke removal, radius and opacity changes', () => {
  const root = design();
  const row = root.children?.[0];
  assert.ok(row?.children?.[0]);
  const title = row.children[0];
  root.children = [400, 700, 400].map((fontWeight, i) => ({
    ...row, id: 'row' + i, children: [{ ...title, style: { ...title.style, fontWeight } }],
  }));
  const text = renderDsl(collapseRepeats(selectDesign(root, [], {})));
  assert.match(text, /w700/);
  assert.doesNotMatch(text, /identical/);
  root.children = [5, 0, 5].map((cornerRadius, i) => ({
    ...row, id: 'row' + i, cornerRadius, opacity: i === 1 ? 0 : 1,
    strokes: i === 1 ? [] : [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }],
  }));
  const boxes = renderDsl(collapseRepeats(selectDesign(root, [], {})));
  assert.match(boxes, /op:0/);
  assert.match(boxes, /bd:1px #000000/);
  assert.doesNotMatch(boxes, /identical/);
});

test('asset collection exports a photo rectangle as PNG', () => {
  const photo = extractRawIr({ id: 'p', name: 'Photo', type: 'RECTANGLE', fills: [{ type: 'IMAGE' }],
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 80 } });
  assert.ok(photo);
  assert.equal(collectAssets(photo)[0]?.format, 'png');
});

test('unknown options and invalid sizes cannot silently change the scope', () => {
  assert.equal(parseArgs(['assets', '--help']).cmd, 'help');
  assert.deepEqual(parseArgs(['spec', '--offline', 'design']).positionals, ['design']);
  assert.throws(() => parseArgs(['spec', 'design', '--olny', 'Panel']), /Unknown option/);
  assert.throws(() => parseArgs(['verify', 'design', '--only']), /Expected a value/);
  assert.throws(() => parseArgs(['verify', '--no-visual', '--mask', 'Panel']), /Visual options/);
  assert.throws(() => parseWidths('1280,0,wrong'), /Invalid/);
});

test('report URLs omit query secrets and raw data pages', () => {
  const url = new URL('https://example.test/view?session=private#auth');
  url.username = 'demo';
  url.password = 'fixture';
  assert.equal(publicUrl(url.href), 'https://example.test/view');
  assert.doesNotMatch(publicMessage('Failed: ' + url.href + ' token=secret'), /demo|fixture|session|auth|secret/);
  assert.equal(publicUrl('data:text/html,demo'), 'data:[omitted]');
});

test('usage statistics exclude design references, custom caller names, output paths and errors', t => {
  const dir = temporaryDirectory(t);
  const cache = path.join(dir, 'figcheck-v1');
  const log = path.join(dir, 'stats.md');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'DemoDesignFile__1_1-full.json'), JSON.stringify({ document: design(), version: '42' }));
  const env = { ...process.env, FIGCHECK_CACHE_DIR: dir, FIGCHECK_NO_LOG: '0',
    FIGCHECK_USAGE_REPORT: log, FIGCHECK_CALLER: 'private-account' };
  const run = (input: string, enabled = true) => spawnSync(process.execPath, [
    'src/cli.ts', 'spec', input, '--offline', '--only', 'Panel', '--out', path.join(dir, 'sample-output.txt'),
  ], { encoding: 'utf8', env: { ...env, FIGCHECK_NO_LOG: enabled ? '0' : '1' } });
  const success = run('DemoDesignFile:1:1');
  assert.equal(success.status, 0, success.stderr);
  const failed = run('https://www.figma.com/design/DemoDesignFile/PrivateExample?node-id=1-9');
  assert.equal(failed.status, 2);
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /figcheck spec/);
  assert.match(text, /status: ok/);
  assert.match(text, /status: error/);
  assert.doesNotMatch(text, /DemoDesignFile|example|figma\.com|node-id|1-9|Panel|private-account|sample-output|cache miss/i);
  assert.ok(!text.includes(dir));
  run('DemoDesignFile:1:1', false);
  assert.equal(fs.readFileSync(log, 'utf8'), text);
});

test('fresh installations leave no usage log and an existing local log still works', t => {
  const dir = temporaryDirectory(t);
  const src = path.join(dir, 'src');
  fs.mkdirSync(src);
  fs.copyFileSync('src/usage-log.ts', path.join(src, 'usage-log.mts'));
  const execute = () => spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {appendUsageEntry} from './src/usage-log.mts'; appendUsageEntry({cmd:'spec',status:'ok',durationMs:1});"],
  { cwd: dir, encoding: 'utf8', env: { ...process.env, FIGCHECK_NO_LOG: '0', FIGCHECK_USAGE_REPORT: '' } });
  const log = path.join(dir, 'USAGE-REPORT.md');
  const fresh = execute();
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.ok(!fs.existsSync(log));
  fs.writeFileSync(log, 'Existing entry\n');
  const local = execute();
  assert.equal(local.status, 0, local.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /^Existing entry\n## .*figcheck spec/);
});

test('node and image requests use identical design versions including cache replay', async t => {
  const dir = temporaryDirectory(t);
  const saved = { cache: process.env.FIGCHECK_CACHE_DIR, token: process.env.FIGMA_ACCESS_TOKEN, fetch: globalThis.fetch };
  process.env.FIGCHECK_CACHE_DIR = dir;
  process.env.FIGMA_ACCESS_TOKEN = 'fixture';
  t.after(() => {
    globalThis.fetch = saved.fetch;
    if (saved.token === undefined) delete process.env.FIGMA_ACCESS_TOKEN;
    else process.env.FIGMA_ACCESS_TOKEN = saved.token;
    if (saved.cache === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = saved.cache;
  });
  const seen: string[] = [];
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    seen.push(url.searchParams.get('version') ?? '');
    return Response.json(url.pathname.includes('/images/')
      ? { images: { '1:1': 'https://example.test/render', '1:2': null } }
      : { version: '42', nodes: { '1:1': { document: design() } } });
  };
  const file = await fetchFigmaNode('file', '1:1', { version: '42' });
  const images = await fetchFigmaImages('file', ['1:1', '1:2'], 'png', 1, file.entry.version);
  assert.equal(images.has('1:2'), false);
  assert.deepEqual(seen, ['42', '42']);
  assert.equal((await fetchFigmaNode('file', '1:1', { version: '42', offline: true })).fromCache, true);
  await assert.rejects(fetchFigmaNode('file', '1:1', { version: '43', offline: true }), /version mismatch/);
});

const viewport = { width: 400, height: 240 };
const parentBox = { x: 0, y: 0, w: 400, h: 240 };
const rowBox = { x: 0, y: 10, w: 80, h: 20 };
const leftBox = { ...rowBox, w: 40 };
const rightBox = { ...leftBox, x: 40 };
const layers: ContractLayer[] = [
  { kind: 'root', name: 'Root', path: 'Root', id: 'page', depth: 0, box: parentBox },
  { kind: 'container', name: 'Row', path: 'Row', id: 'row', parentId: 'page', depth: 1, box: rowBox },
  { kind: 'text', name: 'Left', path: 'Row > Left', id: 'a', text: 'Left', parentId: 'row', depth: 2, box: leftBox },
  { kind: 'text', name: 'Right', path: 'Row > Right', id: 'b', text: 'Right', parentId: 'row', depth: 2, box: rightBox },
];
const root: DomElementSample = { kind: 'root', tag: 'main', selector: 'main', domIndex: 0, box: parentBox };
const left: DomElementSample = { kind: 'text', tag: 'span', selector: '.left', domIndex: 1, parentDomIndex: 0, text: 'Left', box: leftBox };
const right: DomElementSample = { ...left, domIndex: 2, text: 'Right', selector: '.right', box: rightBox };

test('a flattened row is measured separately without claiming another DOM match', () => {
  const result = matchFigmaLayersToDom(layers, [root, left, { ...right, box: { ...rightBox, w: 48 } }], { viewport });
  const { summary, measuredGroups } = result.report;
  assert.equal(summary.matched, 3);
  assert.equal(summary.coveragePercent, 75);
  assert.equal(summary.measuredGroups, 1);
  assert.equal(summary.groupsWithDrift, 1);
  assert.equal(summary.unmatchedFigma, 0);
  assert.equal(measuredGroups[0]?.deltas.dw, 8);
  assert.match(measuredGroups[0]?.issues[0] ?? '', /width.*\+8px/);
  assert.equal(new Set(result.report.matches.map(m => m.domIndex)).size, 3);
});

test('a missing child, unrelated parent or unoccupied edge prevents group inference', () => {
  const gapped = layers.map(l => l.id === 'row' ? { ...l, box: { ...rowBox, w: 100 } } : l);
  for (const result of [
    matchFigmaLayersToDom(layers, [root, left], { viewport }),
    matchFigmaLayersToDom(layers, [root, left, { ...right, parentDomIndex: 3 }], { viewport }),
    matchFigmaLayersToDom(gapped, [root, left, right], { viewport }),
  ]) {
    assert.equal(result.report.summary.measuredGroups, 0);
    assert.ok(result.report.unmatchedFigma.some(l => l.figmaId === 'row'));
  }
});

test('only a well-aligned subgroup may sit beside its inferred parent', () => {
  const [, row, a, b] = layers;
  assert.ok(row && a && b);
  const matches = matchFigmaLayersToDom(layers, [root, left, right], { viewport }).report.matches;
  const [top, first, second] = matches;
  assert.ok(top && first && second);
  const measure = (parentDomIndex: number, attribute = false, iou = 1) => {
    const parent = { ...root, domIndex: 3 };
    const parents = new Map([[3, parentDomIndex], [1, 0], [2, 0]]);
    const resolved = new Map([
      ['a', { dom: left, match: { ...first, iou } }],
      ['b', { dom: right, match: second }],
      ['page', { dom: parent, match: { ...top, domIndex: 3,
        method: attribute ? 'attribute' as const : 'container-structure' as const } }],
    ]);
    return measureGroups([row], new Map([['row', [a, b]]]), resolved, parents);
  };
  assert.equal(measure(0)[0]?.flattenedParent, true);
  assert.equal(measure(4).length, 0);
  assert.equal(measure(0, true).length, 0);
  assert.equal(measure(0, false, 0.4).length, 0);
});

test('shared shifts are summarized once and retain independent width, color and font issues', () => {
  const contract = buildDesignContract('file', 'page', { k: 'box', id: 'page', name: 'Root', w: 400, h: 240 });
  contract.layers = layers.map(l => l.id === 'b' ? { ...l, fontWeight: 500, color: '#ffffff' } : l);
  const row: DomElementSample = { kind: 'container', figmaId: 'row', tag: 'div', selector: '#row', domIndex: 3, parentDomIndex: 0,
    box: { ...rowBox, y: 42, w: 96 } };
  const result = evaluateVerification(contract, {
    rootWidth: 400, rootHeight: 240, horizontalScroll: false, mediaTallerThanParent: 0,
    clippedTextCount: 0, colors: [], fontFamilies: [], texts: [],
    elements: [root, row, { ...left, parentDomIndex: 3, box: { ...leftBox, y: 42 } },
      { ...right, parentDomIndex: 3, box: { ...rightBox, y: 42 }, fontWeight: 400, colorHex: '#000000' }],
  });
  assert.deepEqual(result.layerMatching?.commonShifts[0]?.children, ['a', 'b']);
  assert.equal(result.findings.filter(f => f.message.includes('pos (')).length, 1);
  assert.ok(result.findings.some(f => f.message.includes('size 96x20')));
  assert.ok(result.findings.some(f => f.message.includes('font-weight') && f.message.includes('color')));
  assert.equal(result.layerMatching?.matches.filter(m => m.deltas?.dy === 32).length, 3);
});

test('text position follows the design alignment instead of the left edge of a wide text box', () => {
  const issuesFor = (align: string, x: number) => {
    const contract = buildDesignContract('file', 'panel', { k: 'box', id: 'panel', name: 'Panel', x: 0, y: 0, w: 400, h: 240,
      kids: [extractRawIr({ id: 'title', name: 'Title', type: 'TEXT', characters: 'Status', style: { textAlignHorizontal: align },
        absoluteBoundingBox: { x: 20, y: 10, width: 100, height: 20 } }) ?? assert.fail()] });
    const dom: DomElementSample = { ...left, text: 'Status', box: { x, y: 10, w: 40, h: 20 } };
    const match = matchFigmaLayersToDom(contract.layers, [root, dom], { viewport }).report.matches.find(m => m.figmaId === 'title');
    return match?.issues.filter(issue => issue.startsWith('pos '));
  };
  assert.deepEqual(issuesFor('CENTER', 50), []);
  assert.deepEqual(issuesFor('RIGHT', 80), []);
  assert.deepEqual(issuesFor('LEFT', 20), []);
  assert.deepEqual(issuesFor('CENTER', 20), ['pos (-30, +0)px (DOM center 40,10 vs Figma center 70,10)']);
  assert.equal(issuesFor('LEFT', 50)?.length, 1);
});

test('stacked paints use the topmost opaque layer and ignore a translucent overlay', () => {
  const paint = (value: number, opacity = 1) => ({ type: 'SOLID', opacity, color: { r: value, g: value, b: value } });
  const style = (fills: FigmaPaint[], strokes: FigmaPaint[]) => {
    const node = extractRawIr({ id: 'p', name: 'Panel', type: 'FRAME', fills, strokes, strokeWeight: 1 });
    assert.ok(node?.k === 'box');
    return [node.bg, node.bd];
  };
  assert.deepEqual(style([paint(0), paint(1)], [paint(0), paint(1)]), ['#ffffff', '1px #ffffff']);
  assert.deepEqual(style([paint(1), paint(0, 0.1)], [paint(1), { ...paint(0), visible: false }]), ['#ffffff', '1px #ffffff']);
  const fade = { type: 'GRADIENT_LINEAR', gradientStops: [{ color: { r: 0, g: 0, b: 0, a: 0 } }] };
  assert.deepEqual(style([paint(1), fade], [paint(0, 0.5)]), ['#ffffff', '1px #000000/50%']);
});

test('typography uses actual families, single weight steps, letter spacing and line height', () => {
  const issues = checkTextStyleIssues(
    { fontFamily: 'Inter', fontWeight: 500, lineHeight: 20, letterSpacing: 1 },
    { fontFamily: 'Inter', actualFonts: ['Arial'], fontWeight: 400, lineHeight: 24, letterSpacing: 0 },
  );
  assert.equal(issues.length, 4);
});

test('root fill and border width and empty media controls are inspected', () => {
  const layer: ContractLayer = { id: 'root', kind: 'root', name: 'Panel', path: 'Panel', depth: 0,
    bg: '#000000', borderColor: '#999999', borderWidth: 3, box: parentBox };
  const media: ContractLayer = { id: 'icon', kind: 'media', name: 'Icon', path: 'Icon', depth: 1, box: leftBox };
  const result = matchFigmaLayersToDom([layer, media], [
    { ...root, bgHex: '#ffffff', borderHex: '#999999', borderWidth: 1 },
    { kind: 'container', tag: 'button', selector: '#empty', domIndex: 1, figmaId: 'icon', hasMediaContent: false, box: leftBox },
  ], { viewport }).report;
  assert.ok(result.matches[0]?.issues.some(i => i.startsWith('bg ')));
  assert.ok(result.matches[0]?.issues.some(i => i.startsWith('border-width ')));
  assert.ok(result.matches[1]?.issues.some(i => i.startsWith('empty media')));
});

test('a group of distinct icon controls cannot attach to an unrelated single button', () => {
  const actions: FigmaNode = {
    id: 'actions', name: 'Actions', type: 'FRAME', layoutMode: 'HORIZONTAL',
    absoluteBoundingBox: { x: 0, y: 0, width: 90, height: 30 },
    children: ['Favourite', 'Enlarge', 'More'].map((name, i) => ({
      id: 'action' + i, name, type: 'FRAME',
      absoluteBoundingBox: { x: i * 30, y: 0, width: 30, height: 30 },
      children: [{ id: 'icon' + i, name, type: 'VECTOR' }],
    })),
  };
  const doc = { ...design(), children: [actions] };
  const tree = selectDesign(doc, [], {});
  const contract = buildDesignContract('test', '1:1', tree);
  assert.equal(collectAssets(tree).length, 3);
  const button: DomElementSample = {
    domIndex: 1, tag: 'button', kind: 'container', selector: '.unrelated', box: { x: 0, y: 0, w: 90, h: 30 }, parentDomIndex: 0,
  };
  const result = matchFigmaLayersToDom(contract.layers, [root, button, {
    ...button, domIndex: 2, selector: '.star', accessibleName: 'Add to favourites', box: { x: 30, y: 0, w: 30, h: 30 },
  }, {
    ...button, domIndex: 3, selector: '.more', accessibleName: 'More actions', box: { x: 60, y: 0, w: 30, h: 30 },
  }], { viewport });
  assert.ok(result.report.unmatchedFigma.some(m => m.figmaId === 'actions'));
  assert.ok(result.report.unmatchedFigma.some(m => m.figmaName === 'Enlarge'));
  assert.ok(!result.report.matches.some(m => m.domIndex === 1));
  assert.ok(!result.report.matches.some(m => m.domIndex === 2 && m.figmaName !== 'Favourite'));
});

test('conflicting explicit IDs and ambiguous layer maps produce binding errors', () => {
  const marked = [root, { ...left, figmaId: 'a' }, { ...right, figmaId: 'a' }];
  const result = matchFigmaLayersToDom(layers, marked, { viewport });
  assert.match(result.bindingErrors.join(' '), /Conflicting data-figma-id/);
  const twins = layers.map(l => l.kind === 'text' ? { ...l, name: 'Label' } : l);
  const bindings = [{ key: 'Label', selector: '.left', domIndex: 1 }];
  const ambiguous = matchFigmaLayersToDom(twins, [root, left, right], { viewport, explicitBindings: bindings });
  assert.match(ambiguous.bindingErrors.join(' '), /Ambiguous layer map/);
});

test('partial asset batches preserve successful references and report missing and duplicate IDs', t => {
  const dir = temporaryDirectory(t);
  const cache = path.join(dir, 'figcheck-v1');
  fs.mkdirSync(cache);
  const document: FigmaNode = {
    ...design(), children: [1, 2, 3].map(i => ({
      id: '2:' + i, type: 'VECTOR', name: 'Star ' + i,
      absoluteBoundingBox: { x: 0, y: i * 20, width: 16, height: 16 },
    })),
  };
  document.children?.push({
    id: '3:1', type: 'RECTANGLE', name: 'Photo', fills: [{ type: 'IMAGE' }],
    absoluteBoundingBox: { x: 0, y: 0, width: 160, height: 160 },
  });
  fs.writeFileSync(path.join(cache, 'testFixtureFile__1_1-full.json'), JSON.stringify({ document, version: '42' }));
  const fake = path.join(dir, 'fixture.mjs');
  fs.writeFileSync(fake, `
    globalThis.fetch = async input => {
      const url = new URL(input);
      if (url.hostname === 'fixture.test') return new Response('<svg/>');
      if (url.searchParams.get('version') !== '42') throw new Error('Unpinned asset request');
      if (url.searchParams.get('format') === 'png') return new Response(null, { status: 403 });
      return Response.json({ images: { '2:1': 'https://fixture.test/a', '2:2': 'https://fixture.test/b', '2:3': null } });
    };
  `);
  const args = ['--import', pathToFileURL(fake).href, 'src/cli.ts', 'assets', 'testFixtureFile:1:1', '--out', dir];
  const env = { ...process.env, FIGCHECK_NO_LOG: '1', FIGCHECK_CACHE_DIR: dir, FIGMA_ACCESS_TOKEN: 'test' };
  const run = spawnSync(process.execPath, args, { encoding: 'utf8', env });
  assert.equal(run.status, 2, run.stderr);
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const report = read('asset-report.json');
  assert.deepEqual([report.requested, report.exported, report.unique], [4, 2, 1]);
  assert.deepEqual(report.duplicateIds, ['2:2']);
  assert.deepEqual(report.failures, [{ id: '2:3', reason: 'No image URL returned by Figma' }, { id: '3:1', reason: 'Figma API HTTP 403' }]);
  assert.equal(read('manifest.json').length, 2);
  const scoped = spawnSync(process.execPath, [...args, '--icons-only', '--only', '2:1'], { encoding: 'utf8', env });
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.equal(read('asset-report.json').requested, 1);
});

function pixels(changed: boolean) {
  const png = new PNG({ width: 128, height: 64 });
  png.data.fill(255);
  if (changed) {
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) png.data.writeUInt32BE(0x000000ff, 4 * (y * png.width + x));
    }
  }
  return PNG.sync.write(png);
}

test('regional checks flag a local regression below the global limit, masks count overlaps once', t => {
  const dir = temporaryDirectory(t);
  const region = { id: '1', name: 'Icon', x: 0, y: 0, w: 16, h: 16 };
  const a = pixels(false);
  const b = pixels(true);
  const visual = comparePngBuffers(a, b, dir, { tileSize: 32, regions: [region] });
  assert.equal(visual.diffPixels, 256);
  assert.ok(visual.diffPercent < 15);
  assert.equal(visual.status, 'FAIL');
  assert.equal(visual.globalStatus, 'PASS');
  const relaxed = comparePngBuffers(a, b, dir, { tileSize: 32, maxRegionDiff: 25 });
  assert.equal(relaxed.status, 'PASS');
  const strict = comparePngBuffers(a, b, dir, { tileSize: 32, maxRegionDiff: 100, maxDiff: 2 });
  assert.equal(strict.status, 'FAIL');
  assert.equal(strict.globalStatus, 'FAIL');
  assert.equal(visual.tiles.length, 8);
  assert.equal(visual.tiles.filter(tile => tile.status === 'FAIL').length, 1);
  assert.equal(visual.regions[0]?.diffPercent, 100);
  assert.ok(fs.existsSync(visual.files.regions));
  const masked = comparePngBuffers(a, b, dir, { regions: [region], masks: [region, region] });
  assert.equal(masked.maskedPixels, 256);
  assert.equal(masked.diffPercent, 0);
  assert.equal(masked.regions[0]?.status, 'MASKED');
  assert.throws(() => comparePngBuffers(a, b, dir, { masks: [{ ...region, w: 128, h: 64 }] }), /entire/);
  assert.throws(() => comparePngBuffers(a, b, dir, { tileSize: 0 }), /integer/);
});

test('scoped CLI checks the desktop panel and publishes isolated failure reports', t => {
  const dir = temporaryDirectory(t);
  const rootCache = path.join(dir, 'figcheck-v1');
  fs.mkdirSync(rootCache);
  const fileKey = 'fixtureFileKey';
  const document = design();
  fs.writeFileSync(path.join(rootCache, fileKey + '__1_1-full.json'), JSON.stringify({ document, version: '42' }));
  const html = '<style>body{margin:0}main{width:320px;height:100px} @media(max-width:600px){main{width:150px}} span{display:block;padding:8px;font:12px ' + systemFont + '}</style><main><span>Save</span></main>';
  const url = 'data:text/html,' + encodeURIComponent(html);
  const run = (target: string) => spawnSync(process.execPath, ['src/cli.ts', 'verify', fileKey + ':1:1',
    '--app', url, '--selector', target, '--only', 'Panel', '--out', dir, '--offline', '--no-visual', '--wait', '0'],
    { encoding: 'utf8', env: { ...process.env, FIGCHECK_NO_LOG: '1', FIGCHECK_CACHE_DIR: dir } });
  const first = run('main');
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const latest = path.join(dir, 'verify-report.json');
  const success = JSON.parse(fs.readFileSync(latest, 'utf8'));
  assert.equal(success.nodeId, '1:2');
  assert.equal(success.source.frameId, '1:1');
  assert.equal(success.viewport.width, 1440);
  assert.equal(success.appUrl, 'data:[omitted]');
  assert.ok(fs.existsSync(path.join(success.artifactDir, 'contract.json')));
  const second = run('#missing');
  assert.equal(second.status, 2);
  const error = JSON.parse(fs.readFileSync(latest, 'utf8'));
  assert.equal(error.status, 'error');
  assert.notEqual(error.runId, success.runId);
  assert.ok(!error.visual);
  assert.ok(fs.existsSync(path.join(success.artifactDir, 'verify-report.json')));
});

test('responsive checks distinguish hidden explicit controls and optional breakpoint label changes', () => {
  const contract = buildDesignContract('file', '1:1', selectDesign(design(), [], {}));
  const label = { text: 'Save', fontFamily: 'Arial', fontWeight: 400, fontSize: 12, colorHex: '#000000', clipped: false };
  const baseline = { rootWidth: 240, rootHeight: 128, horizontalScroll: false, mediaTallerThanParent: 0, clippedTextCount: 0,
    colors: [], fontFamilies: [], texts: [label], elements: [{ ...left, figmaId: '1:3' }] };
  const result = responsiveFindings(230, baseline, { ...baseline, elements: [], texts: [] }, contract);
  assert.ok(result.some(f => f.level === 'FAIL' && f.message.includes('hidden binding 1:3')));
  assert.ok(result.some(f => f.level === 'WARN' && f.missingLabels?.includes('Save')));
  assert.deepEqual(responsiveFindings(450, baseline, baseline, contract).map(f => f.level), ['PASS']);
});

test('named masks reject missing layers and can address a dynamic text ID', () => {
  const contract = buildDesignContract('file', '1:1', selectDesign(design(), [], {}));
  contract.texts.push({ text: '123', layerId: 'count', fontSize: 12, fontFamily: 'Arial', fontWeight: 400,
    box: leftBox, dynamicHint: true });
  assert.equal(visualRegions(contract, 'count')[0]?.w, 40);
  assert.throws(() => visualRegions(contract, 'missing'), /Unknown region/);
});

test('DOM and image capture leave user activation and the visible target unchanged', async t => {
  const dir = temporaryDirectory(t);
  const previous = process.env.FIGCHECK_CACHE_DIR;
  process.env.FIGCHECK_CACHE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = previous;
  });
  fs.mkdirSync(path.join(dir, 'figcheck-v1'));
  fs.writeFileSync(path.join(dir, 'figcheck-v1', 'file__1_2-bounds-pinned-v42.png'), pixels(false));
  const contract = buildDesignContract('file', '1:2', { k: 'box', id: '1:2', name: 'Panel', w: 128, h: 64, bg: '#ffffff' });
  contract.frameId = '1:1';
  contract.viewport = { width: 320, height: 180 };
  const html = `<style>body{background:#333}main{margin:23px 18px;width:128px;height:64px;background:white}</style>
    <main></main><script>
    const panel = document.querySelector('main');
    function tick() {
      if (navigator.userActivation.hasBeenActive) panel.hidden = true;
      requestAnimationFrame(tick);
    }
    tick();
    </script>`;
  const result = await runVerify(contract, {
    appUrl: 'data:text/html,' + encodeURIComponent(html), selector: 'main', waitMs: 0,
    version: '42', outDir: dir, widths: [360], offline: true,
  });
  assert.equal(result.visual?.diffPixels, 0);
  assert.equal(result.visual?.sizeMismatch, false);
  assert.equal(result.status, 'passed');
  assert.ok(result.findings.some(f => f.category === 'responsive' && f.level === 'PASS'));
});

test('waiting for an element captures late data without user activation and stops when it stays hidden', async t => {
  const contract = buildDesignContract('file', '1:2', { k: 'box', id: '1:2', name: 'Panel', w: 128, h: 64, kids: [
    { k: 'txt', id: '1:3', name: 'Label', txt: 'Ready', t: '', fontFamily: 'Arial', fontSize: 12, fontWeight: 400, x: 0, y: 0, w: 40, h: 14 },
  ] });
  const html = `<style>body{margin:0}main{width:128px;height:64px;font:12px Arial}</style><main><p hidden>Hidden</p></main><script>
    setTimeout(() => {
      const row = document.createElement('span');
      row.className = 'row';
      row.textContent = navigator.userActivation.hasBeenActive ? 'Activated' : 'Ready';
      document.querySelector('main').append(row);
    }, 700);
    </script>`;
  const appUrl = 'data:text/html,' + encodeURIComponent(html);
  const verify = (waitFor?: string) => runVerify(contract, { appUrl, selector: 'main', waitMs: 0, waitFor, noVisual: true, outDir: temporaryDirectory(t) });
  const missing = (report: VerifyReport) => report.findings.flatMap(f => f.missingLabels ?? []);
  assert.deepEqual(missing(await verify('.row')), []);
  await assert.rejects(verify('p['), /Invalid --wait-for selector/);

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(appUrl);
  const client = await page.context().newCDPSession(page);
  await assert.rejects(waitForVisible(client, 'p', 300), /No visible element matched --wait-for p within 0.3 seconds/);
});

test('old version-like PNG filenames do not count as verified downloads', async t => {
  const dir = temporaryDirectory(t);
  const previous = process.env.FIGCHECK_CACHE_DIR;
  process.env.FIGCHECK_CACHE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = previous;
  });
  const contract = buildDesignContract('file', '1:1', { k: 'box', id: '1:1', name: 'Frame', w: 128, h: 64 });
  const opts = { appUrl: 'about:blank', outDir: dir, offline: true, version: '42' };
  fs.mkdirSync(path.join(dir, 'figcheck-v1'));
  const name = path.join(dir, 'figcheck-v1', 'file__1_1');
  fs.writeFileSync(name + '-v42.png', pixels(true));
  assert.equal((await fetchCachedFigmaPng(contract, opts)).source, 'legacy-unverified');
  fs.writeFileSync(name + '-pinned-v42.png', pixels(false));
  const verified = await fetchCachedFigmaPng(contract, opts);
  assert.equal(verified.source, 'versioned-cache');
  assert.deepEqual(verified.buf, pixels(false));
  await assert.rejects(fetchCachedFigmaPng(contract, { ...opts, version: '43' }), /Offline cache miss/);
});

test('a local pixel failure changes the verify result even when the overall score passes', async t => {
  const dir = temporaryDirectory(t);
  const cache = process.env.FIGCHECK_CACHE_DIR;
  process.env.FIGCHECK_CACHE_DIR = dir;
  t.after(() => {
    if (cache === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = cache;
  });
  fs.mkdirSync(path.join(dir, 'figcheck-v1'));
  fs.writeFileSync(path.join(dir, 'figcheck-v1', 'file__1_1-pinned-v42.png'), pixels(false));
  const contract = buildDesignContract('file', '1:1', { k: 'box', id: '1:1', name: 'Panel', w: 128, h: 64 });
  const html = '<style>body{margin:0;width:128px;height:64px;background:white}div{width:16px;height:16px;background:black}</style><div></div>';
  const r = await runVerify(contract, { appUrl: 'data:text/html,' + encodeURIComponent(html), outDir: dir,
    version: '42', offline: true, waitMs: 0, visualOptions: { tileSize: 32 } });
  assert.equal(r.status, 'differences');
  const list = Array.from({ length: 12 }, (_, i) => ({
    level: 'FAIL' as const, category: 'layer' as const, detail: 'shift' as const, message: 'Shift ' + i,
  }));
  const long = { ...r, findings: [...list, { level: 'FAIL' as const, category: 'layer' as const,
    detail: 'group' as const, message: 'Group +8px' }] };
  assert.match(formatVerifyReport(long), /Group \+8px/);
  assert.match(formatVerifyReport(long), /6 additional failures/);
  assert.match(formatVerifyReport(long, true), /Shift 11/);
  assert.equal(r.source.image, 'versioned-cache');
  assert.ok(r.visual && r.visual.diffPercent < 15);
  assert.ok(r.findings.some(f => f.category === 'visual' && f.level === 'FAIL' && f.message.includes('1/8 tiles')));
});
