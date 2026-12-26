import type { BoxRect, ContractLayer } from './contract.ts';
import type { DomElementSample, LayerMatchEntry } from './layer-match.ts';

export interface MeasuredGroup {
  figmaId: string;
  figmaName: string;
  figmaPath: string;
  method: 'children-union';
  parentDomIndex: number;
  flattenedParent: boolean;
  childIds: string[];
  domIndices: number[];
  figmaBox: BoxRect;
  domBox: BoxRect;
  deltas: { dx: number; dy: number; dw: number; dh: number };
  issues: string[];
  unverifiedStyles: string[];
}

export interface CommonShift {
  figmaId: string;
  dx: number;
  dy: number;
  children: string[];
}

interface Resolved {
  dom: DomElementSample;
  match: LayerMatchEntry;
}

function bounds(rects: BoxRect[]): BoxRect {
  const x = Math.min(...rects.map(b => b.x));
  const y = Math.min(...rects.map(b => b.y));
  const right = Math.max(...rects.map(b => b.x + b.w));
  const bottom = Math.max(...rects.map(b => b.y + b.h));
  return { x, y, w: right - x, h: bottom - y };
}

function delta(expected: BoxRect, actual: BoxRect) {
  return { dx: actual.x - expected.x, dy: actual.y - expected.y, dw: actual.w - expected.w, dh: actual.h - expected.h };
}

function signed(n: number): string {
  return n >= 0 ? '+' + n : String(n);
}

export function measureGroups(
  containers: ContractLayer[],
  children: Map<string, ContractLayer[]>,
  resolved: Map<string, Resolved>,
  parents: Map<number, number | undefined>,
  flattenedLabels?: ReadonlySet<string>,
): MeasuredGroup[] {
  const groups: MeasuredGroup[] = [];
  for (const group of containers) {
    if (!group.box || resolved.has(group.id)) continue;
    const kids = children.get(group.id) ?? [];
    if (kids.length < 2 && !flattenedLabels?.has(group.id)) continue;
    const pairs = kids.flatMap(kid => resolved.get(kid.id)?.match ?? []);
    const figmaBoxes = kids.flatMap(kid => kid.box ?? []);
    if (pairs.length !== kids.length || figmaBoxes.length !== kids.length) continue;
    const indices = pairs.map(p => p.domIndex);
    const first = pairs[0];
    if (!first || new Set(indices).size !== kids.length) continue;
    const parentDomIndex = parents.get(first.domIndex);
    if (parentDomIndex === undefined || indices.some(index => parents.get(index) !== parentDomIndex)) continue;
    const scope = group.parentId ? resolved.get(group.parentId) : undefined;
    let flattenedParent = false;
    if (scope) {
      let cursor: number | undefined = parentDomIndex;
      while (cursor !== undefined && cursor !== scope.dom.domIndex) cursor = parents.get(cursor);
      if (cursor === undefined) {
        // A flattened subgroup can sit directly beside its inferred parent inside the same toolbar.
        const adjacent = scope.match.method === 'container-structure'
          && parents.get(scope.dom.domIndex) === parentDomIndex;
        const locallyAligned = pairs.every(pair => pair.iou >= 0.65
          && (pair.kind === 'text' || pair.method === 'container-structure' || pair.method === 'attribute'));
        if (!adjacent || !locallyAligned) continue;
        flattenedParent = true;
      }
    }

    // A group with unoccupied edges cannot be reconstructed from its children alone.
    const residual = delta(group.box, bounds(figmaBoxes));
    if (Object.values(residual).some(value => Math.abs(value) > 1)) continue;
    const domBox = bounds(pairs.map(m => m.domBox));
    const deltas = delta(group.box, domBox);
    const { dx, dy, dw, dh } = deltas;
    const issues: string[] = [];
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) issues.push('pos (' + signed(dx) + ', ' + signed(dy) + ')px');
    if (Math.abs(dw) > 4) issues.push('width ' + domBox.w + 'px vs ' + group.box.w + 'px (' + signed(dw) + 'px)');
    if (Math.abs(dh) > 4) issues.push('height ' + domBox.h + 'px vs ' + group.box.h + 'px (' + signed(dh) + 'px)');
    const unverifiedStyles = [
      group.bg && 'background', group.borderWidth && 'border', group.radius && 'radius',
      group.opacity !== undefined && group.opacity !== 1 && 'opacity',
      group.padding?.some(p => p !== 0) && 'padding', kids.length > 1 && group.gap && 'gap',
    ].filter((s): s is string => typeof s === 'string');
    groups.push({
      figmaId: group.id, figmaName: group.name, figmaPath: group.path, method: 'children-union',
      parentDomIndex, flattenedParent, childIds: kids.map(c => c.id), domIndices: indices,
      figmaBox: group.box, domBox, deltas, issues, unverifiedStyles,
    });
  }
  return groups;
}

export function findCommonShifts(
  layers: ContractLayer[],
  resolved: Map<string, Resolved>,
  parents: Map<number, number | undefined>,
): CommonShift[] {
  const shifts = new Map<string, CommonShift>();
  const rootById = new Map<string, string>();
  for (const layer of [...layers].sort((a, b) => a.depth - b.depth)) {
    if (!layer.parentId) continue;
    const match = resolved.get(layer.id)?.match;
    const parent = resolved.get(layer.parentId)?.match;
    if (!match?.deltas || !parent?.deltas) continue;
    const { dx, dy } = match.deltas;
    if (parent.deltas.dx !== dx || parent.deltas.dy !== dy) continue;
    if (![match, parent].every(m => m.issues.some(issue => issue.startsWith('pos ')))) continue;
    let cursor: number | undefined = match.domIndex;
    while (cursor !== undefined && cursor !== parent.domIndex) cursor = parents.get(cursor);
    if (cursor === undefined) continue;
    const figmaId = rootById.get(layer.parentId) ?? layer.parentId;
    rootById.set(layer.id, figmaId);
    const shift = shifts.get(figmaId) ?? { figmaId, dx, dy, children: [] };
    shift.children.push(layer.id);
    shifts.set(figmaId, shift);
  }
  return [...shifts.values()];
}
