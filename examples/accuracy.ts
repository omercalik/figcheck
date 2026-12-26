import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { buildDesignContract } from '../src/contract.ts';
import type { IrContainer, IrNode } from '../src/ir.ts';
import { runVerify, type CheckFinding, type VerifyReport } from '../src/verify.ts';

interface Scenario {
  name: string;
  html: string;
  defect?: (finding: CheckFinding) => boolean;
  evidence?: (report: VerifyReport) => boolean;
}

interface Design {
  name: string;
  layers: IrNode[];
  reference: string;
  cases: Scenario[];
}

const viewport = { width: 240, height: 120 };
const font = process.platform === 'linux' ? 'Liberation Sans' : 'Arial';
const output = fs.mkdtempSync(path.join(prepareOutput(), 'run-'));
process.env.FIGCHECK_CACHE_DIR = output;
const cache = path.join(output, 'figcheck-v1');
fs.mkdirSync(cache);

function prepareOutput() {
  const dir = path.join('.figcheck', 'accuracy');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function url(markup: string) {
  const html = '<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box;margin:0}' +
    'main{position:relative;width:240px;height:120px;background:white}main>*{position:absolute}</style>' +
    '<main>' + markup + '</main>';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function issue(id: string, prefix: string) {
  return (finding: CheckFinding) => finding.figmaId === id
    && Boolean(finding.issues?.some(s => s.startsWith(prefix)));
}

function inbox(): Design {
  const count = (style = '') => '<span style="left:50px;top:40px;width:36px;height:24px;' +
    'font:14px/24px ' + font + ';padding:0 6px;border-radius:6px;text-align:center;' +
    'background:#006655;color:white;' + style + '">8</span>';
  return {
    name: 'inbox',
    layers: [{
      k: 'box', name: 'Thread indicators', id: 'indicators', x: 50, y: 40, w: 36, h: 24, flex: 'row', gap: 3,
      kids: [{
        k: 'box', name: 'Unread', id: 'unread', x: 50, y: 40, w: 36, h: 24, flex: 'row',
        bg: '#006655', r: 6, pad: [0, 6, 0, 6],
        kids: [{ k: 'txt', name: 'Number', id: 'number', x: 64, y: 40, w: 8, h: 24, txt: '8',
          t: font, fontFamily: font, fontSize: 14, fontWeight: 400 }],
      }],
    }],
    reference: '<div style="left:50px;top:40px;width:36px;height:24px;background:#006655;' +
      'color:white;border-radius:6px;text-align:center;font:14px/24px ' + font + '">8</div>',
    cases: [
      { name: 'one-element', html: count(), evidence: r => Boolean(
        r.layerMatching?.measuredGroups.some(g => g.figmaId === 'indicators')
        && r.layerMatching.matches.some(m => m.figmaId === 'unread')) },
      { name: 'padding', html: count('padding:0 2px'), defect: issue('unread', 'padding ') },
      { name: 'paint', html: count('background:#902040'), defect: issue('unread', 'bg ') },
      { name: 'corners', html: count('border-radius:0'), defect: issue('unread', 'radius ') },
      { name: 'moved', html: count('left:62px'), defect: issue('indicators', 'pos ') },
    ],
  };
}

function menu(): Design {
  const glyph = (extra = '', text = '▼') => '<span style="left:80px;top:30px;width:24px;height:24px;' +
    'font:18px/24px FixtureArrows,sans-serif;text-align:center;color:#162442;' + extra + '">' + text + '</span>';
  return {
    name: 'menu',
    layers: [{ k: 'txt', name: 'Open', id: 'open', x: 80, y: 30, w: 24, h: 24, a: 'c',
      txt: '▼', t: 'FixtureArrows', fontFamily: 'FixtureArrows', fontSize: 18, fontWeight: 400, c: '#162442' }],
    reference: '<div style="left:80px;top:30px;width:24px;height:24px;font:18px/24px sans-serif;' +
      'text-align:center;color:#162442">▼</div>',
    cases: [
      { name: 'fallback', html: glyph(), evidence: r => r.findings.some(f =>
        f.level === 'WARN' && f.figmaId === 'open' && Boolean(f.pixelReview)) },
      { name: 'wrong-color', html: glyph('color:#b00010'), defect: issue('open', 'color ') },
      { name: 'wrong-direction', html: glyph('', '▲'), defect: f => Boolean(f.missingLayerIds?.includes('open')) },
      { name: 'displaced', html: glyph('left:100px'), defect: issue('open', 'pos ') },
    ],
  };
}

function calendar(): Design {
  const cells = Array.from({ length: 12 }, (_, i) => ({
    left: 12 + (i % 4) * 45, top: 10 + Math.floor(i / 4) * 31,
  }));
  const layout = (frame: boolean, broken = false) => {
    const css = '<style>main{background:linear-gradient(#334455,#334455) 12px 10px/179px 92px no-repeat white}' +
      'main>div{width:44px;height:30px;background:white;' + (frame ? 'border:1px solid #334455' : '') + '}' +
      (broken ? 'main::after{content:"";position:absolute;left:56px;top:12px;width:1px;height:10px;background:white}' : '') +
      '</style>';
    return css + cells.map(({ left, top }) => '<div style="left:' + left + 'px;top:' + top + 'px"></div>').join('');
  };
  return {
    name: 'calendar',
    layers: cells.map<IrContainer>(({ left, top }, i) => ({
      k: 'box', id: 'day-' + i, name: 'Day ' + i, x: left, y: top, w: 44, h: 30, bd: '1px #334455',
    })),
    reference: layout(true),
    cases: [
      { name: 'bordered', html: layout(true) },
      { name: 'missing-frame', html: layout(false), defect: issue('day-0', 'border none'),
        evidence: r => r.recommendations.filter(a => a.action === 'grid').length === 1
          && r.findings.filter(f => f.grid).length === 10 },
      { name: 'missing-divider', html: layout(false, true), defect: f => f.detail === 'divider' },
    ],
  };
}

function traffic(): Design {
  const spark = (pathData: string) => '<svg width="160" height="40" style="left:32px;top:32px">' +
    '<path d="' + pathData + '" stroke="#0088aa" fill="none" stroke-width="2"/></svg>';
  return {
    name: 'traffic',
    layers: [{ k: 'gfx', id: 'trend', name: 'Sparkline', x: 32, y: 32, w: 160, h: 40, c: '#0088aa' }],
    reference: spark('M0 19 L40 26 L80 10 L120 20 L160 12'),
    cases: [
      { name: 'moving', html: spark('M0 14 L40 16 L80 8 L120 24 L160 28'),
        evidence: r => r.visual?.dynamic.areas[0]?.signal?.status === 'present' },
      { name: 'offscreen', html: spark('M0 60 L160 65'), defect: f => f.detail === 'signal' },
      { name: 'fragment', html: spark('M20 12 L36 20'), defect: f => f.detail === 'signal' },
    ],
  };
}

function shelf(): Design {
  const item = (extra = '') => '<article style="left:16px;top:24px;width:144px;height:54px;' +
    'background:#6744bb;border-radius:8px;' + extra + '"></article>';
  return {
    name: 'shelf',
    layers: [{ k: 'box', id: 'book', name: 'Book', x: 16, y: 24, w: 144, h: 54, bg: '#6744bb', r: 8 }],
    reference: '<div style="inset:24px 80px 42px 16px;background:#6744bb;border-radius:8px"></div>',
    cases: [
      { name: 'matched', html: item() },
      { name: 'narrow', html: item('width:110px'), defect: issue('book', 'size ') },
      { name: 'shifted', html: item('top:31px'), defect: issue('book', 'pos ') },
      { name: 'removed', html: '', defect: f => f.figmaId === 'book' && f.detail === 'unmatched' },
    ],
  };
}

const designs = [inbox(), menu(), calendar(), traffic(), shelf()];
const results: Array<{ name: string; result: string; evidence: boolean; failures: number }> = [];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport });
  for (const design of designs) {
    await page.goto(url(design.reference));
    await page.screenshot({ path: path.join(cache, 'Accuracy__' + design.name + '-pinned-v1.png') });
  }
} finally {
  await browser.close();
}

for (const design of designs) {
  const contract = buildDesignContract('Accuracy', design.name, {
    k: 'box', id: design.name, name: design.name, x: 0, y: 0, w: 240, h: 120, kids: design.layers,
  });
  for (const scenario of design.cases) {
    const name = design.name + '-' + scenario.name;
    const report = await runVerify(contract, {
      appUrl: url(scenario.html), selector: 'main', outDir: path.join(output, name), waitMs: 0,
      version: '1', offline: true,
    });
    const failures = report.findings.filter(f => f.level === 'FAIL');
    const result = scenario.defect ? (failures.some(scenario.defect) ? 'TP' : 'FN') : (failures.length ? 'FP' : 'TN');
    const evidence = scenario.evidence?.(report) ?? true;
    results.push({ name, result, evidence, failures: failures.length });
    console.log(result, name, failures.length, 'FAIL', evidence ? '' : '(missing diagnostic evidence)');
  }
}
const count = (key: string) => results.filter(r => r.result === key).length;
const tp = count('TP'), fn = count('FN'), fp = count('FP'), tn = count('TN');
const flaggedDefects = results.filter(r => (r.result === 'TP' || r.result === 'FN') && r.failures > 0).length;
const metrics = { tp, fn, fp, tn, flaggedDefects, recall: tp / (tp + fn), falsePositiveRate: fp / (fp + tn) };
fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify({ metrics, results }, null, 2) + '\n');
console.log(metrics, output);
if (fp || fn || results.some(r => !r.evidence)) process.exitCode = 1;
