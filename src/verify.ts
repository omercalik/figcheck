import fs from 'node:fs';
import path from 'node:path';
import { chromium, type CDPSession } from 'playwright-core';
import type { DesignContract } from './contract.ts';
import { cacheAvailable, downloadBinary, fetchFigmaImages, getCacheDir } from './figma-api.ts';
import {
  checkTextStyleIssues,
  hexColorDistance,
  matchFigmaLayersToDom,
  type DomElementSample,
  type ExplicitLayerBinding,
  type LayerMatchReport,
} from './layer-match.ts';
import { comparePngBuffers, type NamedBox, type VisualDiffResult, type VisualOptions } from './png-diff.ts';
import { dynamicAreas, signalFindings } from './dynamic.ts';
import { buildRecommendations, type Recommendation } from './recommendations.ts';
import { pixelTargets, reviewPaintFindings } from './pixel-evidence.ts';
import { applyBaseline, checkBaselineTarget } from './baseline.ts';
import { publicUrl } from './usage-log.ts';
import { randomUUID } from 'node:crypto';
import { reviewGridBorders, type GridFrame } from './grid-borders.ts';

export interface VerifyOptions {
  appUrl: string;
  selector?: string;
  outDir: string;
  widths?: number[];
  waitMs?: number;
  waitFor?: string;
  noVisual?: boolean;
  refresh?: boolean;
  offline?: boolean;
  version?: string;
  maxDiff?: number;
  visualOptions?: VisualOptions;
  runId?: string;
  fromCache?: boolean;
  layerMap?: Record<string, string>;
  dynamicRegions?: NamedBox[];
  baseline?: VerifyReport;
}

export interface CheckFinding {
  level: 'PASS' | 'WARN' | 'FAIL';
  category: 'layout' | 'typography' | 'color' | 'text' | 'layer' | 'visual' | 'responsive';
  message: string;
  detail?: 'shift' | 'group' | 'unmatched' | 'binding' | 'divider' | 'signal';
  grid?: GridFrame;
  missingLabels?: string[];
  missingLayerIds?: string[];
  issues?: string[];
  pixelReview?: string[];
  figmaId?: string;
  domSelector?: string;
  known?: boolean;
}

export interface VerifyReport {
  runId: string;
  status: 'passed' | 'differences';
  completedAt: string;
  source: { version?: string; frameId?: string; lastModified?: string; nodeFromCache?: boolean; image?: string };
  fileKey: string;
  nodeId: string;
  appUrl: string;
  selector: string;
  viewport: { width: number; height: number };
  summary: { pass: number; warn: number; fail: number };
  baseline?: { runId: string; known: number; new: number };
  findings: CheckFinding[];
  recommendations: Recommendation[];
  layerMatching?: LayerMatchReport;
  visual?: VisualDiffResult;
}

export interface DomTextSample {
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  colorHex: string;
  clipped: boolean;
}

export interface DomMetrics {
  rootWidth: number;
  rootHeight: number;
  layout?: { padding: number[]; radii: number[]; rowGap: number; columnGap: number };
  horizontalScroll: boolean;
  outsideScroll?: boolean;
  renderedFonts?: string[];
  mediaTallerThanParent: number;
  clippedTextCount: number;
  colors: string[];
  fontFamilies: string[];
  texts: DomTextSample[];
  elements?: DomElementSample[];
  explicitBindings?: ExplicitLayerBinding[];
}

function findInstalledChromium(): string | undefined {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const pwDir = path.join(localAppData, 'ms-playwright');
  if (!fs.existsSync(pwDir)) return undefined;

  const entries = fs.readdirSync(pwDir).sort().reverse();
  const candidates = [
    (d: string) => path.join(pwDir, d, 'chrome-win', 'chrome.exe'),
    (d: string) => path.join(pwDir, d, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
    (d: string) => path.join(pwDir, d, 'chrome-win64', 'chrome.exe'),
  ];

  for (const dir of entries) {
    if (!dir.startsWith('chromium')) continue;
    for (const buildPath of candidates) {
      const p = buildPath(dir);
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

export async function fetchCachedFigmaPng(contract: DesignContract, opts: VerifyOptions): Promise<{ buf: Buffer; source: string }> {
  const { fileKey, nodeId } = contract;
  const absoluteBounds = Boolean(contract.frameId && contract.frameId !== nodeId)
    || Boolean(contract.rootLayout && (contract.rootLayout.width !== contract.viewport.width || contract.rootLayout.height !== contract.viewport.height));
  const safeId = nodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const base = path.join(getCacheDir(), `${fileKey}__${safeId}` + (absoluteBounds ? '-bounds' : ''));
  const suffix = opts.version ? '-v' + encodeURIComponent(opts.version) : '';
  // Old -v filenames used the JSON version even when the export request was unpinned.
  const p = base + (opts.version ? '-pinned' : '') + suffix + '.png';
  if (opts.offline && opts.version && !fs.existsSync(p)) {
    const legacy = [base + suffix + '.png', base + '.png'].find(file => fs.existsSync(file));
    if (legacy) return { buf: fs.readFileSync(legacy), source: 'legacy-unverified' };
  }
  if (!opts.refresh && cacheAvailable(p, opts.offline)) {
    return { buf: fs.readFileSync(p), source: opts.version ? 'versioned-cache' : 'unversioned-cache' };
  }
  const map = await fetchFigmaImages(fileKey, [nodeId], 'png', 1, opts.version, absoluteBounds);
  const url = map.get(nodeId);
  if (!url) throw new Error(`Figma did not return a PNG export URL for ${nodeId}`);
  const buf = await downloadBinary(url);
  fs.writeFileSync(p, buf);
  return { buf, source: opts.version ? 'versioned-download' : 'unversioned-download' };
}

interface DomSnapshot extends DomMetrics {
  clip?: { x: number; y: number; width: number; height: number; scale: number };
}

async function extractDomMetrics(
  client: CDPSession,
  selector: string,
  layerMap?: Record<string, string>,
): Promise<DomSnapshot | string> {
  async function collect({ sel, map }: { sel: string; map?: Record<string, string> }): Promise<DomSnapshot | string> {
    await document.fonts.ready;
    for (const animation of document.getAnimations()) {
      if (animation.playState !== 'running' || !animation.effect) continue;
      const end = animation.effect.getComputedTiming().endTime;
      if (typeof end !== 'number') continue;
      if (Number.isFinite(end)) animation.currentTime = end;
      else animation.cancel();
    }
    const roots = document.querySelectorAll(sel);
    const root = roots[0];
    if (!root || roots.length !== 1) return `Expected one element for "${sel}", found ${roots.length}`;
    const css = getComputedStyle(root);
    if (!root.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return `Hidden target: ${sel}`;
    const rootRect = root.getBoundingClientRect();

    if (!rootRect.width || !rootRect.height) return `Empty target: ${sel}`;

    function rgbToHex(rgb: string): string {
      const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return '';
      if (m[4] !== undefined && Number(m[4]) === 0) return '';
      const r = Number(m[1]).toString(16).padStart(2, '0');
      const g = Number(m[2]).toString(16).padStart(2, '0');
      const b = Number(m[3]).toString(16).padStart(2, '0');
      return `#${r}${g}${b}`;
    }

    function extractBorder(style: CSSStyleDeclaration): { width: number; hex: string } {
      const sides: Array<[string, string]> = [
        [style.borderTopWidth, style.borderTopColor],
        [style.borderRightWidth, style.borderRightColor],
        [style.borderBottomWidth, style.borderBottomColor],
        [style.borderLeftWidth, style.borderLeftColor],
      ];
      let maxW = 0;
      let hex = '';
      for (const [wStr, cStr] of sides) {
        const w = parseFloat(wStr) || 0;
        if (w > 0) {
          if (w > maxW) maxW = w;
          if (!hex) hex = rgbToHex(cStr);
        }
      }
      return { width: Math.round(maxW * 10) / 10, hex };
    }

    function buildSelector(el: Element): string {
      if (el === root) return sel;
      const parts: string[] = [];
      let cur: Element | null = el;
      while (cur && cur !== root) {
        if (cur.id) {
          const idSel = `#${CSS.escape(cur.id)}`;
          if (document.querySelectorAll(idSel).length === 1) {
            parts.unshift(idSel);
            return parts.join(' > ');
          }
        }
        const testId = cur.getAttribute('data-testid');
        if (testId) {
          const testSelector = `[data-testid="${CSS.escape(testId)}"]`;
          if (document.querySelectorAll(testSelector).length === 1) {
            parts.unshift(testSelector);
            return parts.join(' > ');
          }
        }
        const tag = cur.tagName.toLowerCase();
        const clsList = typeof cur.className === 'string'
          ? cur.className.trim().split(/\s+/).filter((c) => c && !c.includes(':') && c.length <= 28).slice(0, 2)
          : [];
        let seg = clsList.length > 0 ? `${tag}.${clsList.map((c) => CSS.escape(c)).join('.')}` : tag;
        const parent: Element | null = cur.parentElement;
        if (parent) {
          let sameTagCount = 0;
          let idx = 0;
          for (const sib of parent.children) {
            if (sib.tagName === cur.tagName) {
              sameTagCount++;
              if (sib === cur) idx = sameTagCount;
            }
          }
          if (sameTagCount > 1 && idx > 0) {
            seg += `:nth-of-type(${idx})`;
          }
        }
        parts.unshift(seg);
        cur = parent;
      }
      return parts.length > 0 ? `${sel} > ${parts.join(' > ')}` : sel;
    }

    const doc = document.documentElement;
    const documentScroll = doc.scrollWidth > doc.clientWidth + 1;
    const fullPage = root === document.body || root === doc;
    const horizontalScroll = (fullPage && documentScroll) || root.scrollWidth > root.clientWidth + 1;
    const outsideScroll = !fullPage && !horizontalScroll && documentScroll;

    let mediaTallerThanParent = 0;
    for (const el of root.querySelectorAll('canvas, svg, img')) {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = el.getBoundingClientRect();
      const p = el.parentElement?.getBoundingClientRect();
      if (p && r.height > 0 && r.bottom > p.bottom + 2) {
        mediaTallerThanParent++;
      }
    }

    const colorSet = new Set<string>();
    const fontSet = new Set<string>();
    const texts: DomTextSample[] = [];
    const elements: DomElementSample[] = [];
    const elToDomIndex = new WeakMap<Element, number>();
    let clippedTextCount = 0;

    // Pre-resolve explicit --layer-map targets so they are guaranteed to be captured in `elements`.
    const explicitTargetEls = new Set<Element>();
    const resolvedBindings: Array<{ key: string; selector: string; el?: Element; error?: string }> = [];
    if (map) {
      for (const [key, cssSel] of Object.entries(map)) {
        let found: NodeListOf<Element>;
        try {
          found = document.querySelectorAll(cssSel);
        } catch {
          resolvedBindings.push({ key, selector: cssSel, error: 'Invalid CSS selector' });
          continue;
        }
        if (found.length !== 1 || !found[0]) {
          resolvedBindings.push({ key, selector: cssSel, error: `Expected one element, found ${found.length}` });
          continue;
        }
        const target = found[0];
        if (!target.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
          resolvedBindings.push({ key, selector: cssSel, error: 'Target element is hidden' });
          continue;
        }
        if (target !== root && !root.contains(target)) {
          resolvedBindings.push({ key, selector: cssSel, error: 'Target element is outside verified root' });
          continue;
        }
        explicitTargetEls.add(target);
        resolvedBindings.push({ key, selector: cssSel, el: target });
      }
    }

    function mediaDetails(el: Element, style: CSSStyleDeclaration, label: string) {
      if (el instanceof HTMLImageElement) return { hasMediaContent: el.complete && el.naturalWidth > 0 };
      if (el instanceof HTMLCanvasElement) return { hasMediaContent: el.width > 0 && el.height > 0 };
      const visible = (part: Element) => part.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const svg = el instanceof SVGSVGElement ? el : [...el.querySelectorAll('svg')].find(visible);
      if (svg) {
        const colors = new Set<string>();
        let drawn = false;
        for (const part of svg.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon,use,text,image')) {
          if (part.closest('defs,mask,clipPath,symbol') || !part.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
          const r = part.getBoundingClientRect();
          if (!r.width && !r.height) continue;
          const paint = getComputedStyle(part);
          if (paint.fill !== 'none' && paint.fillOpacity !== '0') {
            const color = rgbToHex(paint.fill);
            if (color) colors.add(color);
          }
          if (paint.stroke !== 'none' && paint.strokeOpacity !== '0') {
            const color = rgbToHex(paint.stroke);
            if (color) colors.add(color);
          }
          if (colors.size || part.matches('image,use') || paint.fill.startsWith('url(') || paint.stroke.startsWith('url(')) drawn = true;
        }
        return { hasMediaContent: drawn, mediaColor: colors.size === 1 ? [...colors][0] : undefined };
      }
      if (el.tagName.toLowerCase() !== 'button') return {};
      const decorated = (s: CSSStyleDeclaration) => s.backgroundImage !== 'none' || s.maskImage !== 'none';
      const pseudo = ['::before', '::after'].some(part => {
        const s = getComputedStyle(el, part);
        return decorated(s) || !['none', 'normal', '""'].includes(s.content);
      });
      const hasText = Boolean(label && parseFloat(style.fontSize) > 0 && rgbToHex(style.color));
      return { hasMediaContent: Boolean(hasText || pseudo || decorated(style)
        || [...el.children].some(c => visible(c) && (decorated(getComputedStyle(c))
          || c instanceof HTMLImageElement && c.naturalWidth > 0 || c instanceof HTMLCanvasElement || c.textContent?.trim()))) };
    }

    const allEls = [root, ...root.querySelectorAll('*')];
    for (const [ordinal, el] of allEls.entries()) {
      const style = window.getComputedStyle(el);
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
        continue;
      }
      if (el instanceof HTMLOptionElement || style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clipPath === 'inset(50%)') continue;

      const bg = rgbToHex(style.backgroundColor);
      if (bg) colorSet.add(bg);
      const fg = rgbToHex(style.color);
      if (fg) colorSet.add(fg);
      const border = extractBorder(style);
      if (border.hex && border.width > 0) colorSet.add(border.hex);

      // Direct text leaf check
      let ownText = '';
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          ownText += child.textContent ?? '';
        }
      }
      if (el instanceof HTMLSelectElement && !el.multiple) ownText = el.selectedOptions[0]?.label ?? '';
      if (el instanceof HTMLInputElement && ['text', 'button', 'submit', 'reset'].includes(el.type)) ownText = el.value;
      const trimmed = ownText.replace(/\s+/g, ' ').trim();
      // Preserve direct runs for designs with separate layers, and the visible inline label for a single layer.
      let inlineText: string | undefined;
      if (el instanceof HTMLElement && el.children.length && (trimmed || el.children.length > 1) && !el.matches('select, textarea')
        && [...el.children].every(child => child.matches('span,b,strong,i,em,small,sub,sup,u,br'))) {
        const label = el.innerText.replace(/\n+(?=[,.;:!?])/g, '').replace(/\s+/g, ' ').trim();
        if (label && label !== trimmed) inlineText = label;
      }
      let textMeta: { fontFamily: string; fontSize: number; fontWeight: number; clipped: boolean } | undefined;
      if (trimmed.length > 0 || inlineText) {
        const primaryFont = (style.fontFamily.split(',')[0] ?? '').replace(/['"]/g, '').trim();
        if (primaryFont) fontSet.add(primaryFont);
        const clipped = (style.overflowX === 'hidden' || style.overflow === 'hidden')
          && style.textOverflow !== 'ellipsis'
          && el.scrollWidth > el.clientWidth + 2;
        if (clipped) clippedTextCount++;
        const fontSize = Math.round(parseFloat(style.fontSize) * 10) / 10;
        const fontWeight = Number(style.fontWeight) || 400;
        textMeta = { fontFamily: primaryFont, fontSize, fontWeight, clipped };
        if (trimmed) texts.push({
          text: trimmed,
          fontFamily: primaryFont,
          fontSize,
          fontWeight,
          colorHex: fg,
          clipped,
        });
      }

      // Skip SVG internal primitives (<path>, <g>, <rect>, etc.) for 1-to-1 element matching.
      if (el instanceof SVGElement && !(el instanceof SVGSVGElement) && !explicitTargetEls.has(el)) {
        continue;
      }

      const rect = el.getBoundingClientRect();
      const box = {
        x: Math.round(rect.left - rootRect.left),
        y: Math.round(rect.top - rootRect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      };
      if (box.w < 1 || box.h < 1) continue;

      const isRoot = el === root;
      const isMedia = el instanceof SVGSVGElement || el instanceof HTMLCanvasElement || el instanceof HTMLImageElement;
      const padding = [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map((v) => parseFloat(v) || 0);
      let textBox: { x: number; y: number; w: number; h: number } | undefined;
      if (trimmed.length > 0) {
        let minL = Infinity;
        let minT = Infinity;
        let maxR = -Infinity;
        let maxB = -Infinity;
        for (const child of el.childNodes) {
          if (child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim().length > 0) {
            const range = document.createRange();
            range.selectNodeContents(child);
            const tr = range.getBoundingClientRect();
            if (tr.width > 0 && tr.height > 0) {
              if (tr.left < minL) minL = tr.left;
              if (tr.top < minT) minT = tr.top;
              if (tr.right > maxR) maxR = tr.right;
              if (tr.bottom > maxB) maxB = tr.bottom;
            }
          }
        }
        if (Number.isFinite(minL) && maxR > minL && maxB > minT) {
          textBox = {
            x: Math.round(minL - rootRect.left),
            y: Math.round(minT - rootRect.top),
            w: Math.round(maxR - minL),
            h: Math.round(maxB - minT),
          };
        } else {
          const pl = padding[3] ?? 0;
          const pt = padding[0] ?? 0;
          const pr = padding[1] ?? 0;
          const pb = padding[2] ?? 0;
          textBox = {
            x: Math.round(box.x + pl),
            y: Math.round(box.y + pt),
            w: Math.max(1, Math.round(box.w - pl - pr)),
            h: Math.max(1, Math.round(box.h - pt - pb)),
          };
        }
      }
      const radii = [
        style.borderTopLeftRadius,
        style.borderTopRightRadius,
        style.borderBottomRightRadius,
        style.borderBottomLeftRadius,
      ].map((v) => parseFloat(v) || 0);
      const rowGap = parseFloat(style.rowGap) || 0;
      const columnGap = parseFloat(style.columnGap) || 0;
      const hasBoxVisual = Boolean(bg || (border.hex && border.width > 0) || radii.some((v) => v > 0) || padding.some((v) => v > 0));
      const figmaId = el.getAttribute('data-figma-id') || undefined;
      const figmaName = el.getAttribute('data-figma-name') || undefined;
      const isExplicit = Boolean(figmaId || figmaName || explicitTargetEls.has(el));

      const kind = isRoot
        ? 'root'
        : isMedia
          ? 'media'
          : trimmed.length > 0
            ? 'text'
            : 'container';

      let parentDomIndex: number | undefined;
      let p = el.parentElement;
      while (p) {
        const pIdx = elToDomIndex.get(p);
        if (pIdx !== undefined) {
          parentDomIndex = pIdx;
          break;
        }
        if (p === root) break;
        p = p.parentElement;
      }

      if (kind === 'container' && !isExplicit) {
        if (box.w < 4 || box.h < 4) continue;
        const parentSample = parentDomIndex !== undefined ? elements[parentDomIndex] : undefined;
        const sameAsParent = Boolean(
          parentSample
          && Math.abs(parentSample.box.x - box.x) <= 1
          && Math.abs(parentSample.box.y - box.y) <= 1
          && Math.abs(parentSample.box.w - box.w) <= 1
          && Math.abs(parentSample.box.h - box.h) <= 1,
        );
        const hasFlexOrGridGap = (style.display.includes('flex') || style.display.includes('grid')) && (rowGap > 0 || columnGap > 0);
        if (!hasBoxVisual && !hasFlexOrGridGap && sameAsParent && el.children.length <= 1) {
          continue;
        }
      }

      const domIndex = elements.length;
      elToDomIndex.set(el, domIndex);
      elements.push({
        domIndex,
        ordinal,
        opacity: Number(style.opacity),
        ...(isMedia || el.tagName === 'BUTTON' ? mediaDetails(el, style, trimmed) : {}),
        ...(parentDomIndex !== undefined ? { parentDomIndex } : {}),
        selector: buildSelector(el),
        tag: el.tagName.toLowerCase(),
        kind,
        box,
        ...(textBox ? { textBox } : {}),
        ...(figmaId ? { figmaId } : {}),
        ...(figmaName ? { figmaName } : {}),
        ...(trimmed.length > 0 ? { text: trimmed } : {}),
        ...(inlineText ? { inlineText } : {}),
        accessibleName: el.getAttribute('aria-label') || el.getAttribute('title') || undefined,
        ...(textMeta ? {
          fontFamily: textMeta.fontFamily,
          fontSize: textMeta.fontSize,
          fontWeight: textMeta.fontWeight,
          lineHeight: style.lineHeight === 'normal' ? undefined : parseFloat(style.lineHeight),
          letterSpacing: parseFloat(style.letterSpacing) || 0,
          colorHex: fg,
          clipped: textMeta.clipped,
        } : {}),
        ...(bg ? { bgHex: bg } : {}),
        ...(border.hex && border.width > 0 ? { borderHex: border.hex, borderWidth: border.width } : {}),
        radii,
        padding,
        rowGap,
        columnGap,
        display: style.display,
        flexDirection: style.flexDirection,
        hasBoxVisual,
      });
    }

    const explicitBindings: ExplicitLayerBinding[] = resolvedBindings.map((b) => {
      if (b.error) return { key: b.key, selector: b.selector, error: b.error };
      const domIndex = b.el ? elToDomIndex.get(b.el) : undefined;
      return {
        key: b.key,
        selector: b.selector,
        ...(domIndex !== undefined ? { domIndex } : { error: 'Element was skipped as zero-sized or non-visible' }),
      };
    });

    return {
      layout: {
        padding: [css.paddingTop, css.paddingRight, css.paddingBottom, css.paddingLeft].map(parseFloat),
        radii: [css.borderTopLeftRadius, css.borderTopRightRadius, css.borderBottomRightRadius, css.borderBottomLeftRadius].map(parseFloat),
        rowGap: parseFloat(css.rowGap) || 0,
        columnGap: parseFloat(css.columnGap) || 0,
      },
      clip: sel === 'body' ? undefined : {
        x: Math.round(rootRect.left + window.scrollX),
        y: Math.round(rootRect.top + window.scrollY),
        width: Math.round(rootRect.width), height: Math.round(rootRect.height), scale: 1,
      },
      rootWidth: Math.round(rootRect.width),
      rootHeight: Math.round(rootRect.height),
      horizontalScroll,
      outsideScroll,
      mediaTallerThanParent,
      clippedTextCount,
      colors: [...colorSet],
      fontFamilies: [...fontSet],
      texts,
      elements,
      ...(explicitBindings.length > 0 ? { explicitBindings } : {}),
    };
  }
  // Playwright evaluation grants user activation, which can dismiss banners and change the layout.
  const args = JSON.stringify({ sel: selector, map: layerMap });
  const { result, exceptionDetails } = await client.send('Runtime.evaluate', {
    expression: '(' + collect.toString() + ')(' + args + ')',
    returnByValue: true, awaitPromise: true, userGesture: false, timeout: 30000,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

// Playwright's own wait grants user activation, which can dismiss banners and change the layout.
export async function waitForVisible(client: CDPSession, selector: string, timeoutMs = 30000): Promise<void> {
  const expression = '[...document.querySelectorAll(' + JSON.stringify(selector)
    + ')].some(el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // A page load during the wait replaces the execution context and rejects this call.
    const response = await client.send('Runtime.evaluate', { expression, returnByValue: true, userGesture: false }).catch(() => undefined);
    if (response?.exceptionDetails) throw new Error('Invalid --wait-for selector: ' + selector);
    if (response?.result.value === true) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('No visible element matched --wait-for ' + selector + ' within ' + timeoutMs / 1000 + ' seconds');
}

async function readRenderedFonts(client: CDPSession, selector: string, dom: DomMetrics): Promise<void> {
  await client.send('DOM.enable');
  await client.send('CSS.enable');
  const { root } = await client.send('DOM.getDocument', { depth: 0 });
  const { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  const { nodeIds } = await client.send('DOM.querySelectorAll', { nodeId, selector: '*' });
  const ids = [nodeId, ...nodeIds];
  const names = new Set<string>();
  const texts = (dom.elements ?? []).filter(e => e.text || e.inlineText);
  for (let i = 0; i < texts.length; i += 32) {
    await Promise.all(texts.slice(i, i + 32).map(async el => {
      if (el.ordinal === undefined) return;
      const target = ids[el.ordinal];
      if (!target) return;
      const { fonts } = await client.send('CSS.getPlatformFontsForNode', { nodeId: target });
      el.actualFonts = fonts.filter(f => f.glyphCount > 0).map(f => f.familyName);
      el.actualFonts.forEach(font => names.add(font));
    }));
  }
  dom.renderedFonts = [...names];
}

export function evaluateVerification(
  contract: DesignContract,
  dom: DomMetrics,
): { findings: CheckFinding[]; layerMatching?: LayerMatchReport } {
  const findings: CheckFinding[] = [];
  let layerMatching: LayerMatchReport | undefined;

  const root = contract.rootLayout;
  if (root) {
    const compare = (name: string, expected: number | undefined, actual: number): void => {
      if (expected !== undefined && Math.abs(expected - actual) > 1) {
        findings.push({ level: 'FAIL', category: 'layout', message: `Root ${name}: ${actual}px (Figma: ${expected}px)` });
      }
    };
    compare('width', root.width, dom.rootWidth);
    compare('height', root.height, dom.rootHeight);
    if (dom.layout) {
      const layout = dom.layout;
      layout.padding.forEach((value, i) => compare('padding-' + ['top', 'right', 'bottom', 'left'][i], root.padding?.[i], value));
      layout.radii.forEach((value, i) => compare('radius-' + ['top-left', 'top-right', 'bottom-right', 'bottom-left'][i], root.radius, value));
      compare('gap', root.gap, root.vertical ? layout.rowGap : layout.columnGap);
    }
  }

  // 1. Layout & overflow checks
  if (dom.horizontalScroll) {
    findings.push({ level: 'FAIL', category: 'layout', message: 'Horizontal scroll overflow inside selected target' });
  } else {
    findings.push({ level: 'PASS', category: 'layout', message: 'No horizontal overflow inside selected target' });
  }

  if (dom.outsideScroll) {
    findings.push({ level: 'WARN', category: 'layout', message: 'Document overflow outside the selected target' });
  }
  if (dom.mediaTallerThanParent > 0) {
    findings.push({ level: 'FAIL', category: 'layout', message: `${dom.mediaTallerThanParent} media element(s) (canvas/svg/img) extend past parent bottom` });
  } else {
    findings.push({ level: 'PASS', category: 'layout', message: 'No media overflow past parent container' });
  }

  if (dom.clippedTextCount > 0) {
    findings.push({ level: 'WARN', category: 'layout', message: `${dom.clippedTextCount} text element(s) appear horizontally clipped without ellipsis` });
  }

  // 2. Primary font family check
  const figmaFonts = [...new Set(contract.typography.map((t) => t.fontFamily))].filter((f) => f !== 'Material Symbols Rounded');
  const rendered = dom.renderedFonts ?? [];
  for (const ff of figmaFonts) {
    const sameFamily = (font: string) => font.toLowerCase() === ff.toLowerCase();
    if (rendered.some(sameFamily)) {
      findings.push({ level: 'PASS', category: 'typography', message: 'Rendered font: ' + ff });
    } else if (dom.fontFamilies.some(sameFamily)) {
      findings.push({ level: 'WARN', category: 'typography', message: 'Declared font "' + ff + '" not confirmed in rendered glyphs' });
    } else {
      findings.push({ level: 'FAIL', category: 'typography', message: 'Figma font "' + ff + '" not found in DOM' });
    }
  }

  // 3. Static UI label coverage + 1-to-1 Figma layer <-> DOM element verification
  const staticLabels = contract.texts.filter((t) => !t.dynamicHint);
  const useLayerMatcher = Boolean(dom.elements && dom.elements.length > 0 && contract.layers && contract.layers.length > 0);

  if (useLayerMatcher && dom.elements) {
    const matchResult = matchFigmaLayersToDom(contract.layers, dom.elements, {
      viewport: contract.viewport,
      explicitBindings: dom.explicitBindings,
    });
    layerMatching = matchResult.report;

    const unmeasuredLineHeight = matchResult.matchedTextPairs
      .filter(p => p.figma.lineHeight !== undefined && p.dom.lineHeight === undefined);
    if (unmeasuredLineHeight.length) {
      findings.push({ level: 'WARN', category: 'typography',
        message: 'No numeric CSS line-height for ' + unmeasuredLineHeight.length + ' matched labels. Glyph height was not used as line height.' });
    }
    let wrongLabels = 0;
    for (const pair of matchResult.matchedTextPairs) {
      if (pair.match.textIssue) {
        wrongLabels++;
        findings.push({
          level: 'FAIL', category: 'text', figmaId: pair.figma.id, domSelector: pair.dom.selector,
          message: `Label [${pair.figma.id} <-> ${pair.dom.selector}]: ${pair.match.textIssue}`,
        });
      }
      const issues = pair.match.styleIssues ?? [];
      if (issues.length > 0) {
        findings.push({
          level: 'FAIL',
          category: 'typography',
          figmaId: pair.figma.id,
          issues,
          domSelector: pair.dom.selector,
          message: `Label "${pair.figma.text ?? pair.figma.name}" [${pair.figma.id} <-> ${pair.dom.selector}]: ${issues.join(', ')}`,
        });
      }
    }

    const missingLabels = matchResult.unmatchedTextLayers.map((l) => l.text ?? l.name);
    const totalTextLayers = matchResult.report.summary.byKind.text.total;
    if (missingLabels.length > 0) {
      const preview = missingLabels.slice(0, 12).map((s) => `"${s}"`).join(', ');
      const extra = missingLabels.length > 12 ? ` (+${missingLabels.length - 12} more)` : '';
      findings.push({
        level: 'FAIL',
        category: 'text',
        missingLabels,
        missingLayerIds: matchResult.unmatchedTextLayers.map(layer => layer.id),
        message: `Missing ${missingLabels.length}/${totalTextLayers} static Figma labels: ${preview}${extra}`,
      });
    } else if (totalTextLayers > 0 && !wrongLabels) {
      findings.push({
        level: 'PASS',
        category: 'text',
        message: `All ${totalTextLayers}/${totalTextLayers} static Figma labels present in DOM`,
      });
    }

    for (const err of matchResult.bindingErrors) {
      findings.push({ level: 'FAIL', category: 'layer', detail: 'binding', message: err });
    }

    const { summary } = matchResult.report;
    const kindParts: string[] = [];
    for (const k of ['root', 'container', 'text', 'media'] as const) {
      const stat = summary.byKind[k];
      if (stat.total > 0) kindParts.push(`${k}: ${stat.matched}/${stat.total}`);
    }
    const incomplete = summary.unmatchedFigma || summary.mismatchedLayers || summary.measuredGroups || matchResult.bindingErrors.length;
    findings.push({
      level: incomplete ? 'WARN' : 'PASS',
      category: 'layer',
      message: `1-to-1: ${summary.matched}/${summary.totalFigmaLayers} (${summary.coveragePercent}% | ${kindParts.join(', ')}; ${summary.inferred} inferred); ${summary.combined} combined text, ${summary.measuredGroups} measured groups (${summary.groupsWithDrift} with drift), ${summary.unmatchedFigma} unmatched, ${summary.mismatchedLayers} with drift, ${summary.inheritedPositions} shared position deltas; conformance ${summary.conformancePercent}%`,
    });

    const inherited = new Set(layerMatching.commonShifts.flatMap(g => g.children));
    const shifts = new Map(layerMatching.commonShifts.map(g => [g.figmaId, g]));
    const matched = [...layerMatching.matches, ...layerMatching.combinedText];
    const aggregated: CheckFinding[] = [];
    const individual: CheckFinding[] = [];
    for (const m of matched) {
      const issues = m.issues.filter(issue => issue !== m.textIssue && !m.styleIssues?.includes(issue)
        && !(inherited.has(m.figmaId) && issue.startsWith('pos ')));
      if (m.kind === 'root') {
        const background = issues.findIndex(i => i.startsWith('bg '));
        if (background >= 0) {
          findings.push({ level: 'WARN', category: 'color', figmaId: m.figmaId, domSelector: m.domSelector,
            message: 'Root ' + issues.splice(background, 1)[0] + ' (may be covered by children)' });
        }
      }
      if (!issues.length) continue;
      const shift = shifts.get(m.figmaId);
      const source = m.styleSource ? ' (styles from ' + m.styleSource.selector + ')' : '';
      const suffix = shift ? ' (same shift on ' + shift.children.length + ' descendants)' : '';
      (shift ? aggregated : individual).push({
        level: 'FAIL', category: 'layer', detail: shift ? 'shift' : undefined, figmaId: m.figmaId, domSelector: m.domSelector,
        issues,
        message: `Layer "${m.figmaName}" [${m.figmaId} <-> ${m.domSelector}]: ${issues.join(', ')}${source}${suffix}`,
      });
    }
    findings.push(...aggregated.sort((a, b) => (shifts.get(b.figmaId ?? '')?.children.length ?? 0)
      - (shifts.get(a.figmaId ?? '')?.children.length ?? 0)));
    for (const group of layerMatching.measuredGroups) {
      const unverified = group.unverifiedStyles.length ? ' (unchecked: ' + group.unverifiedStyles.join(', ') + ')' : '';
      findings.push({
        level: group.issues.length ? 'FAIL' : 'WARN', category: 'layer', detail: 'group', figmaId: group.figmaId,
        message: 'Group "' + group.figmaName + '" [' + group.figmaId + '] measured from ' + group.childIds.length
          + (group.childIds.length === 1 ? ' child: ' : ' children: ')
          + (group.issues.join(', ') || 'bounds within tolerance, no separate DOM match') + unverified
          + (group.flattenedParent ? ' (next to inferred parent, bounds only)' : ''),
      });
    }
    for (const layer of layerMatching.unmatchedFigma) {
      if (layer.kind === 'text') continue;
      findings.push({
        level: 'FAIL', category: 'layer', detail: 'unmatched', figmaId: layer.figmaId,
        message: `Unmatched ${layer.kind} "${layer.figmaPath}" [${layer.figmaId}]`,
      });
    }
    findings.push(...individual);
  } else {
    const candidates = new Map<string, DomTextSample[]>();
    const spellings = new Map<string, Set<string>>();
    for (const { text } of staticLabels) {
      const key = text.toLowerCase();
      const variants = spellings.get(key) ?? new Set<string>();
      variants.add(text);
      spellings.set(key, variants);
    }
    const keyFor = (text: string) => {
      const lower = text.toLowerCase();
      return spellings.get(lower)?.size === 1 ? lower : text;
    };
    for (const sample of dom.texts) {
      const key = keyFor(sample.text);
      const list = candidates.get(key) ?? [];
      list.push(sample);
      candidates.set(key, list);
    }

    let matchedCount = 0;
    const missingLabels: string[] = [];
    const pending = [];
    // Reserve exact style matches before assigning the closest remaining instances.
    for (const expected of staticLabels) {
      const matches = candidates.get(keyFor(expected.text)) ?? [];
      const score = (sample: DomTextSample) =>
        Math.abs(sample.fontSize - expected.fontSize)
        + Math.abs(sample.fontWeight - expected.fontWeight) / 100
        + (sample.fontFamily.toLowerCase() === expected.fontFamily.toLowerCase() ? 0 : 10)
        + (expected.color ? hexColorDistance(expected.color, sample.colorHex) / 20 : 0);
      const index = matches.findIndex((sample) => score(sample) === 0 && sample.text === expected.text);
      if (index < 0) pending.push({ expected, matches, score });
      else {
        matches.splice(index, 1);
        matchedCount++;
      }
    }
    for (const { expected, matches, score } of pending) {
      const best = matches.sort((a, b) => score(a) - score(b)).shift();
      if (!best) {
        missingLabels.push(expected.text);
        continue;
      }
      matchedCount++;
      const issues = checkTextStyleIssues(expected, best);
      if (issues.length > 0) {
        findings.push({
          level: 'FAIL',
          category: 'typography',
          message: `Label "${expected.text}": ${issues.join(', ')}`,
        });
      }
    }

    if (missingLabels.length > 0) {
      const preview = missingLabels.slice(0, 12).map((s) => `"${s}"`).join(', ');
      const extra = missingLabels.length > 12 ? ` (+${missingLabels.length - 12} more)` : '';
      findings.push({
        level: 'FAIL',
        category: 'text',
        missingLabels,
        message: `Missing ${missingLabels.length}/${staticLabels.length} static Figma labels: ${preview}${extra}`,
      });
    } else if (staticLabels.length > 0) {
      findings.push({
        level: 'PASS',
        category: 'text',
        message: `All ${matchedCount}/${staticLabels.length} static Figma labels present in DOM`,
      });
    }
  }

  // 4. Color palette adherence check
  const figmaHexes = contract.colors.map((c) => c.hex);
  let matchedColors = 0;
  for (const fh of figmaHexes) {
    if (dom.colors.some((dh) => hexColorDistance(fh, dh) <= 16)) {
      matchedColors++;
    }
  }
  const strayDomColors = dom.colors.filter((dh) => !figmaHexes.some((fh) => hexColorDistance(fh, dh) <= 24));
  findings.push({
    level: strayDomColors.length > 8 || (figmaHexes.length > 0 && matchedColors === 0) ? 'WARN' : 'PASS',
    category: 'color',
    message: `Palette match: ${matchedColors}/${figmaHexes.length} Figma colors observed; ${strayDomColors.length} stray DOM colors${strayDomColors.length > 0 ? ` (e.g. ${strayDomColors.slice(0, 5).join(', ')})` : ''}`,
  });

  return { findings, ...(layerMatching ? { layerMatching } : {}) };
}

export function evaluateContract(contract: DesignContract, dom: DomMetrics): CheckFinding[] {
  return evaluateVerification(contract, dom).findings;
}

export function responsiveFindings(width: number, baseline: DomMetrics, current: DomMetrics, contract: DesignContract): CheckFinding[] {
  const problems: string[] = [];
  if (current.horizontalScroll) problems.push('horizontal overflow');
  if (current.mediaTallerThanParent) problems.push('media overflow ' + current.mediaTallerThanParent);
  if (current.clippedTextCount) problems.push('clipped text ' + current.clippedTextCount);
  for (const binding of current.explicitBindings ?? []) {
    if (binding.error) problems.push(binding.key + ' ' + binding.error);
  }
  const expected = new Set(contract.layers.map(l => l.id));
  const visibleIds = new Set((current.elements ?? []).map(e => e.figmaId));
  for (const el of baseline.elements ?? []) {
    if (el.figmaId && expected.has(el.figmaId) && !visibleIds.has(el.figmaId)) problems.push('hidden binding ' + el.figmaId);
  }
  const prefix = 'Width ' + width + 'px: ';
  const findings: CheckFinding[] = [{
    level: problems.length ? 'FAIL' : 'PASS', category: 'responsive',
    message: prefix + (problems.join(', ') || 'no overflow, clipping or missing explicit bindings'),
  }];
  const labels = new Set(contract.texts.filter(t => !t.dynamicHint).map(t => t.text));
  const currentLabels = new Set(current.texts.map(t => t.text));
  const missingLabels = [...new Set(baseline.texts.map(t => t.text).filter(t => labels.has(t) && !currentLabels.has(t)))];
  if (missingLabels.length) {
    findings.push({ level: 'WARN', category: 'responsive', missingLabels,
      message: prefix + missingLabels.length + ' static label(s) no longer visible. Check the intended breakpoint layout.' });
  }
  if (current.outsideScroll) findings.push({ level: 'WARN', category: 'responsive', message: prefix + 'overflow outside the selected target' });
  return findings;
}

export async function runVerify(contract: DesignContract, opts: VerifyOptions): Promise<VerifyReport> {
  const maxDiff = opts.maxDiff ?? 15;
  if (!Number.isFinite(maxDiff) || maxDiff < 0 || maxDiff > 100) throw new Error('--max-diff must be between 0 and 100');
  if (opts.version && contract.version && opts.version !== contract.version) throw new Error('Image and contract versions differ');
  const selector = opts.selector ?? 'body';
  const waitMs = opts.waitMs ?? 1500;
  const target = {
    source: {
      version: opts.version || contract.version, frameId: contract.frameId, lastModified: contract.lastModified,
      nodeFromCache: opts.fromCache,
    },
    fileKey: contract.fileKey,
    nodeId: contract.nodeId,
    selector,
    viewport: contract.viewport,
  };
  if (opts.baseline) checkBaselineTarget(opts.baseline, target);
  fs.mkdirSync(opts.outDir, { recursive: true });

  const executablePath = findInstalledChromium();
  const browser = await chromium.launch(executablePath ? { executablePath } : {});

  const findings: CheckFinding[] = [];
  let layerMatching: LayerMatchReport | undefined;
  let visual: VisualDiffResult | undefined;
  let imageSource: string | undefined;

  try {
    const page = await browser.newPage({
      viewport: { width: contract.viewport.width, height: contract.viewport.height },
    });
    await page.goto(opts.appUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(error => {
      if (error.name !== 'TimeoutError') throw error;
      findings.push({ level: 'WARN', category: 'layout', message: 'Network remained active during capture' });
    });
    const client = await page.context().newCDPSession(page);
    if (opts.waitFor) await waitForVisible(client, opts.waitFor);
    if (waitMs > 0) await page.waitForTimeout(waitMs);

    await client.send('Animation.enable');
    await client.send('Animation.setPlaybackRate', { playbackRate: 0 });
    const dom = await extractDomMetrics(client, selector, opts.layerMap);
    if (typeof dom === 'string') throw new Error(dom);
    const screenshot = opts.noVisual ? undefined : await client.send('Page.captureScreenshot', {
      format: 'png', clip: dom.clip, captureBeyondViewport: Boolean(dom.clip),
    });
    await readRenderedFonts(client, selector, dom);
    await client.send('Animation.setPlaybackRate', { playbackRate: 1 });
    const evaluated = evaluateVerification(contract, dom);
    findings.push(...evaluated.findings);
    layerMatching = evaluated.layerMatching;

    if (screenshot) {
      const implBuf = Buffer.from(screenshot.data, 'base64');

      const image = await fetchCachedFigmaPng(contract, { ...opts, version: opts.version || contract.version });
      imageSource = image.source;
      if (imageSource === 'legacy-unverified') {
        findings.push({ level: 'WARN', category: 'visual', message: 'Legacy PNG has no verifiable design version' });
      }
      visual = comparePngBuffers(image.buf, implBuf, opts.outDir, {
        ...opts.visualOptions, maxDiff, evidenceTargets: pixelTargets(contract, layerMatching),
        dynamicAreas: dynamicAreas(contract, opts.dynamicRegions),
      });
      if (imageSource.startsWith('versioned-') && !visual.sizeMismatch) {
        if (layerMatching) {
          reviewPaintFindings(findings, layerMatching, visual.layerEvidence);
          reviewGridBorders(findings, visual.gridBorders ?? []);
        }
        findings.push(...signalFindings(visual));
      }
      const failures = visual.tiles.filter(t => t.status === 'FAIL');
      const regionFailures = visual.regions.filter(t => t.status === 'FAIL');
      const worst = [...failures, ...regionFailures].sort((a, b) => (b.diffPercent ?? 0) - (a.diffPercent ?? 0))[0];
      const worstMessage = worst ? ' | Worst: ' + worst.name + ' ' + worst.diffPercent + '%' : '';
      findings.push({
        level: visual.status,
        category: 'visual',
        message: `Visual diff: ${visual.diffPercent}% (limit ${maxDiff}%) | Figma ${visual.figmaSize.width}x${visual.figmaSize.height} vs Impl ${visual.implSize.width}x${visual.implSize.height}`
          + ` | Over ${visual.maxRegionDiff}%: ${failures.length}/${visual.tiles.length} tiles, ${regionFailures.length}/${visual.regions.length} named regions`
          + worstMessage + ' | Masked: ' + visual.maskedPercent + '% -> ' + visual.files.regions,
      });
      for (const region of visual.regions) {
        findings.push({ level: region.status === 'MASKED' ? 'WARN' : region.status, category: 'visual', figmaId: region.id,
          message: region.name + ': ' + (region.diffPercent === null ? 'fully masked' : region.diffPercent + '% pixels differ') });
      }
    }

    // Optional multi-width responsive matrix check (e.g. 1366, 1920, 2560)
    if (opts.widths && opts.widths.length > 0) {
      for (const w of opts.widths) {
        await page.setViewportSize({ width: w, height: contract.viewport.height });
        await page.waitForTimeout(400);
        const rDom = await extractDomMetrics(client, selector, opts.layerMap);
        if (typeof rDom === 'string') {
          findings.push({ level: 'FAIL', category: 'responsive', message: 'Width ' + w + 'px: ' + rDom });
          continue;
        }
        findings.push(...responsiveFindings(w, dom, rDom, contract));
      }
    }

    await page.close();
  } finally {
    await browser.close();
  }

  const baseline = opts.baseline && applyBaseline(findings, visual, opts.baseline);
  const summary = {
    pass: findings.filter((f) => f.level === 'PASS').length,
    warn: findings.filter((f) => f.level === 'WARN').length,
    fail: findings.filter((f) => f.level === 'FAIL').length,
  };

  const report: VerifyReport = {
    runId: opts.runId ?? randomUUID(),
    status: (baseline ? baseline.new : summary.fail) ? 'differences' : 'passed',
    completedAt: new Date().toISOString(),
    ...target,
    source: { ...target.source, image: imageSource },
    appUrl: publicUrl(opts.appUrl),
    summary,
    ...(baseline ? { baseline } : {}),
    findings,
    recommendations: buildRecommendations(contract, findings, layerMatching, visual),
    ...(layerMatching ? { layerMatching } : {}),
    ...(visual ? { visual } : {}),
  };

  fs.writeFileSync(path.join(opts.outDir, 'verify-report.json'), JSON.stringify(report, null, 2), 'utf8');
  return report;
}

export function formatVerifyReport(report: VerifyReport, allFindings = false): string {
  const lines: string[] = [
    `figcheck verify | ${report.fileKey}:${report.nodeId} vs ${report.appUrl} (${report.viewport.width}x${report.viewport.height})`,
    `Result: ${report.summary.pass} PASS, ${report.summary.warn} WARN, ${report.summary.fail} FAIL`,
    'Run ' + report.runId + ' | Design version ' + (report.source.version || 'unknown') + ' | PNG ' + (report.source.image ?? 'skipped'),
    '',
  ];
  if (report.baseline) {
    lines.splice(2, 0, 'Baseline ' + report.baseline.runId + ' | ' + report.baseline.known + ' known, ' + report.baseline.new + ' new FAIL');
  }
  const counts = new Map<string, number>();
  const confidence = report.layerMatching?.summary.confidence;
  if (confidence) {
    lines.push('Match confidence | ' + confidence.high + ' high, ' + confidence.medium + ' medium, '
      + confidence.low + ' low (includes combined labels)');
  }
  if (report.visual?.dynamic?.areas.length) {
    const { dynamic, diffPixels } = report.visual;
    lines.push('Possible dynamic content | ' + dynamic.diffPixels + '/' + diffPixels + ' changed pixels inside '
      + dynamic.areas.length + ' areas | Outside: ' + (dynamic.otherDiffPercent === null ? 'no samples' : dynamic.otherDiffPercent + '%')
      + ' | Thresholds unchanged');
  }
  const suggestions = report.recommendations ?? [];
  if (suggestions.length) {
    lines.push('', 'Component recommendations (' + suggestions.length + ' groups)');
    for (const group of allFindings ? suggestions : suggestions.slice(0, 5)) {
      const example = group.example;
      const count = group.instanceIds.length;
      lines.push('[' + group.priority.toUpperCase() + '] ' + group.component + (count > 1 ? ' ×' + count : '')
        + ' | ' + group.suggestion + ' ' + example.issue.slice(0, 140)
        + (example.figmaId ? ' [' + example.figmaId + ']' : ''));
    }
    lines.push('');
  }
  const evidence = new Map(report.visual?.layerEvidence?.map(area => [area.id, area]));
  const matches = new Map([...(report.layerMatching?.matches ?? []), ...(report.layerMatching?.combinedText ?? [])]
    .map(m => [m.figmaId, m]));
  let skipped = 0;
  const printedGrids = new Set<string>();
  for (const f of report.findings) {
    if (!allFindings && f.known && f.category !== 'visual') continue;
    if (!allFindings && f.grid) {
      const { id, columns, rows } = f.grid;
      if (!printedGrids.has(id)) {
        printedGrids.add(id);
        const count = report.findings.filter(item => item.grid?.id === id && !item.known).length;
        lines.push('[FAIL] (grid) ' + columns + 'x' + rows + ' [' + id + '] outer frame differs ('
          + count + ' cell findings, internal dividers intact). Use --all-findings for details.');
      }
      continue;
    }
    if (!allFindings && f.level === 'FAIL' && (f.category === 'layer' || f.category === 'typography')) {
      const key = f.detail ?? f.category;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > 6) {
        skipped++;
        continue;
      }
    }
    const match = f.figmaId ? matches.get(f.figmaId) : undefined;
    const pixels = f.figmaId ? evidence.get(f.figmaId) : undefined;
    const details = [match?.confidence, pixels?.status].filter(Boolean).join(', ');
    lines.push(`[${f.level}${f.known ? ' known' : ''}] (${f.category}) ${f.message}` + (details ? ' [' + details + ']' : ''));
  }
  if (skipped) lines.push('See verify-report.json or use --all-findings for ' + skipped + ' additional failures.');
  return lines.join('\n');
}
