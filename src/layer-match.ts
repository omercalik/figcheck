import type { BoxRect, ContractLayer, LayerKind } from './contract.ts';
import { measureGroups, findCommonShifts, type MeasuredGroup, type CommonShift } from './group-analysis.ts';

export interface DomElementSample {
  domIndex: number;
  ordinal?: number;
  parentDomIndex?: number;
  selector: string;
  tag: string;
  kind: LayerKind;
  box: BoxRect;
  textBox?: BoxRect;
  inlineText?: string;
  accessibleName?: string;
  figmaId?: string;
  figmaName?: string;
  text?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  actualFonts?: string[];
  lineHeight?: number;
  letterSpacing?: number;
  opacity?: number;
  hasMediaContent?: boolean;
  mediaColor?: string;
  colorHex?: string;
  clipped?: boolean;
  bgHex?: string;
  borderHex?: string;
  borderWidth?: number;
  radii?: number[];
  padding?: number[];
  rowGap?: number;
  columnGap?: number;
  display?: string;
  flexDirection?: string;
  hasBoxVisual?: boolean;
}

export interface ExplicitLayerBinding {
  key: string;
  selector: string;
  domIndex?: number;
  error?: string;
}

export type LayerMatchMethod =
  | 'root'
  | 'layer-map'
  | 'attribute'
  | 'text-geometry'
  | 'container-structure'
  | 'media-geometry';

export type MatchConfidence = 'high' | 'medium' | 'low';

export interface LayerMatchEntry {
  figmaId: string;
  figmaName: string;
  figmaPath: string;
  kind: LayerKind;
  method: LayerMatchMethod;
  score: number;
  confidence: MatchConfidence;
  confidenceReason: string;
  iou: number;
  domIndex: number;
  domSelector: string;
  styleSource?: { domIndex: number; selector: string; wrapperIssues: string[] };
  textIssue?: string;
  styleIssues?: string[];
  domTag: string;
  figmaBox?: BoxRect;
  domBox: BoxRect;
  deltas?: { dx: number; dy: number; dw: number; dh: number };
  text?: string;
  issues: string[];
}

export interface UnmatchedFigmaLayer {
  figmaId: string;
  figmaName: string;
  figmaPath: string;
  kind: LayerKind;
  figmaBox?: BoxRect;
  text?: string;
}

export interface LayerMatchReport {
  summary: {
    totalFigmaLayers: number;
    matched: number;
    unmatchedFigma: number;
    coveragePercent: number;
    combined: number;
    inferred: number;
    confidence: Record<MatchConfidence, number>;
    conformancePercent: number;
    mismatchedLayers: number;
    measuredGroups: number;
    groupsWithDrift: number;
    inheritedPositions: number;
    byKind: Record<LayerKind, { matched: number; total: number }>;
  };
  matches: LayerMatchEntry[];
  combinedText: Array<LayerMatchEntry & { parentId: string }>;
  unmatchedFigma: UnmatchedFigmaLayer[];
  measuredGroups: MeasuredGroup[];
  commonShifts: CommonShift[];
}

export interface LayerMatchResult {
  report: LayerMatchReport;
  matchedTextPairs: Array<{ figma: ContractLayer; dom: DomElementSample; match: LayerMatchEntry }>;
  unmatchedTextLayers: ContractLayer[];
  bindingErrors: string[];
}

export interface LayerMatchOptions {
  viewport: { width: number; height: number };
  explicitBindings?: ExplicitLayerBinding[];
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const m = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
}

export function hexColorDistance(hexA: string, hexB: string): number {
  const a = parseHexRgb(hexA);
  const b = parseHexRgb(hexB);
  if (!a || !b) return 999;
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

export function boxIoU(a: BoxRect, b: BoxRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, x2 - x1);
  const ih = Math.max(0, y2 - y1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

function boxSizeSimilarity(a: BoxRect, b: BoxRect): number {
  const wr = Math.min(a.w, b.w) / Math.max(a.w, b.w, 1);
  const hr = Math.min(a.h, b.h) / Math.max(a.h, b.h, 1);
  return Math.sqrt(wr * hr);
}

function minAxisRatio(a: BoxRect, b: BoxRect): number {
  const wr = Math.min(a.w, b.w) / Math.max(a.w, b.w, 1);
  const hr = Math.min(a.h, b.h) / Math.max(a.h, b.h, 1);
  return Math.min(wr, hr);
}

function centerDistance(a: BoxRect, b: BoxRect): number {
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2;
  const bcy = b.y + b.h / 2;
  return Math.hypot(acx - bcx, acy - bcy);
}

function boxDeltas(figma: BoxRect, dom: BoxRect): { dx: number; dy: number; dw: number; dh: number } {
  return {
    dx: Math.round(dom.x - figma.x),
    dy: Math.round(dom.y - figma.y),
    dw: Math.round(dom.w - figma.w),
    dh: Math.round(dom.h - figma.h),
  };
}

function clampRadius(radius: number, box: BoxRect): number {
  return Math.min(radius, Math.min(box.w, box.h) / 2);
}

function signed(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}

function isDomDescendant(
  childIndex: number,
  ancestorIndex: number,
  parentByDomIndex: Map<number, number | undefined>,
): boolean {
  let cur = parentByDomIndex.get(childIndex);
  let guard = 0;
  while (cur !== undefined && guard++ < 128) {
    if (cur === ancestorIndex) return true;
    cur = parentByDomIndex.get(cur);
  }
  return false;
}

function domRectForKind(dom: DomElementSample, kind: LayerKind): BoxRect {
  return kind === 'text' && dom.textBox ? dom.textBox : dom.box;
}

function nestedStyleSource(
  layer: ContractLayer,
  wrapper: DomElementSample,
  children: Map<number, DomElementSample[]>,
  owners: Map<number, ContractLayer>,
): DomElementSample | undefined {
  if (layer.kind !== 'container' || wrapper.kind !== 'container') return;
  const { x, y, w, h } = wrapper.box;
  let current = wrapper;
  let opacity = wrapper.opacity ?? 1;
  while (!current.bgHex && !current.borderWidth && !current.radii?.some(r => r > 0)) {
    if (current.padding?.some(p => p > 0) || current.text) return;
    const direct = children.get(current.domIndex) ?? [];
    // A single flex item has no inter-item gap. A grid can still have empty tracks.
    if ((current.rowGap || current.columnGap) && !(direct.length === 1 && current.display?.includes('flex'))) return;
    const aligned = direct.filter(({ box }) =>
      Math.abs(box.x - x) <= 1 && Math.abs(box.y - y) <= 1
      && Math.abs(box.x + box.w - x - w) <= 1 && Math.abs(box.y + box.h - y - h) <= 1);
    const child = aligned[0];
    if (!child || aligned.length !== 1 || child.kind === 'media') return;
    const owner = owners.get(child.domIndex);
    if (owner && (owner.kind !== 'text' || owner.parentId !== layer.id)) return;
    if (!owner && (child.figmaId || child.figmaName)) return;
    opacity *= child.opacity ?? 1;
    current = child;
  }
  if (current === wrapper) return;
  if (!owners.has(current.domIndex) && !['button', 'select', 'input', 'textarea'].includes(current.tag)
    && !current.text && !current.inlineText) return;
  return { ...current, box: wrapper.box, opacity };
}

export function checkTextStyleIssues(
  expected: Pick<ContractLayer, 'fontFamily' | 'fontSize' | 'fontWeight' | 'lineHeight' | 'letterSpacing' | 'color'>,
  actual: Pick<DomElementSample, 'fontFamily' | 'actualFonts' | 'fontSize' | 'fontWeight' | 'lineHeight' | 'letterSpacing' | 'colorHex'>,
): string[] {
  const issues: string[] = [];
  const families = actual.actualFonts?.length ? actual.actualFonts : [actual.fontFamily ?? 'unknown'];
  if (expected.fontFamily && !families.some(name => name.toLowerCase() === expected.fontFamily?.toLowerCase())) {
    issues.push(`font-family ${families.join(', ')} (Figma: ${expected.fontFamily})`);
  }
  if (expected.fontSize !== undefined && actual.fontSize !== undefined && Math.abs(actual.fontSize - expected.fontSize) > 0.5) {
    issues.push(`font-size ${actual.fontSize}px (Figma: ${expected.fontSize}px)`);
  }
  if (expected.fontWeight !== undefined && actual.fontWeight !== undefined && actual.fontWeight !== expected.fontWeight) {
    issues.push(`font-weight ${actual.fontWeight} (Figma: ${expected.fontWeight})`);
  }
  if (expected.lineHeight !== undefined && actual.lineHeight !== undefined && Math.abs(actual.lineHeight - expected.lineHeight) > 1) {
    issues.push('line-height ' + actual.lineHeight + 'px (Figma: ' + expected.lineHeight + 'px)');
  }
  if (expected.letterSpacing !== undefined && actual.letterSpacing !== undefined
    && Math.abs(actual.letterSpacing - expected.letterSpacing) > 0.1) {
    issues.push('letter-spacing ' + actual.letterSpacing + 'px (Figma: ' + expected.letterSpacing + 'px)');
  }
  if (expected.color && hexColorDistance(expected.color, actual.colorHex ?? '') > 20) {
    issues.push(`color ${actual.colorHex ?? 'none'} (Figma: ${expected.color})`);
  }
  return issues;
}

function inspectMatchedPair(
  figma: ContractLayer,
  dom: DomElementSample,
  method: LayerMatchMethod,
): string[] {
  const issues: string[] = [];
  const explicit = method === 'layer-map' || method === 'attribute';
  const geoTol = explicit ? 2 : 4;
  const textGeoTol = explicit ? 4 : 10;
  const spaceTol = explicit ? 1 : 2;
  const colorTol = 20;
  const actualBox = domRectForKind(dom, figma.kind);

  if (figma.box && figma.kind !== 'root') {
    const d = boxDeltas(figma.box, actualBox);
    const posTol = figma.kind === 'text' ? textGeoTol : geoTol;
    // A Figma text box can be wider than its glyphs. Compare the edge or center that the alignment fixes.
    const anchor = figma.align === 'center' ? 0.5 : figma.align === 'right' ? 1 : 0;
    const dx = d.dx + d.dw * anchor;
    if (Math.abs(dx) > posTol || Math.abs(d.dy) > posTol) {
      const side = figma.align ? figma.align + ' ' : '';
      issues.push(`pos (${signed(dx)}, ${signed(d.dy)})px (DOM ${side}${actualBox.x + actualBox.w * anchor},${actualBox.y} vs Figma ${side}${figma.box.x + figma.box.w * anchor},${figma.box.y})`);
    }
    if (figma.kind !== 'text' && (Math.abs(d.dw) > geoTol || Math.abs(d.dh) > geoTol)) {
      issues.push(`size ${actualBox.w}x${actualBox.h} (Figma: ${figma.box.w}x${figma.box.h})`);
    }
  }

  if (figma.opacity !== undefined && dom.opacity !== undefined && Math.abs(figma.opacity - dom.opacity) > 0.01) {
    issues.push('opacity ' + dom.opacity + ' (Figma: ' + figma.opacity + ')');
  }
  if (figma.kind === 'media') {
    if (dom.hasMediaContent === false) issues.push('empty media or icon control');
    if (dom.mediaColor && figma.color && hexColorDistance(dom.mediaColor, figma.color) > colorTol) {
      issues.push('media color ' + dom.mediaColor + ' (Figma: ' + figma.color + ')');
    }
  }
  if (figma.kind === 'container' || figma.kind === 'root') {
    if (figma.bg) {
      if (!dom.bgHex) {
        issues.push(`bg transparent (Figma: ${figma.bg})`);
      } else if (hexColorDistance(figma.bg, dom.bgHex) > colorTol) {
        issues.push(`bg ${dom.bgHex} (Figma: ${figma.bg})`);
      }
    }

    if (figma.borderColor) {
      if (!dom.borderHex || !dom.borderWidth || dom.borderWidth <= 0) {
        issues.push(`border none (Figma: ${figma.borderWidth ?? 1}px ${figma.borderColor})`);
      } else if (hexColorDistance(figma.borderColor, dom.borderHex) > colorTol) {
        issues.push(`border ${dom.borderHex} (Figma: ${figma.borderColor})`);
      }
    }

    if (figma.borderWidth !== undefined && (dom.borderWidth || !figma.borderColor)
      && Math.abs((dom.borderWidth ?? 0) - figma.borderWidth) > 0.1) {
      issues.push('border-width ' + (dom.borderWidth ?? 0) + 'px (Figma: ' + figma.borderWidth + 'px)');
    }
    if (figma.kind === 'root') return issues;
    if (figma.radius !== undefined && figma.radius > 0 && dom.radii && dom.radii.length === 4) {
      const expected = clampRadius(figma.radius, figma.box ?? dom.box);
      const actuals = dom.radii.map((r) => clampRadius(r, dom.box));
      const maxDelta = Math.max(...actuals.map((r) => Math.abs(r - expected)));
      if (maxDelta > spaceTol) {
        const rounded = actuals.map((r) => Math.round(r));
        const uniform = rounded.every((r) => r === rounded[0]);
        issues.push(`radius ${uniform ? `${rounded[0]}px` : rounded.join('/') + 'px'} (Figma: ${Math.round(expected)}px)`);
      }
    }

    if (figma.padding && figma.padding.length === 4 && dom.padding && dom.padding.length === 4) {
      const diffs = figma.padding.map((expected, i) => Math.abs((dom.padding?.[i] ?? 0) - expected));
      if (Math.max(...diffs) > spaceTol) {
        issues.push(`padding ${dom.padding.map((v) => Math.round(v)).join('/')}px (Figma: ${figma.padding.join('/')}px)`);
      }
    }

    if (figma.gap !== undefined && figma.gap >= 0 && dom.display && (dom.display.includes('flex') || dom.display.includes('grid'))) {
      const actualGap = figma.vertical ? (dom.rowGap ?? 0) : (dom.columnGap ?? 0);
      if (Math.abs(actualGap - figma.gap) > spaceTol) {
        issues.push(`gap ${Math.round(actualGap)}px (Figma: ${figma.gap}px)`);
      }
    }
  }

  return issues;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

interface Candidate {
  figma: ContractLayer;
  dom: DomElementSample;
  score: number;
}

// A high absolute score can hide a tie on either side of a one-to-one match.
function competingCandidates(candidates: Candidate[]) {
  const best = new Map<string | number, { first: number; second: number }>();
  for (const { figma, dom, score } of candidates) {
    for (const key of [figma.id, dom.domIndex]) {
      const pair = best.get(key) ?? { first: -Infinity, second: -Infinity };
      if (score > pair.first) {
        pair.second = pair.first;
        pair.first = score;
      } else if (score > pair.second) pair.second = score;
      best.set(key, pair);
    }
  }
  return ({ figma, dom, score }: Candidate) => [figma.id, dom.domIndex].some(key => {
    const pair = best.get(key);
    return pair && (pair.first > score || pair.second >= score - 0.03);
  });
}

function confidenceFor(
  method: LayerMatchMethod, score: number, iou: number, competed: boolean, explicitId: boolean,
): Pick<LayerMatchEntry, 'confidence' | 'confidenceReason'> {
  if (method === 'root' || method === 'layer-map' || (method === 'attribute' && explicitId)) {
    return { confidence: 'high', confidenceReason: 'Selected root or explicit binding' };
  }
  if (competed) return { confidence: 'low', confidenceReason: 'Another candidate scored similarly or higher' };
  if (method === 'attribute') return { confidence: 'medium', confidenceReason: 'Matched by layer name' };
  if (score < 0.65 || iou < 0.2) return { confidence: 'low', confidenceReason: 'Weak score or little overlap' };
  if (method !== 'media-geometry' && score >= 0.9 && iou >= 0.8) {
    return { confidence: 'high', confidenceReason: 'Strong score and overlap' };
  }
  return { confidence: 'medium', confidenceReason: method === 'media-geometry'
    ? 'Geometry alone cannot identify artwork' : 'Inferred from text, structure or geometry' };
}

export function matchFigmaLayersToDom(
  layers: ContractLayer[],
  elements: DomElementSample[],
  options: LayerMatchOptions,
): LayerMatchResult {
  const figmaById = new Map<string, ContractLayer>();
  const domByIndex = new Map<number, DomElementSample>();
  const parentByDomIndex = new Map<number, number | undefined>();

  for (const layer of layers) figmaById.set(layer.id, layer);
  for (const el of elements) {
    domByIndex.set(el.domIndex, el);
    parentByDomIndex.set(el.domIndex, el.parentDomIndex);
  }

  const matchedByFigmaId = new Map<string, { dom: DomElementSample; match: LayerMatchEntry }>();
  const owners = new Map<number, ContractLayer>();
  const combined = new Map<number, string>();
  const bindingErrors: string[] = [];

  function available(dom: DomElementSample, layer: ContractLayer): boolean {
    const owner = owners.get(dom.domIndex);
    if (!owner) return true;
    if (combined.has(dom.domIndex) || !(dom.text || dom.inlineText)) return false;
    const text = owner.kind === 'text' ? owner : layer;
    const box = owner.kind === 'text' ? layer : owner;
    return text.kind === 'text' && text.parentId === box.id && (box.kind === 'container' || box.kind === 'root');
  }

  function textSample(dom: DomElementSample, expected: string | undefined): DomElementSample {
    if (!dom.inlineText || dom.inlineText.toLowerCase() !== expected?.toLowerCase()) return dom;
    return { ...dom, text: dom.inlineText, textBox: dom.box };
  }

  const lockMatch = (
    figma: ContractLayer,
    dom: DomElementSample,
    method: LayerMatchMethod,
    score: number,
    competed = false,
  ): void => {
    if (figma.kind === 'text') dom = textSample(dom, figma.text);
    const owner = owners.get(dom.domIndex);
    if (owner) combined.set(dom.domIndex, owner.kind === 'text' ? owner.id : figma.id);
    if (!owner || figma.kind !== 'text') owners.set(dom.domIndex, figma);

    const actualBox = domRectForKind(dom, figma.kind);
    const iou = figma.box ? Number(boxIoU(figma.box, actualBox).toFixed(3)) : 0;
    const deltas = figma.box ? boxDeltas(figma.box, actualBox) : undefined;
    const issues = inspectMatchedPair(figma, dom, method);

    const styleIssues = figma.kind === 'text' ? checkTextStyleIssues(figma, dom) : [];
    const textIssue = figma.kind === 'text' && (method === 'attribute' || method === 'layer-map')
      && figma.text?.replace(/\s+/g, ' ').trim() !== dom.text
      ? `Expected "${figma.text}", found "${dom.text ?? ''}"` : undefined;
    if (textIssue) issues.push(textIssue);
    issues.push(...styleIssues);

    const entry: LayerMatchEntry = {
      domIndex: dom.domIndex,
      ...(styleIssues.length ? { styleIssues } : {}),
      ...(textIssue ? { textIssue } : {}),
      figmaId: figma.id,
      figmaName: figma.name,
      figmaPath: figma.path,
      kind: figma.kind,
      method,
      score: Number(score.toFixed(3)),
      ...confidenceFor(method, score, iou, competed, dom.figmaId === figma.id),
      iou,
      domSelector: dom.selector,
      domTag: dom.tag,
      ...(figma.box ? { figmaBox: figma.box } : {}),
      domBox: actualBox,
      ...(deltas ? { deltas } : {}),
      ...(figma.text ? { text: figma.text } : {}),
      issues,
    };
    matchedByFigmaId.set(figma.id, { dom, match: entry });
  };

  // Pass 1a: Root 1-to-1 lock
  const rootLayer = layers.find((l) => l.kind === 'root');
  const rootDom = elements.find((e) => e.kind === 'root');
  if (rootLayer && rootDom) {
    lockMatch(rootLayer, rootDom, 'root', 1);
  }

  // Pass 1b: Explicit --layer-map bindings
  for (const binding of options.explicitBindings ?? []) {
    if (binding.error) {
      bindingErrors.push(`Layer map "${binding.key}" -> "${binding.selector}": ${binding.error}`);
      continue;
    }
    const byId = figmaById.get(binding.key);
    const candidates = byId ? [byId] : layers.filter(l => l.path === binding.key || l.name === binding.key);
    if (candidates.length > 1) {
      bindingErrors.push('Ambiguous layer map key "' + binding.key + '". Use the layer ID.');
      continue;
    }
    const targetLayer = candidates[0];
    if (!targetLayer) {
      bindingErrors.push(`Layer map "${binding.key}": no matching Figma layer found in contract`);
      continue;
    }
    const targetDom = binding.domIndex !== undefined ? domByIndex.get(binding.domIndex) : undefined;
    if (!targetDom) {
      bindingErrors.push(`Layer map "${binding.key}" -> "${binding.selector}": resolved element is outside target root`);
      continue;
    }
    const existing = matchedByFigmaId.get(targetLayer.id);
    if (existing) {
      if (existing.dom.domIndex !== targetDom.domIndex) bindingErrors.push('Layer already bound: ' + binding.key);
      continue;
    }
    if (!available(targetDom, targetLayer)) {
      bindingErrors.push(`Layer map "${binding.key}" -> "${binding.selector}": DOM element already bound to another layer`);
      continue;
    }
    lockMatch(targetLayer, targetDom, 'layer-map', 1);
  }

  // Pass 1c: Explicit DOM attributes data-figma-id and data-figma-name
  for (const el of elements) {
    if (!el.figmaId) continue;
    const layer = figmaById.get(el.figmaId);
    if (!layer) continue;
    const bound = matchedByFigmaId.get(layer.id);
    if (bound && bound.dom.domIndex !== el.domIndex) {
      bindingErrors.push('Conflicting data-figma-id for ' + el.figmaId + '. Bind one visible element per layer.');
    } else if (!bound && available(el, layer)) {
      lockMatch(layer, el, 'attribute', 1);
    }
  }
  const nameAttrCandidates: Candidate[] = [];
  for (const el of elements) {
    if (!el.figmaName) continue;
    const target = el.figmaName.toLowerCase();
    for (const layer of layers) {
      if (matchedByFigmaId.has(layer.id) || !available(el, layer)) continue;
      if (layer.name.toLowerCase() !== target) continue;
      const iou = layer.box ? boxIoU(layer.box, el.box) : 0.5;
      nameAttrCandidates.push({ figma: layer, dom: el, score: 0.9 + iou * 0.1 });
    }
  }
  nameAttrCandidates.sort((a, b) => b.score - a.score);
  const competingName = competingCandidates(nameAttrCandidates);
  for (const c of nameAttrCandidates) {
    if (matchedByFigmaId.has(c.figma.id) || !available(c.dom, c.figma)) continue;
    lockMatch(c.figma, c.dom, 'attribute', c.score, competingName(c));
  }

  // Pass 2: Static text layers <-> DOM text elements (1-to-1, position + style + case)
  const textLayers = layers.filter((l) => l.kind === 'text' && !matchedByFigmaId.has(l.id) && l.text);
  const spellings = new Map<string, Set<string>>();
  for (const l of textLayers) {
    if (!l.text) continue;
    const lower = l.text.toLowerCase();
    const set = spellings.get(lower) ?? new Set<string>();
    set.add(l.text);
    spellings.set(lower, set);
  }
  const keyFor = (text: string): string => {
    const lower = text.toLowerCase();
    return spellings.get(lower)?.size === 1 ? lower : text;
  };

  const domTextsByKey = new Map<string, DomElementSample[]>();
  for (const el of elements) {
    for (const label of new Set([el.text, el.inlineText])) {
      if (!label) continue;
      const k = keyFor(label);
      const list = domTextsByKey.get(k) ?? [];
      list.push(textSample(el, label));
      domTextsByKey.set(k, list);
    }
  }

  // Repeated units should follow their sibling labels when rows move.
  const siblingLabels = new Map<string, Set<string>>();
  for (const layer of textLayers) {
    if (!layer.parentId || !layer.text) continue;
    const labels = siblingLabels.get(layer.parentId) ?? new Set<string>();
    labels.add(keyFor(layer.text));
    siblingLabels.set(layer.parentId, labels);
  }
  const domLabels = new Map<number, Set<string>>();
  for (const el of elements) {
    if (el.parentDomIndex === undefined || !el.text) continue;
    const labels = domLabels.get(el.parentDomIndex) ?? new Set<string>();
    labels.add(keyFor(el.text));
    domLabels.set(el.parentDomIndex, labels);
  }

  const viewportDiag = Math.hypot(options.viewport.width, options.viewport.height) || 1;
  const textCandidates: Array<Candidate & { cost: number; exact: boolean }> = [];
  for (const fl of textLayers) {
    if (!fl.text) continue;
    const bucket = domTextsByKey.get(keyFor(fl.text)) ?? [];
    for (const de of bucket) {
      const styleCost =
        Math.abs((de.fontSize ?? 0) - (fl.fontSize ?? 0))
        + Math.abs((de.fontWeight ?? 400) - (fl.fontWeight ?? 400)) / 100
        + ((de.fontFamily ?? '').toLowerCase() === (fl.fontFamily ?? '').toLowerCase() ? 0 : 8)
        + (fl.color && de.colorHex ? hexColorDistance(fl.color, de.colorHex) / 25 : 0)
        + (de.text === fl.text ? 0 : 0.5);

      let spatialCost = 0;
      const deBox = domRectForKind(de, 'text');
      if (fl.box) {
        const dist = centerDistance(fl.box, deBox);
        const iou = boxIoU(fl.box, deBox);
        spatialCost = (dist / viewportDiag) * 40 + (1 - iou) * 4;
      }

      const siblings = fl.parentId ? siblingLabels.get(fl.parentId) : undefined;
      const actual = de.parentDomIndex !== undefined ? domLabels.get(de.parentDomIndex) : undefined;
      const siblingCost = siblings && actual && siblings.size > 1 && actual.size > 1
        ? (1 - jaccard(siblings, actual)) * 10 : 0;
      const cost = spatialCost + styleCost + siblingCost;
      const exact = siblingCost === 0 && styleCost === 0 && de.text === fl.text && (!fl.box || centerDistance(fl.box, deBox) <= 24);
      textCandidates.push({ figma: fl, dom: de, cost, exact, score: Math.max(0, Math.min(1, 1 - cost / 30)) });
    }
  }

  textCandidates.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    return a.cost - b.cost;
  });

  const competingText = competingCandidates(textCandidates);
  for (const pair of textCandidates) {
    if (matchedByFigmaId.has(pair.figma.id) || !available(pair.dom, pair.figma)) continue;
    lockMatch(pair.figma, pair.dom, 'text-geometry', pair.score, competingText(pair));
  }

  // Build text-anchor maps for container matching using Pass 2's 1-to-1 text matches.
  const figmaDescendantTexts = new Map<string, Set<string>>();
  const domDescendantTexts = new Map<number, Set<string>>();
  for (const [figmaId, matched] of matchedByFigmaId) {
    const fl = figmaById.get(figmaId);
    if (!fl || fl.kind !== 'text') continue;

    let curFigmaParent = fl.parentId;
    let fGuard = 0;
    while (curFigmaParent && fGuard++ < 64) {
      const set = figmaDescendantTexts.get(curFigmaParent) ?? new Set<string>();
      set.add(figmaId);
      figmaDescendantTexts.set(curFigmaParent, set);
      curFigmaParent = figmaById.get(curFigmaParent)?.parentId;
    }

    let curDom: number | undefined = matched.dom.domIndex;
    let dGuard = 0;
    while (curDom !== undefined && dGuard++ < 128) {
      const set = domDescendantTexts.get(curDom) ?? new Set<string>();
      set.add(figmaId);
      domDescendantTexts.set(curDom, set);
      curDom = parentByDomIndex.get(curDom);
    }
  }

  // Compute single short label for DOM boxes (direct text or sole descendant text) for crisp control matching.
  const domDirectOrSingleLabel = new Map<number, string>();
  const domDescendantAllTexts = new Map<number, string[]>();
  for (const el of elements) {
    if (!el.text) continue;
    let cur: number | undefined = el.domIndex;
    let guard = 0;
    while (cur !== undefined && guard++ < 128) {
      const list = domDescendantAllTexts.get(cur) ?? [];
      if (list.length < 3) list.push(el.text);
      domDescendantAllTexts.set(cur, list);
      cur = parentByDomIndex.get(cur);
    }
  }
  for (const el of elements) {
    const list = domDescendantAllTexts.get(el.domIndex);
    if (list && list.length === 1 && list[0] && list[0].length <= 32) {
      domDirectOrSingleLabel.set(el.domIndex, list[0].toLowerCase());
    }
  }

  // Compare candidates in the nearest matched ancestor's coordinate system.
  // Keep original boxes for all reported deltas, even when the whole panel shifted.
  function localContext(layer: ContractLayer, box: BoxRect) {
    let parentId = layer.parentId;
    while (parentId) {
      const parent = figmaById.get(parentId);
      const dom = matchedByFigmaId.get(parentId)?.dom;
      if (parent?.box && dom && parent.kind !== 'root') {
        const base = parent.box;
        const project = (offset: number, size: number, from: number, to: number) =>
          offset + (to - from) * ((offset + size / 2) / Math.max(1, from));
        return {
          dom,
          box: {
            ...box,
            x: dom.box.x + project(box.x - base.x, box.w, base.w, dom.box.w),
            y: dom.box.y + project(box.y - base.y, box.h, base.h, dom.box.h),
          },
        };
      }
      parentId = parent?.parentId;
    }
    return undefined;
  }

  // Pass 3: Container layers <-> DOM container elements (1-to-1, top-down by Figma depth)
  const containerLayers = layers
    .filter((l) => l.kind === 'container' && !matchedByFigmaId.has(l.id) && l.box)
    .sort((a, b) => a.depth - b.depth);

  const domBoxCandidates = elements.filter(
    (e) => e.kind === 'container' || (e.kind === 'text' && e.hasBoxVisual),
  );

  const directChildren = new Map<string, ContractLayer[]>();
  const domChildren = new Map<number, DomElementSample[]>();
  for (const layer of layers) {
    if (!layer.parentId) continue;
    const list = directChildren.get(layer.parentId) ?? [];
    list.push(layer);
    directChildren.set(layer.parentId, list);
  }

  for (const el of elements) {
    if (el.parentDomIndex === undefined) continue;
    const list = domChildren.get(el.parentDomIndex) ?? [];
    list.push(el);
    domChildren.set(el.parentDomIndex, list);
  }

  const children = new Map<string, ContractLayer[]>();
  for (const layer of containerLayers) {
    if (!layer.parentId) continue;
    const siblings = children.get(layer.parentId) ?? [];
    siblings.push(layer);
    children.set(layer.parentId, siblings);
  }

  const depthBuckets = new Map<number, ContractLayer[]>();
  for (const c of containerLayers) {
    const list = depthBuckets.get(c.depth) ?? [];
    list.push(c);
    depthBuckets.set(c.depth, list);
  }

  for (const depth of [...depthBuckets.keys()].sort((a, b) => a - b)) {
    const levelLayers = depthBuckets.get(depth) ?? [];
    const scoredPairs: Array<Candidate & { iou: number; areaDiff: number }> = [];

    for (const fc of levelLayers) {
      if (!fc.box) continue;
      const context = localContext(fc, fc.box);
      const fBox = fc.box;
      const fTexts = figmaDescendantTexts.get(fc.id) ?? new Set<string>();
      const fLabel = fc.labelText?.toLowerCase();
      const fArea = fBox.w * fBox.h;
      const parts = directChildren.get(fc.id) ?? [];
      const mediaGroup = parts.length >= 2 && parts.every(child => child.kind === 'media');

      for (const dc of domBoxCandidates) {
        if (!available(dc, fc)) continue;
        if (mediaGroup && (dc.kind !== 'container' || dc.tag === 'button' || (domChildren.get(dc.domIndex)?.length ?? 0) < 2)) continue;

        if (context && isDomDescendant(context.dom.domIndex, dc.domIndex, parentByDomIndex)) continue;

        const inside = context && isDomDescendant(dc.domIndex, context.dom.domIndex, parentByDomIndex);
        const adjacent = context && context.dom.parentDomIndex !== undefined
          && context.dom.parentDomIndex === dc.parentDomIndex;
        const target = inside || adjacent ? context.box : fBox;
        const iou = boxIoU(target, dc.box);
        const dTexts = domDescendantTexts.get(dc.domIndex) ?? new Set<string>();
        const textOverlap = jaccard(fTexts, dTexts);
        const childBoxes = children.get(fc.id) ?? [];
        const parentSample = dc.parentDomIndex === undefined ? undefined : domByIndex.get(dc.parentDomIndex);
        if (parentSample && inside && context.dom !== parentSample && boxIoU(parentSample.box, dc.box) > 0.99
          && available(parentSample, fc) && childBoxes.length) continue;
        if (childBoxes.length === 1 && !fc.bg && !fc.borderColor && !fc.radius) {
          const child = childBoxes[0];
          if (child?.box && boxIoU(fBox, child.box) > 0.99
            && child.borderColor && (dc.borderHex || parentSample?.borderHex)) continue;
        }
        if (fTexts.size && !textOverlap) continue;
        if (!fTexts.size && fc.staticTexts?.length && (dTexts.size || (children.has(fc.id) && !dc.hasBoxVisual))) continue;
        // A flattened grid has no DOM row. Reserve the tile carrying just one child's anchors.
        if (textOverlap < 1 && dTexts.size && childBoxes.length > 1 && childBoxes.some(child => {
          const anchors = figmaDescendantTexts.get(child.id);
          return child.box && anchors && jaccard(anchors, dTexts) === 1
            && boxSizeSimilarity(child.box, dc.box) > boxSizeSimilarity(fBox, dc.box) + 0.05;
        })) continue;
        const dLabel = domDirectOrSingleLabel.get(dc.domIndex);
        const sameSingleLabel = Boolean(fLabel && dLabel && fLabel === dLabel);
        const diffSingleLabel = Boolean(fLabel && dLabel && fLabel !== dLabel);
        if (diffSingleLabel && !fTexts.size && fc.staticTexts?.length && dc.text) continue;
        const dist = centerDistance(target, dc.box);
        const refDiag = Math.max(120, Math.hypot(fBox.w, fBox.h), Math.hypot(dc.box.w, dc.box.h));

        if (iou === 0 && textOverlap === 0 && !sameSingleLabel && dist > refDiag * 1.2) continue;

        // Styled text leaves (e.g. <button>Label</button>) only match containers that wrap them or tightly overlap.
        if (dc.kind === 'text' && iou < 0.4 && textOverlap < 0.5 && !sameSingleLabel) continue;

        const sizeSim = boxSizeSimilarity(fBox, dc.box);
        const axisRatio = minAxisRatio(fBox, dc.box);
        const alignedColumn = inside && fc.parentId === owners.get(context.dom.domIndex)?.id
          && fBox.h > 0 && fBox.w <= 36 && dc.kind === 'container'
          && Math.abs(target.x - dc.box.x) <= 4 && Math.abs(fBox.w - dc.box.w) <= 4
          && Math.abs(target.y + fBox.h - dc.box.y - dc.box.h) <= 12 && axisRatio >= 0.4;
        if (axisRatio < 0.55 && !sameSingleLabel && !alignedColumn) continue;

        const distScore = Math.max(0, 1 - dist / refDiag);

        let visualEarned = 0;
        let visualPossible = 0;
        if (fc.bg) {
          visualPossible += 0.5;
          if (dc.bgHex) {
            const cd = hexColorDistance(fc.bg, dc.bgHex);
            visualEarned += cd <= 30 ? 0.5 : 0.15;
          }
        }
        if (fc.borderColor) {
          visualPossible += 0.25;
          if (dc.borderHex) {
            const cd = hexColorDistance(fc.borderColor, dc.borderHex);
            visualEarned += cd <= 30 ? 0.25 : 0.08;
          }
        }
        if (fc.radius !== undefined && fc.radius > 0) {
          visualPossible += 0.25;
          if (dc.radii && dc.radii.some((r) => r > 0)) {
            const expected = clampRadius(fc.radius, fBox);
            const avg = dc.radii.reduce((sum, r) => sum + clampRadius(r, dc.box), 0) / dc.radii.length;
            visualEarned += Math.abs(avg - expected) <= 4 ? 0.25 : 0.1;
          }
        }
        const visualScore = visualPossible > 0 ? visualEarned / visualPossible : (dc.hasBoxVisual ? 0.5 : 0.4);

        const hierarchyBonus = inside ? (dc.parentDomIndex === context.dom.domIndex ? 0.10 : 0.08) : 0;
        const labelAdjust = sameSingleLabel ? 0.24 : (diffSingleLabel ? -0.25 : 0);

        const hasTextContext = fTexts.size > 0 || dTexts.size > 0;
        const rawScore = (hasTextContext
          ? 0.40 * iou + 0.15 * sizeSim + 0.10 * distScore + 0.25 * textOverlap + 0.10 * visualScore
          : 0.48 * iou + 0.20 * sizeSim + 0.14 * distScore + 0.18 * visualScore) + hierarchyBonus + labelAdjust;

        const styledAnchor = textOverlap === 1 && fc.bg && fc.borderColor && visualScore === 1 && inside;
        const score = Math.max(0, Math.min(1, rawScore + (styledAnchor ? 0.15 : 0)));
        const anchored = textOverlap === 1 && inside && axisRatio >= 0.55 && dist <= refDiag * 0.5;
        const acceptable = anchored || alignedColumn || (score >= 0.52 && (
          iou >= 0.35
          || (textOverlap >= 0.65 && axisRatio >= 0.5)
          || (sameSingleLabel && dist <= 96 && axisRatio >= 0.55)
        ));
        if (!acceptable) continue;

        scoredPairs.push({
          figma: fc,
          dom: dc,
          score: anchored ? Math.max(score, 0.7) : score,
          iou,
          areaDiff: Math.abs(dc.box.w * dc.box.h - fArea),
        });
      }
    }

    scoredPairs.sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.005) return b.score - a.score;
      if (Math.abs(b.iou - a.iou) > 0.005) return b.iou - a.iou;
      return a.areaDiff - b.areaDiff;
    });

    const competingContainer = competingCandidates(scoredPairs);
    for (const pair of scoredPairs) {
      if (matchedByFigmaId.has(pair.figma.id) || !available(pair.dom, pair.figma)) continue;
      lockMatch(pair.figma, pair.dom, 'container-structure', pair.score, competingContainer(pair));
    }
  }

  // Pass 4: Media layers (icons / graphics) <-> DOM media or icon-button/glyph elements
  const mediaLayers = layers.filter((l) => l.kind === 'media' && !matchedByFigmaId.has(l.id) && l.box);
  const domMediaCandidates = elements.filter((e) => {
    if (owners.has(e.domIndex)) return false;
    if (e.kind === 'media') return true;
    const smallControl = e.box.w <= 48 && e.box.h <= 48;
    if (!smallControl) return false;
    const isSymbolOnly = Boolean(e.text && /^[^\p{L}\p{N}]{1,2}$/u.test(e.text));
    const isIconButton = e.tag === 'button' && (!e.text || isSymbolOnly);
    return isSymbolOnly || isIconButton;
  });
  const mediaPairs: Candidate[] = [];

  function labelRefersTo(label: string | undefined, name: string): boolean {
    if (!label || !name) return false;
    if (label === name || label.startsWith(name + ' ')) return true;
    return name.length >= 4 && (label.endsWith(' ' + name) || label.endsWith(' ' + name + 's'));
  }

  for (const fm of mediaLayers) {
    if (!fm.box) continue;
    const context = localContext(fm, fm.box);
    const fBox = context?.box ?? fm.box;
    const isSmallIcon = fBox.w <= 36 && fBox.h <= 36;
    const name = fm.name.toLowerCase();
    const directParent = context && fm.parentId && context.dom === matchedByFigmaId.get(fm.parentId)?.dom;

    for (const dm of domMediaCandidates) {
      if (dm.kind !== 'media' && !isSmallIcon) continue;
      // A missing panel cannot borrow a chart from a matched sibling.
      if (!directParent && context && !isSmallIcon) {
        let ancestor = dm.parentDomIndex;
        while (ancestor !== undefined && !owners.has(ancestor)) ancestor = parentByDomIndex.get(ancestor);
        if (ancestor !== undefined && ancestor !== context.dom.domIndex) continue;
      }
      if (context && !isDomDescendant(dm.domIndex, context.dom.domIndex, parentByDomIndex)) continue;
      const iou = boxIoU(fBox, dm.box);
      const accessibleName = dm.accessibleName?.toLowerCase();
      const named = labelRefersTo(accessibleName, name);
      if (accessibleName && !named && mediaLayers.some(other => other.parentId === fm.parentId
        && labelRefersTo(accessibleName, other.name.toLowerCase()))) continue;
      const sizeSim = boxSizeSimilarity(fBox, dm.box);
      const axisRatio = minAxisRatio(fBox, dm.box);
      // An SVG viewport can contain a much thinner clipped trace.
      const containedGraphic = context && !isSmallIcon && dm.kind === 'media'
        && fBox.w > 2 * fBox.h && Math.abs(dm.box.w - fBox.w) < fBox.w * 0.15
        && fBox.y >= dm.box.y - 2 && fBox.y + fBox.h <= dm.box.y + dm.box.h + 2
        && Math.abs(fBox.x - dm.box.x) < fBox.w * 0.15;
      if (containedGraphic) {
        mediaPairs.push({ figma: fm, dom: dm, score: 0.7 + 0.25 * iou });
        continue;
      }
      if (axisRatio < 0.45) continue;
      const dist = centerDistance(fBox, dm.box);
      const refDiag = Math.max(48, Math.hypot(fBox.w, fBox.h), Math.hypot(dm.box.w, dm.box.h));
      const distScore = Math.max(0, 1 - dist / refDiag);
      const hierarchyBonus = context ? 0.08 : 0;
      const onlyGlyph = context && directParent && isSmallIcon && dm.kind === 'text' && dm.tag !== 'button'
        && /caret|chevron|arrow/.test(name) && /^[▾▼⌄⌃▲▴›‹→←↑↓]$/u.test(dm.text ?? '')
        && dm.parentDomIndex === context.dom.domIndex
        && domMediaCandidates.filter(e => e.parentDomIndex === dm.parentDomIndex && e.kind === 'text').length === 1;
      if (context && named && axisRatio >= 0.65 && dist < Math.max(64, context.dom.box.w * 0.25)) {
        mediaPairs.push({ figma: fm, dom: dm, score: 0.96 + 0.04 * distScore });
        continue;
      }
      if (onlyGlyph && axisRatio >= 0.55 && dist < Math.max(48, context.dom.box.w * 0.15)) {
        mediaPairs.push({ figma: fm, dom: dm, score: 0.75 + 0.2 * distScore });
        continue;
      }
      const mediaKindBonus = dm.kind === 'media' ? 0.04 : 0;
      const score = Math.min(1, 0.55 * iou + 0.25 * sizeSim + 0.20 * distScore + hierarchyBonus + mediaKindBonus);
      if (score >= 0.50 && (iou >= 0.25 || (distScore >= 0.7 && axisRatio >= 0.55))) {
        mediaPairs.push({ figma: fm, dom: dm, score });
      }
    }
  }

  mediaPairs.sort((a, b) => b.score - a.score);
  const competingMedia = competingCandidates(mediaPairs);
  for (const pair of mediaPairs) {
    if (matchedByFigmaId.has(pair.figma.id) || !available(pair.dom, pair.figma)) continue;
    lockMatch(pair.figma, pair.dom, 'media-geometry', pair.score, competingMedia(pair));
  }

  // Resolve groups from already matched children, even if CSS stretches their wrapper.

  for (const group of [...containerLayers].reverse()) {
    if (matchedByFigmaId.has(group.id) || !group.box) continue;
    const kids = directChildren.get(group.id) ?? [];
    if (!kids.length) continue;
    const hits = kids.flatMap(child => matchedByFigmaId.get(child.id)?.dom ?? []);
    if (hits.length !== kids.length) continue;
    const first = hits[0];
    if (!first) continue;
    const candidates = [first, first.parentDomIndex === undefined ? undefined : domByIndex.get(first.parentDomIndex)];
    for (const candidate of candidates) {
      if (!candidate || !available(candidate, group)) continue;
      if (!hits.every(el => el.domIndex === candidate.domIndex || el.parentDomIndex === candidate.domIndex)) continue;
      const anchors = figmaDescendantTexts.get(group.id);
      if (!anchors?.size || jaccard(anchors, domDescendantTexts.get(candidate.domIndex) ?? new Set()) !== 1) continue;
      const scoped = group.parentId && matchedByFigmaId.get(group.parentId);
      if (scoped && candidate.parentDomIndex !== scoped.dom.domIndex) continue;
      if (hits.length === 1 && (!scoped || (group.directTexts?.length ?? 0) < 2)) continue;
      if (Math.abs(candidate.box.h - group.box.h) > group.box.h * 0.75) continue;
      lockMatch(group, candidate, 'container-structure', 0.85);
      break;
    }
  }

  // Numeric values can change. Require a unique format inside the matched parent.
  const format = (value: string) => value.replace(/\d+(?:[.,]\d+)?/g, '#').replace(/\s+/g, '');
  for (const layer of layers) {
    if (!layer.parentId || matchedByFigmaId.has(layer.id) || !layer.box) continue;
    const parent = matchedByFigmaId.get(layer.parentId)?.dom;
    if (!parent) continue;
    const siblings = (domChildren.get(parent.domIndex) ?? []).filter(el => available(el, layer));
    const parts = layer.kind === 'text' ? figmaById.get(layer.parentId)?.directTexts : layer.directTexts;
    if (parts?.length && parts.some(t => /\d/.test(t))) {
      const key = format(parts.join(' '));
      const scope = layer.kind === 'container' && /\p{L}/u.test(key)
        ? siblings.flatMap(el => [el, ...(domChildren.get(el.domIndex) ?? []).filter(child => available(child, layer))])
        : siblings;
      const peers = directChildren.get(layer.parentId) ?? [];
      const ambiguous = layer.kind === 'container' && peers.some(peer =>
        peer.id !== layer.id && peer.directTexts && format(peer.directTexts.join(' ')) === key && !matchedByFigmaId.has(peer.id));
      const candidates = ambiguous ? [] : scope.filter(el => el.text && format(el.inlineText ?? el.text) === key);
      if (candidates.length === 1 && candidates[0]) {
        const el = candidates[0];
        if (layer.kind === 'container' && !directChildren.get(layer.id)?.some(child => child.kind !== 'text')) {
          lockMatch(layer, el, 'container-structure', 0.8);
        } else if (layer.kind === 'text' && layer.text && parts.length === 2 && parts.includes(layer.text)
          && parts.some(part => /^[-+]?\d+(?:[.,]\d+)?$/.test(part))
          && !/\d/.test(layer.text) && el.text?.split(/\s+/).includes(layer.text)) {
          lockMatch(layer, el, 'text-geometry', 0.8);
        }
      }
    }
    if (layer.kind !== 'container' || matchedByFigmaId.has(layer.id)) continue;
    if (layer.bg && layer.borderColor && layer.radius && layer.staticTexts?.length) {
      const target = localContext(layer, layer.box)?.box ?? layer.box;
      const box = layer.box;
      const panels = siblings.filter(el => el.bgHex && el.borderHex && el.radii?.every(r => r === layer.radius)
        && Math.max(boxIoU(target, el.box), boxIoU(box, el.box)) >= 0.6);
      if (panels.length === 1 && panels[0]) lockMatch(layer, panels[0], 'container-structure', 0.75);
    }
  }

  // A single painted label can absorb a transparent design group with identical bounds.
  const flattenedLabels = new Set<string>();
  for (const group of containerLayers) {
    const found = matchedByFigmaId.get(group.id);
    if (!found || found.match.method !== 'container-structure' || found.match.confidence !== 'high') continue;
    const { dom, match } = found;
    const kids = directChildren.get(group.id);
    const child = kids?.[0];
    if (!group.box || !child?.box || kids?.length !== 1 || child.kind !== 'container'
      || matchedByFigmaId.has(child.id) || directChildren.has(child.id)) continue;
    if (group.bg || group.borderColor || group.borderWidth || group.radius || group.padding?.some(p => p !== 0)
      || (group.opacity ?? 1) !== 1 || group.directTexts?.length) continue;
    if (!child.bg || !child.labelText || child.labelText !== group.labelText
      || child.directTexts?.length !== 1 || child.directTexts[0] !== child.labelText) continue;
    if (dom.text !== child.labelText || dom.figmaId || dom.figmaName || combined.has(dom.domIndex)
      || domChildren.has(dom.domIndex) || dom.parentDomIndex === undefined) continue;
    if (boxIoU(group.box, child.box) !== 1 || !match.deltas
      || Object.values(match.deltas).some(d => Math.abs(d) > 1)) continue;
    const samePadding = child.padding?.some(p => p > 0) && child.padding.every((p, i) => p === dom.padding?.[i]);
    if (dom.bgHex !== child.bg && !samePadding) continue;

    matchedByFigmaId.delete(group.id);
    owners.delete(dom.domIndex);
    lockMatch(child, dom, 'container-structure', match.score);
    flattenedLabels.add(group.id);
  }

  // Resolve paint only after all bindings are known. The wrapper still owns geometry and descendants.
  for (const [id, { dom, match }] of matchedByFigmaId) {
    const layer = figmaById.get(id);
    if (!layer) continue;
    const source = nestedStyleSource(layer, dom, domChildren, owners);
    if (!source) continue;
    match.styleSource = { domIndex: source.domIndex, selector: source.selector, wrapperIssues: match.issues };
    match.issues = inspectMatchedPair(layer, source, match.method);
  }

  const measuredGroups = measureGroups(containerLayers, directChildren, matchedByFigmaId, parentByDomIndex, flattenedLabels);
  const measuredIds = new Set(measuredGroups.map(g => g.figmaId));
  const commonShifts = findCommonShifts(layers, matchedByFigmaId, parentByDomIndex);
  const matches: LayerMatchEntry[] = [];
  const combinedText: LayerMatchReport['combinedText'] = [];
  const unmatchedFigma: UnmatchedFigmaLayer[] = [];
  const matchedTextPairs: Array<{ figma: ContractLayer; dom: DomElementSample; match: LayerMatchEntry }> = [];
  const unmatchedTextLayers: ContractLayer[] = [];

  const byKind: Record<LayerKind, { matched: number; total: number }> = {
    root: { matched: 0, total: 0 },
    container: { matched: 0, total: 0 },
    text: { matched: 0, total: 0 },
    media: { matched: 0, total: 0 },
  };

  for (const layer of layers) {
    byKind[layer.kind].total++;
    const found = matchedByFigmaId.get(layer.id);
    if (found) {
      if (layer.parentId && combined.get(found.dom.domIndex) === layer.id) {
        combinedText.push({ ...found.match, parentId: layer.parentId });
      } else {
        byKind[layer.kind].matched++;
        matches.push(found.match);
      }
      if (layer.kind === 'text') {
        matchedTextPairs.push({ figma: layer, dom: found.dom, match: found.match });
      }
    } else if (!measuredIds.has(layer.id)) {
      unmatchedFigma.push({
        figmaId: layer.id,
        figmaName: layer.name,
        figmaPath: layer.path,
        kind: layer.kind,
        ...(layer.box ? { figmaBox: layer.box } : {}),
        ...(layer.text ? { text: layer.text } : {}),
      });
      if (layer.kind === 'text') {
        unmatchedTextLayers.push(layer);
      }
    }
  }

  const totalFigmaLayers = layers.length;
  const matched = matches.length;
  const checked = [...matches, ...combinedText];
  const confidence = { high: 0, medium: 0, low: 0 };
  for (const match of checked) confidence[match.confidence]++;
  const mismatchedLayers = checked.filter((m) => m.issues.length > 0).length;
  const coveragePercent = totalFigmaLayers > 0
    ? Number(((matched / totalFigmaLayers) * 100).toFixed(1))
    : 100;

  return {
    report: {
      summary: {
        totalFigmaLayers,
        matched,
        unmatchedFigma: unmatchedFigma.length,
        coveragePercent,
        combined: combinedText.length,
        confidence,
        inferred: matches.filter(m => m.method !== 'root' && m.method !== 'attribute' && m.method !== 'layer-map').length,
        conformancePercent: totalFigmaLayers
          ? Number((100 * (checked.length - mismatchedLayers) / totalFigmaLayers).toFixed(1)) : 100,
        mismatchedLayers,
        measuredGroups: measuredGroups.length,
        groupsWithDrift: measuredGroups.filter(g => g.issues.length > 0).length,
        inheritedPositions: commonShifts.reduce((sum, group) => sum + group.children.length, 0),
        byKind,
      },
      matches,
      combinedText,
      measuredGroups,
      commonShifts,
      unmatchedFigma,
    },
    matchedTextPairs,
    unmatchedTextLayers,
    bindingErrors,
  };
}
