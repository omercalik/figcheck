import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import type { FigmaNode } from '../src/figma-api.ts';

const fixed = process.argv.includes('--fixed');
const viewport = { width: 416, height: 264 };
const output = '.figcheck/demo';
const cache = path.join(output, 'figcheck-v1');
const html = fs.readFileSync(new URL('./card.html', import.meta.url), 'utf8');
const pageUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(html);

// Limit the layer checks to the frame and button so the demo works with local fallback fonts.
const frame: FigmaNode = {
  id: '1:1', type: 'FRAME', name: 'Report',
  absoluteBoundingBox: { x: 0, y: 0, ...viewport },
  children: [
    {
      id: '1:3', type: 'FRAME', name: 'Action', cornerRadius: 10,
      absoluteBoundingBox: { x: 248, y: 200, width: 144, height: 40 },
      fills: [{ type: 'SOLID', color: { r: 112 / 255, g: 84 / 255, b: 239 / 255 } }],
    },
  ],
};

fs.mkdirSync(cache, { recursive: true });
const prefix = path.join(cache, 'DemoDesignFile__1_1');
fs.writeFileSync(prefix + '-full.json', JSON.stringify({ document: frame, version: '1' }));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport });
  await page.goto(pageUrl);
  await page.screenshot({ path: prefix + '-pinned-v1.png' });
} finally {
  await browser.close();
}

// The #report fragment activates a CSS rule that changes the button width and color.
const result = spawnSync(process.execPath, [
  'src/cli.ts', 'verify', 'DemoDesignFile:1:1', '--offline',
  '--app', fixed ? pageUrl : pageUrl + '#report', '--selector', '#report',
  '--regions', 'Action', '--wait', '0', '--out', output,
], {
  env: { ...process.env, FIGCHECK_CACHE_DIR: output, FIGCHECK_NO_LOG: '1' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status !== (fixed ? 0 : 1)) {
  throw new Error('Unexpected verification result. Check the report above.');
}
console.log(fixed ? 'Demo passed with the original button.' : 'Demo detected the intentional button change.');
