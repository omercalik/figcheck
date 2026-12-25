import type { IrNode } from './ir.ts';

export interface BoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type LayerKind = 'root' | 'container' | 'text' | 'media';

export interface ContractLayer {
  id: string;
  name: string;
  path: string;
  parentId?: string;
  depth: number;
  kind: LayerKind;
  component?: { id: string; name: string; instanceId: string };
  box?: BoxRect;
  text?: string;
  align?: 'center' | 'right';
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  lineHeight?: number;
  letterSpacing?: number;
  opacity?: number;
  color?: string;
  bg?: string;
  borderColor?: string;
  borderWidth?: number;
  radius?: number;
  padding?: number[];
  gap?: number;
  vertical?: boolean;
  labelText?: string;
  staticTexts?: string[];
  directTexts?: string[];
}

export interface ContractTextEntry {
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight?: number;
  letterSpacing?: number;
  opacity?: number;
  color?: string;
  dynamicHint: boolean;
  layerId?: string;
  box?: BoxRect;
}

export interface ContractTypography {
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight?: number;
  count: number;
}

export interface DesignContract {
  version?: string;
  lastModified?: string;
  frameId?: string;
  fileKey: string;
  nodeId: string;
  name: string;
  viewport: { width: number; height: number };
  colors: Array<{ hex: string; count: number }>;
  typography: ContractTypography[];
  radii: number[];
  gaps: number[];
  paddings: number[];
  rootLayout?: { width?: number; height?: number; padding?: number[]; radius?: number; gap?: number; vertical: boolean };
  texts: ContractTextEntry[];
  icons: Array<{ name: string; size?: string }>;
  layers: ContractLayer[];
}

// Numeric values, timestamps and identifiers can change independently of layout.
const DYNAMIC_TEXT_PATTERN = /^(?:[\d.,:/+\-()%°★—–\s]+|MRN\s*\d+|A-\d+|\d+\s*\/\s*\d+|\d{1,2}:\d{2}(?::\d{2})?)$/i;

export function isLikelyDynamicText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  return DYNAMIC_TEXT_PATTERN.test(trimmed);
}

function normalizeHex(raw: string | undefined): string | undefined {
  if (!raw || !raw.startsWith('#')) return undefined;
  return raw.split('/')[0]?.toLowerCase();
}

function normalizeOpaqueHex(raw: string | undefined): string | undefined {
  if (!raw || !/^#[0-9a-f]{6}$/i.test(raw)) return undefined;
  return raw.toLowerCase();
}

function parseBorder(bd: string | undefined): { borderWidth?: number; borderColor?: string } {
  if (!bd) return {};
  const m = bd.match(/^([\d.]+)px\s+(#[0-9a-f]{6})(?:\/\d+%)?$/i);
  if (!m || !m[1] || !m[2]) return {};
  const borderWidth = Number(m[1]);
  const borderColor = bd.includes('/') ? undefined : m[2].toLowerCase();
  return {
    ...(Number.isFinite(borderWidth) && borderWidth > 0 ? { borderWidth } : {}),
    ...(borderColor ? { borderColor } : {}),
  };
}

function sameBox(a: BoxRect, b: BoxRect, tol = 2): boolean {
  return Math.abs(a.x - b.x) <= tol
    && Math.abs(a.y - b.y) <= tol
    && Math.abs(a.w - b.w) <= tol
    && Math.abs(a.h - b.h) <= tol;
}

function collectSubtreeStaticTexts(n: IrNode, acc: Set<string>): void {
  if (acc.size >= 32) return;
  if (n.k === 'txt') {
    if (n.txt && !isLikelyDynamicText(n.txt)) acc.add(n.txt);
  } else if (n.k === 'box' || n.k === 'cmp') {
    for (const c of n.kids ?? []) collectSubtreeStaticTexts(c, acc);
  }
}

function singleShortSubtreeText(n: IrNode): string | undefined {
  let found: string | undefined;
  let count = 0;
  function visit(node: IrNode): void {
    if (count > 1) return;
    if (node.k === 'txt') {
      const t = node.txt.trim();
      if (t) {
        count++;
        found = t;
      }
    } else if (node.k === 'box' || node.k === 'cmp') {
      for (const c of node.kids ?? []) visit(c);
    }
  }
  visit(n);
  return count === 1 && found && found.length <= 32 ? found : undefined;
}

export function buildDesignContract(
  fileKey: string,
  nodeId: string,
  root: IrNode,
): DesignContract {
  const colorCounts = new Map<string, number>();
  const typoMap = new Map<string, ContractTypography>();
  const radiiSet = new Set<number>();
  const gapSet = new Set<number>();
  const padSet = new Set<number>();
  const texts: ContractTextEntry[] = [];
  const icons: Array<{ name: string; size?: string }> = [];
  const layers: ContractLayer[] = [];

  const originX = root.k !== 'repeat' ? root.x : undefined;
  const originY = root.k !== 'repeat' ? root.y : undefined;

  const relativeBox = (n: IrNode, isRoot: boolean): BoxRect | undefined => {
    if (n.k === 'repeat') return undefined;
    if (!isRoot && (n.k === 'icon' || n.k === 'gfx') && n.rendered && originX !== undefined && originY !== undefined) {
      const { x, y, width, height } = n.rendered;
      return { x: Math.round(x) - originX, y: Math.round(y) - originY, w: Math.round(width), h: Math.round(height) };
    }
    if (originX !== undefined && originY !== undefined && n.x !== undefined && n.y !== undefined && n.w !== undefined && n.h !== undefined) {
      return { x: n.x - originX, y: n.y - originY, w: n.w, h: n.h };
    }
    if (isRoot && n.w !== undefined && n.h !== undefined) {
      return { x: 0, y: 0, w: n.w, h: n.h };
    }
    return undefined;
  };

  const addColor = (raw: string | undefined): void => {
    const hex = normalizeHex(raw);
    if (hex) colorCounts.set(hex, (colorCounts.get(hex) ?? 0) + 1);
  };

  const pathCounts = new Map<string, number>();
  const uniquePath = (parentPath: string, name: string): string => {
    const base = parentPath ? `${parentPath} > ${name}` : name;
    const seen = (pathCounts.get(base) ?? 0) + 1;
    pathCounts.set(base, seen);
    return seen === 1 ? base : `${base}[${seen}]`;
  };

  function walk(n: IrNode, parentLayer: ContractLayer | undefined, isRoot: boolean, component?: ContractLayer['component']): void {
    if (n.k === 'repeat') return;
    const box = relativeBox(n, isRoot);
    if (n.k === 'cmp') component = { id: n.cid ?? n.id, name: n.name, instanceId: n.id };

    if (n.k === 'txt') {
      addColor(n.c);
      const tKey = `${n.fontFamily}|${n.fontSize}|${n.fontWeight}|${n.lineHeight ?? ''}`;
      const existing = typoMap.get(tKey);
      if (existing) {
        existing.count++;
      } else {
        typoMap.set(tKey, {
          fontFamily: n.fontFamily,
          fontSize: n.fontSize,
          fontWeight: n.fontWeight,
          ...(n.lineHeight !== undefined ? { lineHeight: n.lineHeight } : {}),
          count: 1,
        });
      }
      if (n.txt) {
        const dynamicHint = isLikelyDynamicText(n.txt);
        const color = normalizeHex(n.c);
        const style = {
          fontFamily: n.fontFamily,
          fontSize: n.fontSize,
          fontWeight: n.fontWeight,
          lineHeight: n.lineHeight,
          letterSpacing: n.letterSpacing,
          opacity: n.opacity ?? 1,
          color,
        };
        texts.push({
          text: n.txt,
          ...style,
          dynamicHint,
          layerId: n.id,
          ...(box ? { box } : {}),
        });
        if (!dynamicHint) {
          layers.push({
            id: n.id,
            name: n.name,
            path: uniquePath(parentLayer?.path ?? '', n.name),
            ...(parentLayer ? { parentId: parentLayer.id } : {}),
            depth: parentLayer ? parentLayer.depth + 1 : 0,
            kind: 'text',
            component,
            ...(box ? { box } : {}),
            text: n.txt,
            ...(n.a === 'c' ? { align: 'center' } : n.a === 'r' ? { align: 'right' } : {}),
            ...style,
          });
        }
      }
    } else if (n.k === 'icon' || n.k === 'gfx') {
      addColor(n.c);
      if (n.k === 'icon') icons.push({ name: n.name, size: n.size });
      if (box && box.w >= 8 && box.h >= 8) {
        layers.push({
          id: n.id,
          name: n.name,
          path: uniquePath(parentLayer?.path ?? '', n.name),
          ...(parentLayer ? { parentId: parentLayer.id } : {}),
          depth: parentLayer ? parentLayer.depth + 1 : 0,
          kind: 'media',
          component,
          opacity: n.opacity ?? 1,
          box,
          ...(normalizeOpaqueHex(n.c) ? { color: normalizeOpaqueHex(n.c) } : {}),
        });
      }
    } else if (n.k === 'ref') {
      if (box && box.w >= 8 && box.h >= 8) {
        layers.push({
          id: n.id,
          name: n.name,
          path: uniquePath(parentLayer?.path ?? '', n.name),
          ...(parentLayer ? { parentId: parentLayer.id } : {}),
          depth: parentLayer ? parentLayer.depth + 1 : 0,
          kind: 'container',
          component,
          box,
        });
      }
    } else if (n.k === 'box' || n.k === 'cmp') {
      addColor(n.bg);
      if (n.bd) {
        const m = n.bd.match(/#[0-9a-f]+/i);
        if (m?.[0]) addColor(m[0]);
      }
      if (n.r !== undefined && n.r > 0) radiiSet.add(n.r);
      if (n.gap !== undefined && n.gap > 0) gapSet.add(n.gap);
      if (n.pad) {
        for (const pv of n.pad) {
          if (pv > 0) padSet.add(pv);
        }
      }

      const bg = normalizeOpaqueHex(n.bg);
      const { borderWidth, borderColor } = parseBorder(n.bd);
      const radius = n.r !== undefined && n.r > 0 ? n.r : undefined;
      const hasVisualStyle = Boolean(bg || borderColor || radius !== undefined);
      const hasPaddingOrGap = Boolean(n.flex && ((n.pad && n.pad.some((v) => v > 0)) || (n.gap !== undefined && n.gap > 0)));
      const childCount = n.kids?.length ?? 0;

      let nextParent = parentLayer;
      if (isRoot) {
        const rootLayer: ContractLayer = {
          id: n.id,
          name: n.name,
          path: uniquePath('', n.name),
          depth: 0,
          kind: 'root',
          component,
          ...(box ? { box } : {}),
          ...(bg ? { bg } : {}),
          ...(borderColor ? { borderColor } : {}),
          ...(borderWidth !== undefined ? { borderWidth } : {}),
          ...(radius !== undefined ? { radius } : {}),
          opacity: n.op ?? 1,
          ...(n.flex ? { padding: n.pad ?? [0, 0, 0, 0] } : {}),
          ...(n.gap !== undefined ? { gap: n.gap } : {}),
          vertical: Boolean(n.flex?.startsWith('col')),
        };
        layers.push(rootLayer);
        nextParent = rootLayer;
      } else if (box && box.w >= 8 && box.h >= 8) {
        const sameAsParent = Boolean(parentLayer?.box && sameBox(parentLayer.box, box, 2));
        const duplicateVisualWrapper = sameAsParent
          && !hasPaddingOrGap
          && hasVisualStyle
          && parentLayer?.bg === bg
          && parentLayer?.borderColor === borderColor
          && parentLayer?.radius === radius;
        const redundantTransparentWrapper = !hasVisualStyle && !hasPaddingOrGap && (sameAsParent || childCount <= 1);
        const meaningful = hasVisualStyle || hasPaddingOrGap || childCount >= 2;

        if (meaningful && !redundantTransparentWrapper && !duplicateVisualWrapper) {
          const textAnchors = new Set<string>();
          collectSubtreeStaticTexts(n, textAnchors);
          const labelText = singleShortSubtreeText(n);
          const directTexts = (n.kids ?? []).flatMap(child => child.k === 'txt' && child.txt ? [child.txt] : []);
          const layer: ContractLayer = {
            id: n.id,
            name: n.name,
            path: uniquePath(parentLayer?.path ?? '', n.name),
            ...(parentLayer ? { parentId: parentLayer.id } : {}),
            depth: parentLayer ? parentLayer.depth + 1 : 0,
            kind: 'container',
            component,
            box,
            ...(bg ? { bg } : {}),
            ...(borderColor ? { borderColor } : {}),
            ...(borderWidth !== undefined ? { borderWidth } : {}),
            ...(radius !== undefined ? { radius } : {}),
            opacity: n.op ?? 1,
            ...(n.flex ? { padding: n.pad ?? [0, 0, 0, 0] } : {}),
            ...(n.gap !== undefined ? { gap: n.gap } : {}),
            ...(n.flex ? { vertical: n.flex.startsWith('col') } : {}),
            ...(labelText ? { labelText } : {}),
            ...(directTexts.length ? { directTexts } : {}),
            ...(textAnchors.size > 0 ? { staticTexts: [...textAnchors] } : {}),
          };
          layers.push(layer);
          nextParent = layer;
        }
      }

      if (n.kids) {
        for (const c of n.kids) walk(c, nextParent, false, component);
      }
    }
  }

  walk(root, undefined, true);

  const width = root.k !== 'repeat' && root.w ? root.w : 1440;
  const height = root.k !== 'repeat' && root.h ? root.h : 1024;
  const name = root.k === 'repeat' ? nodeId : root.name;

  return {
    fileKey,
    nodeId,
    name,
    viewport: { width, height },
    colors: [...colorCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([hex, count]) => ({ hex, count })),
    typography: [...typoMap.values()].sort((a, b) => b.count - a.count),
    radii: [...radiiSet].sort((a, b) => a - b),
    gaps: [...gapSet].sort((a, b) => a - b),
    paddings: [...padSet].sort((a, b) => a - b),
    rootLayout: root.k === 'box' || root.k === 'cmp' ? {
      width: root.w,
      height: root.h,
      padding: root.flex ? root.pad ?? [0, 0, 0, 0] : undefined,
      radius: root.r,
      gap: root.gap,
      vertical: Boolean(root.flex?.startsWith('col')),
    } : undefined,
    texts,
    icons,
    layers,
  };
}
