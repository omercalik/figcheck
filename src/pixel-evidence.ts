import type { BoxRect, DesignContract } from './contract.ts';
import type { LayerMatchReport } from './layer-match.ts';
import type { CheckFinding } from './verify.ts';

export interface PixelTarget {
  id: string;
  box: BoxRect;
  borderColor?: string;
  symbolColor?: string;
  gridCell?: boolean;
  outline?: { box: BoxRect; color: string };
}

export interface PixelEvidence {
  id: string;
  box: BoxRect;
  status: 'identical' | 'below-threshold' | 'changed' | 'partial' | 'unavailable';
  totalPixels: number;
  diffPixels: number;
  differentRgba: number;
  maskedPixels: number;
  border?: { expected: number; identical: number; allSides: boolean };
  outlineVisible?: boolean;
  symbolVisible?: boolean;
}

export function pixelTargets(contract: DesignContract, report?: LayerMatchReport): PixelTarget[] {
  if (!report) return [];
  const layers = new Map(contract.layers.map(layer => [layer.id, layer]));
  const targets: PixelTarget[] = [];
  for (const match of [...report.matches, ...report.combinedText, ...report.measuredGroups]) {
    const a = match.figmaBox;
    if (!a || !match.issues.length) continue;
    const b = match.domBox;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const box = { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
    const layer = layers.get(match.figmaId);
    const aligned = a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
    const color = layer?.borderWidth === 1 && match.issues.some(i => i.startsWith('border none'))
      ? layer.borderColor : undefined;
    targets.push({
      id: match.figmaId, box, borderColor: aligned ? color : undefined,
      ...(layer?.kind === 'text' && layer.color && /^[▾▼⌄⌃▲▴›‹→←↑↓]$/u.test(layer.text ?? '')
        && box.w <= 32 && box.h <= 32 && Math.abs(a.x + a.w / 2 - b.x - b.w / 2) <= 1
        && Math.abs(a.y + a.h / 2 - b.y - b.h / 2) <= 1 ? { symbolColor: layer.color } : {}),
      ...(color ? { outline: { box: b, color } } : {}),
      ...(color && match.method === 'container-structure' && match.issues.length === 1
        && Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2
        && Math.abs(a.w - b.w) <= 2 && Math.abs(a.h - b.h) <= 2 ? { gridCell: true } : {}),
    });
  }
  for (const layer of report.unmatchedFigma) {
    if (layer.figmaBox) targets.push({ id: layer.figmaId, box: layer.figmaBox });
  }
  return targets;
}

export interface PixelPlane {
  stride: number;
  width: number;
  height: number;
  reference: Buffer;
  actual: Buffer;
  excluded: Uint8Array;
  changed: Uint8Array;
}

// A grid gap or a neighbor can draw the line one pixel outside the element.
function hasOutline({ box, color }: { box: BoxRect; color: string }, pixels: PixelPlane): boolean {
  const { x, y, w, h } = box;
  if (x < 1 || y < 1 || x + w >= pixels.width || y + h >= pixels.height) return false;
  const expected = Number.parseInt(color.slice(1) + 'ff', 16);
  const drawn = (px: number, py: number) => {
    const p = py * pixels.stride + px;
    return !pixels.excluded[p] && pixels.actual.readUInt32BE(4 * p) === expected;
  };
  for (let px = x; px < x + w; px++) {
    if (!drawn(px, y - 1) || drawn(px, y) || !drawn(px, y + h) || drawn(px, y + h - 1)) return false;
  }
  for (let py = y; py < y + h; py++) {
    if (!drawn(x - 1, py) || drawn(x, py) || !drawn(x + w, py) || drawn(x + w - 1, py)) return false;
  }
  return true;
}

export function measurePixels(target: PixelTarget, pixels: PixelPlane): PixelEvidence {
  const { id, box, borderColor, outline } = target;
  const x0 = Math.max(0, Math.round(box.x));
  const y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(pixels.width, Math.round(box.x + box.w));
  const y1 = Math.min(pixels.height, Math.round(box.y + box.h));
  const partial = x0 !== box.x || y0 !== box.y || x1 !== box.x + box.w || y1 !== box.y + box.h;
  const edgeColor = borderColor ? Number.parseInt(borderColor.slice(1) + 'ff', 16) : undefined;
  const ink = target.symbolColor ? Number.parseInt(target.symbolColor.slice(1) + 'ff', 16) : undefined;
  let designInk = 0, renderedInk = 0, alignedInk = true;
  function nearbyInk(image: Buffer, x: number, y: number) {
    for (let row = Math.max(y0, y - 1); row <= Math.min(y1 - 1, y + 1); row++) {
      for (let col = Math.max(x0, x - 1); col <= Math.min(x1 - 1, x + 1); col++) {
        if (image.readUInt32BE(4 * (row * pixels.stride + col)) === ink) return true;
      }
    }
    return false;
  }
  let top = 0, right = 0, bottom = 0, left = 0;
  let expected = 0, identical = 0;
  let totalPixels = 0, diffPixels = 0, differentRgba = 0, maskedPixels = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = y * pixels.stride + x;
      if (pixels.excluded[p]) {
        maskedPixels++;
        continue;
      }
      totalPixels++;
      diffPixels += pixels.changed[p] ?? 0;
      const reference = pixels.reference.readUInt32BE(4 * p);
      const actual = pixels.actual.readUInt32BE(4 * p);
      if (ink !== undefined) {
        if (reference === ink) designInk++;
        if (actual === ink) renderedInk++;
        if (reference === ink && actual !== ink && !nearbyInk(pixels.actual, x, y)) alignedInk = false;
        if (actual === ink && reference !== ink && !nearbyInk(pixels.reference, x, y)) alignedInk = false;
      }
      const same = reference === actual;
      if (!same) differentRgba++;
      if (edgeColor !== reference || (x !== x0 && y !== y0 && x !== x1 - 1 && y !== y1 - 1)) continue;
      expected++;
      if (same) identical++;
      // A flat surface with the expected color is not evidence of a stroke.
      if (x1 - x0 < 3 || y1 - y0 < 3) continue;
      const innerX = Math.min(x1 - 2, Math.max(x0 + 1, x));
      const innerY = Math.min(y1 - 2, Math.max(y0 + 1, y));
      const inner = 4 * (innerY * pixels.stride + innerX);
      if (pixels.reference.readUInt32BE(inner) === edgeColor || pixels.actual.readUInt32BE(inner) === edgeColor) continue;
      if (x === x0) left++;
      if (x === x1 - 1) right++;
      if (y === y0) top++;
      if (y === y1 - 1) bottom++;
    }
  }
  const allSides = Math.min(top, bottom) >= box.w / 2 && Math.min(left, right) >= box.h / 2;
  return {
    id, box, totalPixels, diffPixels, differentRgba, maskedPixels,
    status: !totalPixels ? 'unavailable' : partial || maskedPixels ? 'partial'
      : diffPixels ? 'changed' : differentRgba ? 'below-threshold' : 'identical',
    ...(edgeColor !== undefined ? { border: { expected, identical, allSides } } : {}),
    ...(outline ? { outlineVisible: hasOutline(outline, pixels) } : {}),
    ...(ink !== undefined ? { symbolVisible: alignedInk && Math.min(designInk, renderedInk) > 0
      && Math.max(designInk, renderedInk) < totalPixels / 2 } : {}),
  };
}

export function reviewPaintFindings(
  findings: CheckFinding[], report: LayerMatchReport, evidence: PixelEvidence[],
): void {
  const byId = new Map(evidence.map(item => [item.id, item]));
  const matches = new Map(report.matches.map(m => [m.figmaId, m]));
  for (const finding of findings) {
    if (finding.level !== 'FAIL' || !finding.figmaId || !finding.issues?.length) continue;
    const match = matches.get(finding.figmaId);
    const area = byId.get(finding.figmaId);
    if (!match || !area || area.status === 'partial' || area.status === 'unavailable') continue;
    if (finding.category === 'typography' && match.method === 'text-geometry' && match.confidence !== 'low'
      && match.issues.length === 1 && match.issues[0]?.startsWith('font-family ')
      && area.symbolVisible && area.diffPixels <= 3 && area.diffPixels * 100 <= 3 * area.totalPixels) {
      finding.pixelReview = [...finding.issues];
      finding.level = 'WARN';
      finding.message += ' (arrow visible in both images, ' + area.diffPixels + ' changed pixels)';
      continue;
    }
    if (match.method !== 'container-structure') continue;
    const edge = area.border;
    const unchanged = edge?.allSides && edge.expected === edge.identical;
    if (!unchanged && !area.outlineVisible) continue;
    const reviewed = finding.issues.filter(issue => issue.startsWith('border none'));
    if (!reviewed.length) continue;
    finding.pixelReview = reviewed;
    if (reviewed.length === finding.issues.length) finding.level = 'WARN';
    finding.message += unchanged
      ? ' (border visible in both images: ' + edge.identical + '/' + edge.expected + ' edge pixels)'
      : ' (border visible around the element in the app)';
  }
}
