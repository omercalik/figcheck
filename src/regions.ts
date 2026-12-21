import type { FigmaNode } from './figma-api.ts';
import type { CollapseNames, IrNode, ExtractOptions } from './ir.ts';
import { extractRawIr } from './ir.ts';

export interface Region {
  id: string;
  name: string;
  path: string;
}

export function regionKeys(value: string): string[] {
  const keys = value.split(',').map(s => s.trim());
  if (keys.some(key => !key)) throw new Error('Expected a non-empty region name, ID or path');
  return keys;
}

export function resolveRegion<T extends Region>(regions: T[], key: string, allowMissing = false): T | undefined {
  const query = key.trim().toLowerCase();
  const byId = regions.find(r => r.id === key || r.id.replace(':', '-') === key);
  if (byId) return byId;
  const matches = regions.filter(r => [r.name.replace(/^@/, ''), r.path].some(s => s.toLowerCase() === query));
  if (matches.length === 1) return matches[0];
  if (!matches.length && allowMissing) return undefined;
  const related = regions.filter(r => r.name.toLowerCase().includes(query));
  const choices = matches.length ? matches : related.length ? related : regions;
  const hint = choices.slice(0, 5).map(r => r.path + ' [' + r.id + ']').join(' | ');
  throw new Error((matches.length ? 'Ambiguous' : 'Unknown') + ' region "' + key + '". Candidates: ' + hint);
}

export interface DesignRegion extends Region {
  node: FigmaNode;
  parentOrigin?: { x: number; y: number };
}

function originOf(node: FigmaNode): DesignRegion['parentOrigin'] {
  const b = node.absoluteBoundingBox;
  return b ? { x: Math.round(b.x), y: Math.round(b.y) } : undefined;
}

export function designRegions(root: FigmaNode): DesignRegion[] {
  const regions: DesignRegion[] = [];
  function visit(node: FigmaNode, parent = '', parentOrigin?: DesignRegion['parentOrigin']): void {
    if (node.visible === false) return;
    const path = parent ? parent + ' > ' + node.name : node.name;
    regions.push({ id: node.id, name: node.name, path, node, parentOrigin });
    const origin = originOf(node);
    for (const child of node.children ?? []) visit(child, path, origin);
  }
  visit(root);
  return regions;
}

export function requireDistinctRegions(selected: FigmaNode[]): void {
  const ids = new Set(selected.map(node => node.id));
  const containsSelected = (node: FigmaNode): boolean =>
    (node.children ?? []).some(c => ids.has(c.id) || containsSelected(c));
  if (ids.size !== selected.length || selected.some(containsSelected)) {
    throw new Error('Selected regions must be distinct and must not contain each other');
  }
}

function expandSelected(names: CollapseNames | undefined, ...roots: (string | undefined)[]) {
  if (!names || names === 'chrome') return names;
  const result = new Set(names);
  for (const name of roots) if (name) result.delete(name);
  return result;
}

export function selectDiffPairs(base: FigmaNode, target: FigmaNode, keys: string[], collapseNames: CollapseNames) {
  const left = keys.length ? designRegions(base) : [];
  const right = keys.length ? designRegions(target) : [];
  const selections = keys.map(key => {
    const before = resolveRegion(left, key, true);
    const after = resolveRegion(right, key, !!before);
    return { key: 'root/' + key, before, after };
  });
  requireDistinctRegions(selections.flatMap(({ before }) => before?.node ?? []));
  requireDistinctRegions(selections.flatMap(({ after }) => after?.node ?? []));
  if (!keys.length) {
    selections.push({
      key: 'root',
      before: { id: base.id, name: base.name, path: base.name, node: base },
      after: { id: target.id, name: target.name, path: target.name, node: target },
    });
  }
  return selections.map(({ key, before, after }) => {
    const names = expandSelected(collapseNames, before?.name, after?.name);
    const parents = before?.parentOrigin && after?.parentOrigin
      ? { base: before.parentOrigin, target: after.parentOrigin, baseFrame: originOf(base), targetFrame: originOf(target) }
      : undefined;
    return {
      key, parents,
      before: before && selectDesign(before.node, [], { collapseNames: names, preserveWrappers: true }),
      after: after && selectDesign(after.node, [], { collapseNames: names, preserveWrappers: true }),
    };
  });
}

export function selectDesign(root: FigmaNode, keys: string[], options: ExtractOptions): IrNode {
  if (!keys.length) {
    const tree = extractRawIr(root, options);
    if (!tree) throw new Error('Target Figma node is invisible or empty.');
    return tree;
  }
  const regions = designRegions(root);
  const selected = keys.map(key => {
    const target = resolveRegion(regions, key);
    if (!target) throw new Error('Missing Figma region: ' + key);
    return target.node;
  });
  requireDistinctRegions(selected);
  const kids = selected.map(node => {
    const collapseNames = expandSelected(options.collapseNames, node.name);
    const tree = extractRawIr(node, { ...options, collapseNames });
    if (!tree) throw new Error('Empty region: ' + node.id);
    return tree;
  });
  if (kids.length === 1 && kids[0]) return kids[0];
  const b = root.absoluteBoundingBox;
  return {
    k: 'box', id: root.id, name: 'Filtered (' + keys.join(', ') + ')', kids,
    ...(b ? { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } : {}),
  };
}

export function designViewport(root: FigmaNode, override?: string): { width: number; height: number } {
  const size = override?.match(/^(\d+)x(\d+)$/i);
  const width = override ? Number(size?.[1]) : Math.round(root.absoluteBoundingBox?.width ?? 1440);
  const height = override ? Number(size?.[2]) : Math.round(root.absoluteBoundingBox?.height ?? 1024);
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 32768)) {
    throw new Error('Expected a positive viewport WIDTHxHEIGHT up to 32768px per side');
  }
  return { width, height };
}
