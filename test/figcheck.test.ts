import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { parseFigmaInput } from '../src/url.ts';
import { extractRawIr, collapseRepeats, buildTokenMaps, applyTokens, renderDsl } from '../src/ir.ts';
import { diffRawIr } from '../src/diff.ts';
import { buildDesignContract, isLikelyDynamicText } from '../src/contract.ts';
import { evaluateContract, evaluateVerification, runVerify } from '../src/verify.ts';
import { matchFigmaLayersToDom } from '../src/layer-match.ts';
import { comparePngBuffers } from '../src/png-diff.ts';
import { appendUsageEntry } from '../src/usage-log.ts';
import { cacheAvailable, clearCache, getCacheDir, type FigmaNode } from '../src/figma-api.ts';

// Linux runners have no Arial. Chromium renders it as Liberation Sans there.
const systemFont = process.platform === 'linux' ? 'Liberation Sans' : 'Arial';

function makeSlotRow(id: string, num: string, title: string): FigmaNode {
  return {
    id,
    name: `Track ${num}`,
    type: 'FRAME',
    layoutMode: 'HORIZONTAL',
    itemSpacing: 8,
    children: [
      { id: `${id}-n`, name: num, type: 'TEXT', characters: num, style: { fontFamily: 'Roboto', fontSize: 12, fontWeight: 500 } },
      { id: `${id}-title`, name: 'title', type: 'TEXT', characters: title, style: { fontFamily: 'Roboto', fontSize: 14, fontWeight: 500 } },
    ],
  };
}

test('parseFigmaInput handles design, branch, and shorthand formats', () => {
  assert.deepEqual(
    parseFigmaInput('@https://www.figma.com/design/DemoDesignFile/Example?node-id=12-34&m=dev'),
    { fileKey: 'DemoDesignFile', nodeId: '12:34' },
  );
  assert.deepEqual(
    parseFigmaInput('https://www.figma.com/design/AAA111/branch/BBB222/File?node-id=10-20'),
    { fileKey: 'BBB222', nodeId: '10:20' },
  );
  assert.deepEqual(
    parseFigmaInput('DemoDesignFile:56-78'),
    { fileKey: 'DemoDesignFile', nodeId: '56:78' },
  );
});

test('invalid design references do not echo private input', () => {
  for (const input of ['private-name', 'https://example.test/private-name', 'https://[private-name']) {
    assert.throws(() => parseFigmaInput(input), error => error instanceof Error && !error.message.includes('private-name'));
  }
});

test('pre-repeat diff catches slot change inside a 4-row repeated panel list', () => {
  const baseDoc: FigmaNode = {
    id: '1:1',
    name: 'Screen',
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    children: [
      {
        id: '1:2',
        name: 'Playlist settings',
        type: 'INSTANCE',
        layoutMode: 'VERTICAL',
        children: [
          makeSlotRow('r1', '1', '+ Add track'),
          makeSlotRow('r2', '2', 'Chorus'),
          makeSlotRow('r3', '3', 'Bridge'),
          makeSlotRow('r4', '4', 'Finale'),
        ],
      },
    ],
  };

  const targetDoc: FigmaNode = {
    id: '2:1',
    name: 'Screen',
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    children: [
      {
        id: '2:2',
        name: 'Playlist settings',
        type: 'INSTANCE',
        layoutMode: 'VERTICAL',
        children: [
          makeSlotRow('r1', '1', 'Intro'),
          makeSlotRow('r2', '2', '+ Add track'),
          makeSlotRow('r3', '3', 'Bridge'),
          makeSlotRow('r4', '4', 'Finale'),
        ],
      },
    ],
  };

  const baseRaw = extractRawIr(baseDoc);
  const targetRaw = extractRawIr(targetDoc);
  assert.ok(baseRaw && targetRaw);

  // Confirm DSL collapses the 4 repeated rows for compact display
  const collapsed = collapseRepeats(baseRaw);
  const dsl = renderDsl(applyTokens(collapsed, buildTokenMaps([collapsed])));
  assert.match(dsl, /repeat x4:/);

  // Confirm pre-repeat diff still catches BOTH slot text swaps cleanly
  const diffs = diffRawIr(baseRaw, targetRaw);
  assert.equal(diffs.length, 2);
  assert.match(diffs[0]?.detail ?? '', /\+ Add track.*Intro/);
  assert.match(diffs[1]?.detail ?? '', /Chorus.*\+ Add track/);
});

test('contract distinguishes static labels from changing values and evaluates DOM mismatches', () => {
  assert.equal(isLikelyDynamicText('62/38'), true);
  assert.equal(isLikelyDynamicText('14:50:35'), true);
  assert.equal(isLikelyDynamicText('MRN 0000'), true);
  assert.equal(isLikelyDynamicText('EDIT LIST'), false);
  assert.equal(isLikelyDynamicText('Tracks 4 of 5'), false);

  const doc: FigmaNode = {
    id: '10:1',
    name: 'Toolbar',
    type: 'FRAME',
    layoutMode: 'HORIZONTAL',
    itemSpacing: 8,
    cornerRadius: 4,
    absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 40 },
    fills: [{ type: 'SOLID', color: { r: 21 / 255, g: 94 / 255, b: 117 / 255 } }],
    children: [
      {
        id: '10:2',
        name: 'Title',
        type: 'TEXT',
        characters: 'EDIT LIST',
        fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
        style: { fontFamily: 'Roboto', fontSize: 12, fontWeight: 700, lineHeightPx: 16 },
      },
      {
        id: '10:3',
        name: 'Action',
        type: 'TEXT',
        characters: 'MANAGE LISTS',
        fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
        style: { fontFamily: 'Roboto', fontSize: 12, fontWeight: 700, lineHeightPx: 16 },
      },
      {
        id: '10:4',
        name: 'Count',
        type: 'TEXT',
        characters: '14',
        fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
        style: { fontFamily: 'Roboto', fontSize: 14, fontWeight: 700 },
      },
    ],
  };

  const ir = extractRawIr(doc);
  assert.ok(ir);
  const contract = buildDesignContract('FILE', '10:1', ir);
  assert.equal(contract.texts.filter((t) => !t.dynamicHint).length, 2);

  const findings = evaluateContract(contract, {
    rootWidth: 1440,
    rootHeight: 40,
    horizontalScroll: true,
    mediaTallerThanParent: 0,
    clippedTextCount: 0,
    colors: ['#155e75', '#ffffff'],
    fontFamilies: ['Roboto'],
    texts: [
      { text: 'EDIT LIST', fontFamily: 'Roboto', fontSize: 16, fontWeight: 400, colorHex: '#ff0000', clipped: false },
    ],
  });

  const fails = findings.filter((f) => f.level === 'FAIL');
  assert.ok(fails.some((f) => f.category === 'layout' && f.message.includes('Horizontal scroll')));
  assert.ok(fails.some((f) => f.category === 'text' && f.message.includes('MANAGE LISTS')));
  assert.ok(fails.some((f) => f.category === 'typography' && f.message.includes('font-size 16px (Figma: 12px)')));
});

test('comparePngBuffers writes figma, impl, diff, and 3-up compare PNGs', () => {
  const makeSolid = (w: number, h: number, r: number, g: number, b: number): Buffer => {
    const png = new PNG({ width: w, height: h });
    for (let i = 0; i < png.data.length; i += 4) {
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
    return PNG.sync.write(png);
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-test-'));
  try {
    const res = comparePngBuffers(makeSolid(20, 10, 0, 0, 0), makeSolid(20, 10, 255, 255, 255), tmp);
    assert.equal(res.diffPercent, 100);
    assert.ok(fs.existsSync(res.files.compare));
    const comp = PNG.sync.read(fs.readFileSync(res.files.compare));
    assert.equal(comp.width, 20 * 3 + 8);
    assert.equal(comp.height, 10);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('appendUsageEntry logs token savings and leaves unchecked commentary line', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-log-'));
  const reportFile = path.join(tmp, 'USAGE-REPORT.md');
  try {
    const written = appendUsageEntry(
      {
        cmd: 'spec',
        durationMs: 420,
        status: 'ok',
        cacheHit: true,
        rawBytes: 1_000_000,
        outputChars: 16_000,
      },
      reportFile,
    );
    assert.equal(written, reportFile);
    const content = fs.readFileSync(reportFile, 'utf8');
    assert.match(content, /# figcheck usage report/);
    assert.match(content, /\*\*saved ≈ 246[.,]000 tok \(-98\.40%\)\*\*/);
    assert.match(content, /- \[ \] _commentary pending:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('custom cache is isolated and stale files require offline mode', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-cache-'));
  const previous = process.env.FIGCHECK_CACHE_DIR;
  process.env.FIGCHECK_CACHE_DIR = parent;
  t.after(() => {
    if (previous === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = previous;
    fs.rmSync(parent, { recursive: true });
  });
  const shared = path.join(parent, 'file__1_2-full.json');
  const unrelated = path.join(getCacheDir(), 'notes.json');
  const cached = path.join(getCacheDir(), 'file__1_2-full.json');
  for (const p of [shared, unrelated, cached]) fs.writeFileSync(p, '{}');
  assert.equal(cacheAvailable(cached), true);
  fs.utimesSync(cached, 1, 1);
  assert.equal(cacheAvailable(cached), false);
  assert.equal(cacheAvailable(cached, true), true);
  assert.equal(clearCache().removedFiles, 1);
  assert.ok(fs.existsSync(shared) && fs.existsSync(unrelated));
  assert.throws(() => cacheAvailable(cached, true), /Offline cache miss/);
});

test('diff reports reordering without treating insertion as a move', () => {
  const a = { k: 'ref' as const, name: 'a', id: '1' };
  const b = { ...a, name: 'b', id: '2' };
  const root = { k: 'box' as const, name: 'root', id: '0', kids: [a, b] };
  assert.equal(diffRawIr(root, { ...root, kids: [b, a] })[0]?.path, 'root.order');
  assert.deepEqual(diffRawIr(root, { ...root, kids: [b] }).map((d) => d.op), ['-']);
});

test('repeated labels consume separate samples and root spacing is checked', () => {
  const label = { k: 'txt' as const, name: 'Label', id: '1', txt: 'Save', t: 'Arial 12 w400', fontFamily: 'Arial', fontSize: 12, fontWeight: 400 };
  const contract = buildDesignContract('file', '1:1', {
    k: 'box', id: '1:1', name: 'Panel', flex: 'row', gap: 8, r: 6, pad: [4, 4, 4, 4],
    kids: [label, { ...label, id: '2', fontWeight: 700 }],
  });
  const sample = { text: 'Save', fontFamily: 'Arial', fontSize: 12, fontWeight: 400, colorHex: '#000000', clipped: false };
  const dom = {
    rootWidth: 100, rootHeight: 40, horizontalScroll: false, mediaTallerThanParent: 0,
    clippedTextCount: 0, colors: [], fontFamilies: ['Arial'], texts: [sample],
    layout: { padding: [4, 4, 4, 4], radii: [6, 6, 6, 6], columnGap: 8, rowGap: 0 },
  };
  assert.ok(evaluateContract(contract, dom).some((f) => f.message.includes('Missing 1/2')));
  dom.texts.unshift({ ...sample, fontWeight: 700 });
  assert.equal(evaluateContract(contract, dom).filter((f) => f.level === 'FAIL').length, 0);
  dom.layout.columnGap = 3;
  dom.layout.radii[0] = 0;
  dom.layout.padding[3] = 0;
  assert.equal(evaluateContract(contract, dom).filter((f) => f.level === 'FAIL').length, 3);
});

test('browser verifies the selected region, visible controls and visual threshold', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-browser-'));
  const previous = process.env.FIGCHECK_CACHE_DIR;
  process.env.FIGCHECK_CACHE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.FIGCHECK_CACHE_DIR;
    else process.env.FIGCHECK_CACHE_DIR = previous;
    fs.rmSync(dir, { recursive: true });
  });
  const html = `<style>
    body { margin: 0 }
    input { width: 90px }
    main { width: 200px; height: 100px; background: white }
    select, input { font: 12px ${systemFont} }
    span { position: absolute; clip: rect(0,0,0,0); width: 1px; height: 1px; overflow: hidden }
  </style><main><select><option>One</option><option>Two</option></select>
  <input value="Save"><span>Hidden</span></main><aside hidden></aside>`;
  const opts = { appUrl: 'data:text/html,' + encodeURIComponent(html), selector: 'main', waitMs: 0, offline: true, outDir: dir };
  const label = { k: 'txt' as const, name: 'Label', id: '1', txt: 'Save', t: systemFont + ' 12 w400', fontFamily: systemFont, fontSize: 12, fontWeight: 400 };
  const contract = buildDesignContract('file', '1:2', {
    k: 'box', id: '1:2', name: 'Panel', w: 200, h: 100,
    kids: [label, { ...label, id: '2', txt: 'One' }],
  });
  const png = new PNG({ width: 200, height: 100 });
  png.data.fill(0);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  const reference = path.join(getCacheDir(), 'file__1_2.png');
  fs.writeFileSync(reference, PNG.sync.write(png));
  const mismatch = await runVerify(contract, opts);
  assert.deepEqual(mismatch.findings.filter((f) => f.level === 'FAIL').map((f) => f.category), ['visual']);
  assert.equal(mismatch.summary.warn, 0);
  fs.copyFileSync(path.join(dir, 'impl.png'), reference);
  const match = await runVerify(contract, { ...opts, maxDiff: 0 });
  assert.equal(match.summary.fail, 0);
  assert.equal(match.visual?.diffPixels, 0);
  await assert.rejects(runVerify(contract, { ...opts, selector: '#missing' }), /found 0/);
  await assert.rejects(runVerify(contract, { ...opts, selector: 'main, aside' }), /found 2/);
  await assert.rejects(runVerify(contract, { ...opts, selector: 'aside' }), /Hidden target/);
});

test('1-to-1 layer matching aligns repeated cards spatially and checks nested box styles', () => {
  const card = (id: string, name: string, x: number, bg: { r: number; g: number; b: number }): FigmaNode => ({
    id,
    name,
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    itemSpacing: 8,
    paddingTop: 10,
    paddingRight: 10,
    paddingBottom: 10,
    paddingLeft: 10,
    cornerRadius: 6,
    absoluteBoundingBox: { x, y: 10, width: 180, height: 80 },
    fills: [{ type: 'SOLID', color: bg }],
    children: [
      {
        id: `${id}-label`,
        name: 'Tag Label',
        type: 'TEXT',
        characters: 'Tag',
        absoluteBoundingBox: { x: x + 10, y: 20, width: 30, height: 16 },
        fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
        style: { fontFamily: 'Roboto', fontSize: 12, fontWeight: 700 },
      },
    ],
  });

  const doc: FigmaNode = {
    id: '100:1',
    name: 'Grid',
    type: 'FRAME',
    layoutMode: 'HORIZONTAL',
    itemSpacing: 16,
    absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 100 },
    children: [
      card('100:2', 'Card Left', 10, { r: 30 / 255, g: 30 / 255, b: 30 / 255 }),
      card('100:3', 'Card Right', 206, { r: 30 / 255, g: 30 / 255, b: 30 / 255 }),
    ],
  };

  const ir = extractRawIr(doc);
  assert.ok(ir);
  const contract = buildDesignContract('FILE', '100:1', ir);
  assert.equal(contract.layers.length, 5);

  const result = matchFigmaLayersToDom(
    contract.layers,
    [
      { domIndex: 0, selector: '#grid', tag: 'div', kind: 'root', box: { x: 0, y: 0, w: 400, h: 100 } },
      {
        domIndex: 1, parentDomIndex: 0, selector: '#card-left', tag: 'div', kind: 'container',
        box: { x: 10, y: 10, w: 180, h: 80 }, bgHex: '#1e1e1e', radii: [6, 6, 6, 6], padding: [10, 10, 10, 10],
        rowGap: 8, columnGap: 0, display: 'flex', flexDirection: 'column', hasBoxVisual: true,
      },
      {
        domIndex: 2, parentDomIndex: 1, selector: '#card-left > span', tag: 'span', kind: 'text',
        box: { x: 20, y: 20, w: 30, h: 16 }, text: 'Tag', fontFamily: 'Roboto', fontSize: 12, fontWeight: 700, colorHex: '#ffffff',
      },
      {
        domIndex: 3, parentDomIndex: 0, selector: '#card-right', tag: 'div', kind: 'container',
        box: { x: 220, y: 10, w: 180, h: 80 }, bgHex: '#ff0000', radii: [16, 16, 16, 16], padding: [10, 10, 10, 10],
        rowGap: 2, columnGap: 0, display: 'flex', flexDirection: 'column', hasBoxVisual: true,
      },
      {
        domIndex: 4, parentDomIndex: 3, selector: '#card-right > span', tag: 'span', kind: 'text',
        box: { x: 230, y: 20, w: 30, h: 16 }, text: 'Tag', fontFamily: 'Roboto', fontSize: 12, fontWeight: 700, colorHex: '#ffffff',
      },
    ],
    { viewport: contract.viewport },
  );

  assert.equal(result.report.summary.matched, 5);
  assert.equal(result.report.summary.unmatchedFigma, 0);
  const leftMatch = result.report.matches.find((m) => m.figmaId === '100:2');
  const rightMatch = result.report.matches.find((m) => m.figmaId === '100:3');
  const leftLabel = result.report.matches.find((m) => m.figmaId === '100:2-label');
  const rightLabel = result.report.matches.find((m) => m.figmaId === '100:3-label');
  assert.equal(leftMatch?.domSelector, '#card-left');
  assert.equal(leftMatch?.issues.length, 0);
  assert.equal(rightMatch?.domSelector, '#card-right');
  assert.equal(leftLabel?.domSelector, '#card-left > span');
  assert.equal(rightLabel?.domSelector, '#card-right > span');
  assert.ok(rightMatch?.issues.some((i) => i.includes('pos (+14, +0)px')));
  assert.ok(rightMatch?.issues.some((i) => i.includes('bg #ff0000')));
  assert.ok(rightMatch?.issues.some((i) => i.includes('radius 16px')));
  assert.ok(rightMatch?.issues.some((i) => i.includes('gap 2px')));
});

test('browser 1-to-1 layer matching verifies nested containers, styled buttons, media, and explicit bindings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figcheck-layer-browser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const doc: FigmaNode = {
    id: '200:1',
    name: 'Panel',
    type: 'FRAME',
    layoutMode: 'VERTICAL',
    itemSpacing: 8,
    paddingTop: 12,
    paddingRight: 12,
    paddingBottom: 12,
    paddingLeft: 12,
    absoluteBoundingBox: { x: 100, y: 50, width: 320, height: 140 },
    fills: [{ type: 'SOLID', color: { r: 20 / 255, g: 20 / 255, b: 20 / 255 } }],
    children: [
      {
        id: '200:2',
        name: 'Header Row',
        type: 'FRAME',
        layoutMode: 'HORIZONTAL',
        itemSpacing: 8,
        absoluteBoundingBox: { x: 112, y: 62, width: 296, height: 32 },
        children: [
          {
            id: '200:3',
            name: 'Logo Icon',
            type: 'VECTOR',
            absoluteBoundingBox: { x: 112, y: 66, width: 24, height: 24 },
          },
          {
            id: '200:4',
            name: 'Title',
            type: 'TEXT',
            characters: 'Edit List',
            absoluteBoundingBox: { x: 144, y: 68, width: 80, height: 20 },
            fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
            style: { fontFamily: systemFont, fontSize: 16, fontWeight: 700 },
          },
        ],
      },
      {
        id: '200:5',
        name: 'Primary Button',
        type: 'FRAME',
        layoutMode: 'HORIZONTAL',
        paddingTop: 6,
        paddingRight: 12,
        paddingBottom: 6,
        paddingLeft: 12,
        cornerRadius: 6,
        absoluteBoundingBox: { x: 112, y: 102, width: 120, height: 32 },
        fills: [{ type: 'SOLID', color: { r: 21 / 255, g: 94 / 255, b: 117 / 255 } }],
        children: [
          {
            id: '200:6',
            name: 'Btn Label',
            type: 'TEXT',
            characters: 'Apply',
            absoluteBoundingBox: { x: 124, y: 108, width: 60, height: 20 },
            fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }],
            style: { fontFamily: systemFont, fontSize: 14, fontWeight: 700 },
          },
        ],
      },
    ],
  };

  const ir = extractRawIr(doc);
  assert.ok(ir);
  const contract = buildDesignContract('FILE', '200:1', ir);

  const html = `<style>
    * { box-sizing: border-box; margin: 0; }
    #panel {
      width: 320px; height: 140px; padding: 12px; background: #141414;
      display: flex; flex-direction: column; gap: 8px; font-family: ${systemFont};
    }
    #hdr { height: 32px; display: flex; align-items: center; gap: 8px; }
    #logo { width: 24px; height: 24px; display: block; flex: none; }
    #title { color: #ffffff; font-size: 16px; font-weight: 700; line-height: 20px; }
    #apply-btn {
      width: 120px; height: 32px; padding: 6px 12px; border: 0; border-radius: 6px;
      background: #155e75; color: #ffffff; font: 700 14px/20px ${systemFont}; text-align: left;
    }
  </style>
  <section id="panel">
    <header id="hdr">
      <svg id="logo" viewBox="0 0 24 24"><rect width="24" height="24" fill="#fff"/></svg>
      <h2 id="title">Edit <span>List</span></h2>
    </header>
    <button id="apply-btn" data-figma-id="200:5">Apply</button>
  </section>`;

  const clean = await runVerify(contract, {
    appUrl: 'data:text/html,' + encodeURIComponent(html),
    selector: '#panel',
    outDir: dir,
    waitMs: 0,
    noVisual: true,
  });
  assert.equal(clean.summary.fail, 0, JSON.stringify(clean.findings, null, 2));
  assert.equal(clean.layerMatching?.summary.matched, 5);
  assert.equal(clean.layerMatching?.summary.coveragePercent, 83.3);
  const btnBoxMatch = clean.layerMatching?.matches.find((m) => m.figmaId === '200:5');
  const btnTxtMatch = clean.layerMatching?.combinedText.find((m) => m.figmaId === '200:6');
  const iconMatch = clean.layerMatching?.matches.find((m) => m.figmaId === '200:3');
  assert.equal(btnBoxMatch?.method, 'attribute');
  assert.equal(btnBoxMatch?.domSelector, '#apply-btn');
  assert.equal(btnTxtMatch?.domSelector, '#apply-btn');
  assert.equal(iconMatch?.domSelector, '#logo');
  assert.equal(btnTxtMatch?.parentId, '200:5');
  assert.equal(clean.layerMatching?.summary.conformancePercent, 100);
  assert.equal(new Set(clean.layerMatching?.matches.map(m => m.domIndex)).size, 5);

  // Verify explicit --layer-map catches drifted style & missing targets
  const driftedHtml = html.replace('background: #155e75;', 'background: #123456;').replace('border-radius: 6px;', 'border-radius: 20px;');
  const drifted = await runVerify(contract, {
    appUrl: 'data:text/html,' + encodeURIComponent(driftedHtml),
    selector: '#panel',
    outDir: dir,
    waitMs: 0,
    noVisual: true,
    layerMap: { '200:5': '#apply-btn', '200:2': '#missing-header' },
  });
  const layerFails = drifted.findings.filter((f) => f.category === 'layer' && f.level === 'FAIL');
  assert.ok(layerFails.some((f) => f.figmaId === '200:5' && f.message.includes('bg #123456')));
  assert.ok(layerFails.some((f) => f.figmaId === '200:5' && f.message.includes('radius')));
  assert.ok(layerFails.some((f) => f.message.includes('Layer map "200:2"') && f.message.includes('found 0')));
  assert.ok(evaluateVerification(contract, {
    rootWidth: 320, rootHeight: 140, horizontalScroll: false, mediaTallerThanParent: 0,
    clippedTextCount: 0, colors: ['#141414', '#155e75', '#ffffff'], fontFamilies: ['Arial'], texts: [],
  }).findings.length > 0);
});

test('explicit text bindings validate content and count typography drift once', () => {
  const label = { k: 'txt' as const, name: 'Save', id: '1', txt: 'Save', t: 'Arial 12 w400', fontFamily: 'Arial', fontSize: 12, fontWeight: 400 };
  const contract = buildDesignContract('file', 'root', {
    k: 'box', id: 'root', name: 'Panel', w: 200, h: 100, kids: [label],
  });
  const box = { x: 0, y: 0, w: 200, h: 100 };
  const root = { kind: 'root' as const, domIndex: 0, selector: 'main', tag: 'main', box };
  const button = { kind: 'text' as const, domIndex: 1, selector: 'button', tag: 'button', box,
    fontFamily: 'Arial', fontWeight: 400, fontSize: 12, text: 'Delete' };
  const dom = { rootWidth: 200, rootHeight: 100, horizontalScroll: false, mediaTallerThanParent: 0,
    clippedTextCount: 0, colors: [], fontFamilies: ['Arial'], texts: [] };
  for (const binding of [{ figmaId: '1' }, { figmaName: 'Save' }, {}]) {
    const result = evaluateVerification(contract, { ...dom, elements: [root, { ...button, ...binding }],
      explicitBindings: Object.keys(binding).length ? [] : [{ key: '1', selector: 'button', domIndex: 1 }] });
    assert.ok(result.findings.some(f => f.category === 'text' && f.level === 'FAIL'));
    assert.ok(!result.findings.some(f => f.category === 'text' && f.level === 'PASS'));
    assert.equal(result.layerMatching?.summary.mismatchedLayers, 1);
  }
  const styled = evaluateVerification(contract, { ...dom, elements: [root, { ...button, text: 'Save', fontSize: 18 }] });
  assert.equal(styled.layerMatching?.summary.mismatchedLayers, 1);
  assert.equal(styled.layerMatching?.summary.conformancePercent, 50);
  assert.deepEqual(styled.findings.filter(f => f.level === 'FAIL').map(f => f.category), ['typography']);

  const missingIcon = evaluateVerification({ ...contract, layers: [...contract.layers,
    { id: '2', path: 'Other', name: 'Other', depth: 1, kind: 'text', text: 'Other' },
    { id: '3', path: 'Logo', name: 'Logo', depth: 1, kind: 'media', box }] },
    { ...dom, elements: [root, { ...button, text: 'Save' }, { ...button, domIndex: 2, selector: 'span', text: 'Other' }] });
  assert.equal(missingIcon.layerMatching?.summary.coveragePercent, 75);
  assert.ok(missingIcon.findings.some(f => f.category === 'layer' && f.level === 'FAIL' && f.figmaId === '3'));
  assert.ok(!missingIcon.findings.some(f => f.category === 'layer' && f.level === 'PASS'));
});

test('clipped vectors use visible bounds without changing their source dimensions', () => {
  const ir = extractRawIr({
    id: 'panel', name: 'Panel', type: 'FRAME',
    absoluteBoundingBox: { x: 100, y: 100, width: 400, height: 100 },
    children: [{
      id: 'trace', name: 'Line', type: 'VECTOR',
      absoluteBoundingBox: { x: 110, y: 120, width: 1800, height: 35 },
      absoluteRenderBounds: { x: 110, y: 119, width: 380, height: 37 },
    }],
  });
  assert.ok(ir && ir.k === 'box');
  const trace = ir.kids?.[0];
  assert.ok(trace && trace.k === 'gfx');
  assert.equal(trace.w, 1800);
  const contract = buildDesignContract('file', 'panel', ir);
  assert.deepEqual(contract.layers.find(l => l.id === 'trace')?.box, { x: 10, y: 19, w: 380, h: 37 });
});

test('shifted panels match icons inside the correct ancestor and preserve absolute drift', () => {
  const box = { x: 10, y: 10, w: 16, h: 16 };
  const icon = { kind: 'media' as const, tag: 'svg', box };
  const { report } = matchFigmaLayersToDom([
    { id: 'p', path: 'Panel', name: 'Panel', depth: 0, kind: 'container', box: { x: 0, y: 0, w: 300, h: 50 } },
    { id: 'g', path: 'Group', name: 'Group', depth: 1, parentId: 'p', kind: 'container' },
    { id: 'i', path: 'Icon', name: 'Icon', depth: 2, parentId: 'g', kind: 'media', box },
  ], [
    { ...icon, domIndex: 0, selector: '#decoy' },
    { kind: 'container', figmaId: 'p', tag: 'div', domIndex: 1, selector: '#panel', box: { x: 0, y: 32, w: 300, h: 50 } },
    { ...icon, domIndex: 2, parentDomIndex: 1, selector: '#actual', box: { ...box, y: 42 } },
  ], { viewport: { width: 300, height: 100 } });
  const match = report.matches.find(m => m.figmaId === 'i');
  assert.equal(match?.domSelector, '#actual');
  assert.equal(match?.deltas?.dy, 32);
  assert.ok(match?.issues.some(issue => issue.includes('pos')));
});

test('repeated units stay with the matching sibling after a row moves', () => {
  const box = { x: 0, y: 0, w: 40, h: 16 };
  const text = { kind: 'text' as const, depth: 1, path: 'label', name: 'label', box };
  const sample = { kind: 'text' as const, parentDomIndex: 1, tag: 'span', box };
  const { report } = matchFigmaLayersToDom([
    { ...text, id: 'a', parentId: 'first', text: 'Left' },
    { ...text, id: 'b', parentId: 'first', text: 'kg' },
    { ...text, id: 'c', parentId: 'second', text: 'Right', box: { ...box, y: 56 } },
    { ...text, id: 'd', parentId: 'second', text: 'kg', box: { ...box, y: 56 } },
  ], [
    { ...sample, domIndex: 2, selector: '#name', text: 'Right' },
    { ...sample, domIndex: 3, selector: '#unit', text: 'kg' },
  ], { viewport: { width: 1200, height: 800 } });
  assert.equal(report.matches.find(m => m.domSelector === '#unit')?.figmaId, 'd');
  assert.deepEqual(report.unmatchedFigma.map(layer => layer.figmaId), ['a', 'b']);
});

test('a split number and unit require a unique matching label in the same scale', () => {
  const box = { x: 0, y: 0, w: 30, h: 24 };
  const scale = { id: 's', name: 'Scale', path: 'Scale', depth: 0, kind: 'container' as const, box };
  const unit = { id: 'u', name: 'Unit', path: 'Scale/Unit', parentId: 's', depth: 1, kind: 'text' as const, text: 'mV', box };
  const element = { domIndex: 0, figmaId: 's', selector: '#scale', tag: 'div', kind: 'container' as const, box };
  const label = { domIndex: 1, parentDomIndex: 0, selector: 'span', tag: 'span', kind: 'text' as const, text: '2 mV', box };
  const match = (directTexts: string[], texts: string[]) => matchFigmaLayersToDom(
    [{ ...scale, directTexts }, unit],
    [element, ...texts.map((text, i) => ({ ...label, text, domIndex: i + 1 }))],
    { viewport: { width: 400, height: 200 } },
  ).report.summary.byKind.text.matched;
  assert.equal(match(['1', 'mV'], ['2 mV']), 1);
  assert.equal(match(['1', 'mV'], ['2 V']), 0);
  assert.equal(match(['mV'], ['2 mV']), 0);
  assert.equal(match(['1', 'mV'], ['2 mV', '3 mV']), 0);
});

test('an absent panel cannot take an SVG owned by another panel', () => {
  const box = { x: 0, y: 0, w: 250, h: 80 };
  const graphic = { name: 'Chart', path: 'Chart', depth: 2, kind: 'media' as const, box };
  const group = { name: 'Panel', path: 'Panel', depth: 1, parentId: 'grid', kind: 'container' as const };
  const { report } = matchFigmaLayersToDom([
    { id: 'grid', kind: 'container', box, depth: 0, path: 'Grid', name: 'Grid' },
    { ...group, id: 'absent' }, { ...group, id: 'present', box },
    { ...graphic, id: 'wrong', parentId: 'absent' }, { ...graphic, id: 'right', parentId: 'present' },
  ], [
    { domIndex: 0, tag: 'div', selector: '#grid', kind: 'container', figmaId: 'grid', box },
    { domIndex: 1, parentDomIndex: 0, tag: 'div', selector: '#panel', kind: 'container', figmaId: 'present', box },
    { domIndex: 2, parentDomIndex: 1, tag: 'svg', selector: 'svg', kind: 'media', box },
  ], { viewport: { width: 300, height: 100 } });
  assert.equal(report.matches.find(m => m.domTag === 'svg')?.figmaId, 'right');
  assert.ok(report.unmatchedFigma.some(m => m.figmaId === 'wrong'));
});

test('a stretched wrapper is identified by its children without hiding size drift', () => {
  const box = { x: 0, y: 0, w: 100, h: 20 };
  const label = { kind: 'text' as const, depth: 1, parentId: 'g', path: 'Group/Label', name: 'Label', box };
  const item = { kind: 'text' as const, parentDomIndex: 0, tag: 'span', box };
  const { report } = matchFigmaLayersToDom([
    { id: 'g', path: 'Group', name: 'Group', depth: 0, kind: 'container', box },
    { ...label, id: 'left', text: 'Left' }, { ...label, id: 'right', text: 'Right' },
  ], [
    { domIndex: 0, selector: '#group', tag: 'div', kind: 'container', box: { ...box, w: 600 } },
    { ...item, domIndex: 1, selector: '#left', text: 'Left' }, { ...item, domIndex: 2, selector: '#right', text: 'Right' },
  ], { viewport: { width: 640, height: 360 } });
  const group = report.matches.find(m => m.figmaId === 'g');
  assert.equal(group?.domSelector, '#group');
  assert.ok(group?.issues.some(issue => issue.includes('size')));
});
