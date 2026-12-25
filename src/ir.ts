import type { FigmaBox, FigmaColor, FigmaNode, FigmaPaint } from './figma-api.ts';

export interface IrRef {
  k: 'ref';
  id: string;
  name: string;
  size?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface IrTxt {
  k: 'txt';
  id: string;
  name: string;
  txt: string;
  t: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  lineHeight?: number;
  letterSpacing?: number;
  opacity?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  c?: string;
  a?: string;
}

export interface IrIcon {
  k: 'icon';
  opacity?: number;
  id: string;
  name: string;
  size?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  c?: string;
  hasImage?: boolean;
  rendered?: FigmaBox;
}

export interface IrGfx {
  k: 'gfx';
  opacity?: number;
  id: string;
  name: string;
  size?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  c?: string;
  hasImage?: boolean;
  rendered?: FigmaBox;
}

export type IrLeafGfx = IrIcon | IrGfx;

export interface IrContainer {
  k: 'box' | 'cmp';
  id: string;
  name: string;
  cid?: string;
  mapped?: string;
  flex?: string;
  gap?: number;
  pad?: number[];
  size?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  bg?: string;
  bd?: string;
  r?: number;
  op?: number;
  kids?: IrNode[];
}

export interface IrRepeatItem {
  name?: string;
  bg?: string;
  bd?: string;
  c?: string;
  t?: string;
  r?: number;
  op?: number;
  flex?: string;
  vals?: string[];
}

export interface IrRepeat {
  k: 'repeat';
  count: number;
  template: IrNode;
  items: IrRepeatItem[];
}

export type IrNode = IrRef | IrTxt | IrLeafGfx | IrContainer | IrRepeat;

export type CollapseNames = 'chrome' | Set<string>;

export interface ExtractOptions {
  collapseNames?: CollapseNames;
  componentMap?: Record<string, string>;
  preserveRoot?: boolean;
  preserveWrappers?: boolean;
}

export interface TokenMaps {
  colorMap: Map<string, string>;
  typoMap: Map<string, string>;
}

export function rgbaToHex(c: FigmaColor | undefined, opacity = 1): string | undefined {
  if (!c) return undefined;
  const r = Math.round((c.r ?? 0) * 255);
  const g = Math.round((c.g ?? 0) * 255);
  const b = Math.round((c.b ?? 0) * 255);
  const a = (c.a ?? 1) * opacity;
  const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return a < 0.995 ? `${hex}/${Math.round(a * 100)}%` : hex;
}

function isOpaque(paint: FigmaPaint): boolean {
  const colors = paint.gradientStops?.map(stop => stop.color) ?? [paint.color];
  return (paint.opacity ?? 1) === 1 && colors.every(color => (color?.a ?? 1) === 1);
}

// Figma lists paints from bottom to top. A translucent overlay does not replace the opaque paint below it.
function topPaint(paints: FigmaPaint[] | undefined): { value?: string; hasImage: boolean } {
  if (!Array.isArray(paints)) return { hasImage: false };
  const visible = paints.filter(p => p.visible !== false && /^(?:IMAGE|SOLID|GRADIENT)/.test(p.type)).reverse();
  const hasImage = visible.some(p => p.type === 'IMAGE');
  const paint = visible.find(isOpaque) ?? visible[0];
  if (!paint) return { hasImage };
  if (paint.type === 'IMAGE') return { value: 'img', hasImage };
  return { value: paint.type === 'SOLID' ? rgbaToHex(paint.color, paint.opacity) : 'grad', hasImage };
}

function strokeStyle(strokes: FigmaPaint[] | undefined, weight: number | undefined): string | undefined {
  const { value } = topPaint(strokes);
  return value?.startsWith('#') ? `${weight ?? 1}px ${value}` : undefined;
}

const VECTOR_TYPES = new Set(['VECTOR', 'LINE', 'ELLIPSE', 'STAR', 'POLYGON', 'BOOLEAN_OPERATION']);
const SHAPE_CONTAINER_TYPES = new Set(['VECTOR', 'LINE', 'ELLIPSE', 'RECTANGLE', 'BOOLEAN_OPERATION', 'GROUP', 'FRAME']);

function isVectorLeaf(node: FigmaNode): boolean {
  if (node.visible === false) return false;
  if (VECTOR_TYPES.has(node.type)) return true;
  if (!node.children || node.children.length === 0) return false;

  let count = 0;
  function hasSeparateContent(n: FigmaNode): boolean {
    if (n.visible === false) return false;
    count++;
    if (n.type === 'TEXT' || n.fills?.some(f => f.type === 'IMAGE' && f.visible !== false)) return true;
    if (n.layoutMode && n.layoutMode !== 'NONE' && n.absoluteBoundingBox
      && Math.max(n.absoluteBoundingBox.width, n.absoluteBoundingBox.height) > 32
      && (n.children?.filter(c => c.visible !== false).length ?? 0) > 1) return true;
    return n.children?.some(hasSeparateContent) ?? false;
  }
  if (hasSeparateContent(node)) return false;

  const b = node.absoluteBoundingBox;
  const isSmallIcon = b !== undefined && b.width <= 32 && b.height <= 32;
  const isWave = /wave|ecg|pleth|co2|paw|\bart\b|curve|trace|chart|graph|grid/i.test(node.name);
  const allShapes = node.children.every((c) => SHAPE_CONTAINER_TYPES.has(c.type));
  return isSmallIcon || (isWave && count > 2) || (count >= 6 && allShapes);
}

/**
 * Extracts a clean, un-deduped IR tree (no repeat collapsing).
 * Always run tree diffs on this raw IR before calling collapseRepeats().
 */
export function extractRawIr(node: FigmaNode, opts: ExtractOptions = {}, isRoot = true): IrNode | null {
  if (node.visible === false) return null;

  const b = node.absoluteBoundingBox;
  const x = b ? Math.round(b.x) : undefined;
  const y = b ? Math.round(b.y) : undefined;
  const w = b ? Math.round(b.width) : undefined;
  const h = b ? Math.round(b.height) : undefined;
  const size = w !== undefined && h !== undefined ? `${w}x${h}` : undefined;

  const collapsed = opts.collapseNames === 'chrome'
    ? !isRoot && node.type === 'INSTANCE' && /^.+\/(?:Navbar|Footer)$/.test(node.name)
    : opts.collapseNames?.has(node.name);
  if (collapsed) {
    return { k: 'ref', id: node.id, name: `@${node.name}`, size, x, y, w, h };
  }

  const mapped = opts.componentMap?.[node.name];

  const paint = topPaint(node.fills);
  const imageLeaf = paint.hasImage && node.type !== 'TEXT' && !node.children?.some(c => c.visible !== false);
  if (imageLeaf || isVectorLeaf(node)) {
    const fill = paint;
    const strokeFill = topPaint(node.strokes);
    const c = fill.value ?? strokeFill.value;
    const rendered = node.absoluteRenderBounds;
    const clipped = b && rendered && rendered.width > 0 && rendered.height > 0
      && (rendered.width < b.width - 1 || rendered.height < b.height - 1);
    const kind: 'icon' | 'gfx' = w !== undefined && h !== undefined && w <= 32 && h <= 32 ? 'icon' : 'gfx';
    return {
      k: kind,
      id: node.id,
      name: node.name,
      size,
      x,
      y,
      w,
      h,
      ...(clipped ? { rendered } : {}),
      ...(node.opacity !== undefined && node.opacity < 1 ? { opacity: node.opacity } : {}),
      ...(c ? { c } : {}),
      ...(fill.hasImage ? { hasImage: true } : {}),
    };
  }

  if (node.type === 'TEXT') {
    const st = node.style ?? {};
    const fontFamily = st.fontFamily ?? 'sans';
    const fontSize = Math.round(st.fontSize ?? 12);
    const fontWeight = Math.round(st.fontWeight ?? 400);
    const lineHeight = st.lineHeightPx ? Math.round(st.lineHeightPx) : undefined;
    const lh = lineHeight !== undefined ? `/${lineHeight}` : '';
    const letterSpacing = st.letterSpacing ?? 0;
    const spacing = letterSpacing ? ' ls:' + Number(letterSpacing.toFixed(2)) : '';
    const t = `${fontFamily} ${fontSize}${lh} w${fontWeight}${spacing}`;
    const c = topPaint(node.fills).value;
    const align = st.textAlignHorizontal && st.textAlignHorizontal !== 'LEFT'
      ? st.textAlignHorizontal[0]?.toLowerCase()
      : undefined;
    return {
      k: 'txt',
      id: node.id,
      name: node.name,
      txt: (node.characters ?? '').replace(/\s+/g, ' ').trim(),
      t,
      fontFamily,
      fontSize,
      fontWeight,
      letterSpacing,
      ...(node.opacity !== undefined && node.opacity < 1 ? { opacity: node.opacity } : {}),
      ...(lineHeight !== undefined ? { lineHeight } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(w !== undefined ? { w } : {}),
      ...(h !== undefined ? { h } : {}),
      ...(c ? { c } : {}),
      ...(align ? { a: align } : {}),
    };
  }

  const out: IrContainer = {
    k: node.type === 'INSTANCE' ? 'cmp' : 'box',
    id: node.id,
    name: node.name,
    ...(node.componentId ? { cid: node.componentId } : {}),
    ...(mapped ? { mapped } : {}),
    x,
    y,
    w,
    h,
  };

  if (node.layoutMode && node.layoutMode !== 'NONE') {
    const dir = node.layoutMode === 'HORIZONTAL' ? 'row' : 'col';
    const gapVal = node.itemSpacing ? Math.round(node.itemSpacing) : 0;
    const gap = gapVal ? ` g:${gapVal}` : '';
    out.gap = gapVal;

    const p = [
      Math.round(node.paddingTop ?? 0),
      Math.round(node.paddingRight ?? 0),
      Math.round(node.paddingBottom ?? 0),
      Math.round(node.paddingLeft ?? 0),
    ];
    let pad = '';
    if (p.some((v) => v > 0)) {
      out.pad = p;
      pad = p[0] === p[2] && p[1] === p[3]
        ? (p[0] === p[1] ? ` p:${p[0]}` : ` p:${p[0]},${p[1]}`)
        : ` p:${p.join(',')}`;
    }

    const jMap: Record<string, string> = { CENTER: 'c', MAX: 'end', SPACE_BETWEEN: 'sb' };
    const aMap: Record<string, string> = { CENTER: 'c', MAX: 'end', BASELINE: 'bl' };
    const j = node.primaryAxisAlignItems && jMap[node.primaryAxisAlignItems] ? ` j:${jMap[node.primaryAxisAlignItems]}` : '';
    const a = node.counterAxisAlignItems && aMap[node.counterAxisAlignItems] ? ` a:${aMap[node.counterAxisAlignItems]}` : '';
    out.flex = `${dir}${gap}${pad}${j}${a}`;
  } else if (size) {
    out.size = size;
  }

  if (paint.value) out.bg = paint.value;
  const bd = strokeStyle(node.strokes, node.strokeWeight);
  if (bd) out.bd = bd;
  if (node.cornerRadius && node.cornerRadius > 0) out.r = Math.round(node.cornerRadius);
  if (node.opacity !== undefined && node.opacity < 0.995) out.op = Number(node.opacity.toFixed(2));

  if (node.children && node.children.length > 0) {
    const kids: IrNode[] = [];
    for (const ch of node.children) {
      const extracted = extractRawIr(ch, opts, false);
      if (extracted) kids.push(extracted);
    }
    if (!opts.preserveWrappers && (!isRoot || opts.preserveRoot === false) && kids.length === 1 && out.k === 'box'
      && !out.bg && !out.bd && !out.r && !out.flex && out.op === undefined && !out.mapped) {
      const child = kids[0];
      // Keep the coordinate origin of a frame that clips its only graphic.
      if (!child || (child.k !== 'gfx' && child.k !== 'icon') || !child.rendered) return child ?? null;
    }
    if (kids.length > 0) out.kids = kids;
  }

  return out;
}

export function filterRegions(root: IrNode, onlyNames: string[]): IrNode {
  if (!onlyNames.length) return root;
  const nodes: Array<Exclude<IrNode, IrRepeat>> = [];
  function visit(node: IrNode): void {
    if (node.k === 'repeat') return;
    nodes.push(node);
    if (node.k === 'box' || node.k === 'cmp') node.kids?.forEach(visit);
  }
  visit(root);
  const matched = onlyNames.map(key => {
    const list = nodes.filter(n => n.id === key || n.name.replace(/^@/, '').toLowerCase() === key.trim().toLowerCase());
    if (list.length !== 1 || !list[0]) throw new Error('Expected one region "' + key + '", found ' + list.length);
    return list[0];
  });
  if (matched.length === 1 && matched[0]) return matched[0];
  return { k: 'box', id: root.k === 'repeat' ? 'filtered' : root.id, name: 'Filtered (' + onlyNames.join(', ') + ')', kids: matched };
}

function shapeSig(n: IrNode): string {
  if (n.k === 'txt') return JSON.stringify([n.k, n.t, n.c, n.a, n.opacity]);
  if (n.k === 'icon' || n.k === 'gfx') return JSON.stringify([n.k, n.size, n.c, n.hasImage, n.opacity]);
  if (n.k === 'ref') return JSON.stringify([n.k, n.name, n.size]);
  if (n.k === 'repeat') return JSON.stringify([n.k, n.count, shapeSig(n.template), collectLeafValues(n.template), n.items]);
  return [JSON.stringify([n.k, n.cid, n.mapped, n.flex, n.w, n.h, n.size, n.bg, n.bd, n.r, n.op]),
    '(', ...(n.kids ?? []).map(shapeSig), ')'].join('|');
}

export function collectLeafValues(n: IrNode, acc: string[] = []): string[] {
  if (n.k === 'txt') acc.push(n.txt);
  else if (n.k === 'icon') acc.push(`icon:${n.name}`);
  else if (n.k === 'gfx') acc.push(`gfx:${n.name}`);
  else if (n.k === 'ref') acc.push(n.name);
  else if (n.k === 'box' || n.k === 'cmp') {
    if (n.kids) {
      for (const c of n.kids) collectLeafValues(c, acc);
    }
  }
  return acc;
}

function diffCompactSibling(base: IrNode, target: IrNode): IrRepeatItem {
  const out: IrRepeatItem = {};
  if (base.k !== 'repeat' && target.k !== 'repeat' && base.name !== target.name) {
    out.name = target.name;
  }
  if ((base.k === 'box' || base.k === 'cmp') && (target.k === 'box' || target.k === 'cmp')) {
    if (base.bg !== target.bg) out.bg = target.bg;
    if (base.bd !== target.bd) out.bd = target.bd;
    if (base.r !== target.r) out.r = target.r;
    if (base.op !== target.op) out.op = target.op;
    if (base.flex !== target.flex) out.flex = target.flex;
  }
  if (base.k === 'txt' && target.k === 'txt') {
    if (base.c !== target.c) out.c = target.c;
    if (base.t !== target.t) out.t = target.t;
  }
  const bt = collectLeafValues(base);
  const tt = collectLeafValues(target);
  if (JSON.stringify(bt) !== JSON.stringify(tt)) {
    out.vals = tt;
  }
  return out;
}

export function collapseRepeats(node: IrNode): IrNode {
  if (node.k !== 'box' && node.k !== 'cmp') return node;
  if (!node.kids || node.kids.length === 0) return node;

  const processed = node.kids.map(collapseRepeats);
  if (processed.length < 3) {
    return { ...node, kids: processed };
  }

  const deduped: IrNode[] = [];
  let i = 0;
  while (i < processed.length) {
    const current = processed[i];
    if (!current) break;
    const sig = shapeSig(current);
    let j = i + 1;
    while (j < processed.length) {
      const next = processed[j];
      if (!next || shapeSig(next) !== sig) break;
      j++;
    }
    if (j - i >= 3) {
      const group = processed.slice(i, j);
      const template = group[0];
      if (template) {
        const items = group.slice(1).map((g) => diffCompactSibling(template, g));
        deduped.push({ k: 'repeat', count: group.length, template, items });
      }
      i = j;
    } else {
      deduped.push(current);
      i++;
    }
  }
  return { ...node, kids: deduped };
}

export function buildTokenMaps(nodes: IrNode[]): TokenMaps {
  const colorCounts = new Map<string, number>();
  const typoCounts = new Map<string, number>();

  const trackColor = (c: string | undefined): void => {
    if (c && c.startsWith('#')) colorCounts.set(c, (colorCounts.get(c) ?? 0) + 1);
  };
  const trackStroke = (bd: string | undefined): void => {
    if (!bd) return;
    const m = bd.match(/#[0-9a-f]+(?:\/\d+%)?/i);
    if (m?.[0]) trackColor(m[0]);
  };

  function walk(n: IrNode): void {
    if (n.k === 'txt') {
      typoCounts.set(n.t, (typoCounts.get(n.t) ?? 0) + 1);
      trackColor(n.c);
    } else if (n.k === 'icon' || n.k === 'gfx') {
      trackColor(n.c);
    } else if (n.k === 'box' || n.k === 'cmp') {
      trackColor(n.bg);
      trackStroke(n.bd);
      if (n.kids) for (const c of n.kids) walk(c);
    } else if (n.k === 'repeat') {
      walk(n.template);
      for (const it of n.items) {
        trackColor(it.bg);
        trackColor(it.c);
        trackStroke(it.bd);
      }
    }
  }
  for (const n of nodes) walk(n);

  const colorMap = new Map<string, string>();
  let ci = 1;
  for (const [c, cnt] of [...colorCounts.entries()].sort((a, b) => b[1] - a[1])) {
    if (cnt >= 3) colorMap.set(c, `$c${ci++}`);
  }

  const typoMap = new Map<string, string>();
  let ti = 1;
  for (const [t, cnt] of [...typoCounts.entries()].sort((a, b) => b[1] - a[1])) {
    if (cnt >= 3) typoMap.set(t, `$t${ti++}`);
  }

  return { colorMap, typoMap };
}

function replaceColor(c: string | undefined, colorMap: Map<string, string>): string | undefined {
  if (!c) return undefined;
  return colorMap.get(c) ?? c;
}

function replaceStroke(bd: string | undefined, colorMap: Map<string, string>): string | undefined {
  if (!bd) return undefined;
  return bd.replace(/#[0-9a-f]+(?:\/\d+%)?/gi, (m) => colorMap.get(m) ?? m);
}

export function applyTokens(node: IrNode, toks: TokenMaps): IrNode {
  if (node.k === 'ref') return node;
  if (node.k === 'txt') {
    return {
      ...node,
      t: toks.typoMap.get(node.t) ?? node.t,
      c: replaceColor(node.c, toks.colorMap),
    };
  }
  if (node.k === 'icon' || node.k === 'gfx') {
    return { ...node, c: replaceColor(node.c, toks.colorMap) };
  }
  if (node.k === 'repeat') {
    return {
      ...node,
      template: applyTokens(node.template, toks),
      items: node.items.map((it) => ({
        ...it,
        bg: replaceColor(it.bg, toks.colorMap),
        bd: replaceStroke(it.bd, toks.colorMap),
        c: replaceColor(it.c, toks.colorMap),
        t: it.t ? (toks.typoMap.get(it.t) ?? it.t) : undefined,
      })),
    };
  }
  return {
    ...node,
    bg: replaceColor(node.bg, toks.colorMap),
    bd: replaceStroke(node.bd, toks.colorMap),
    kids: node.kids?.map((c) => applyTokens(c, toks)),
  };
}

export function renderTokenHeader(toks: TokenMaps): string {
  const lines: string[] = ['# TOKENS'];
  if (toks.colorMap.size > 0) {
    lines.push('colors: ' + [...toks.colorMap.entries()].map(([v, k]) => `${k}=${v}`).join(' '));
  }
  if (toks.typoMap.size > 0) {
    lines.push('typo: ' + [...toks.typoMap.entries()].map(([v, k]) => `${k}="${v}"`).join(' | '));
  }
  lines.push('');
  return lines.join('\n');
}

export function renderDsl(node: IrNode, indent = 0, origin?: { x: number; y: number }): string {
  const position = origin && node.k !== 'repeat' && node.x !== undefined && node.y !== undefined
    ? '[' + node.id + ' x:' + (node.x - origin.x) + ' y:' + (node.y - origin.y)
      + ' w:' + (node.w ?? '?') + ' h:' + (node.h ?? '?') + '] ' : '';
  const pad = '  '.repeat(indent) + position;
  if (node.k === 'ref') {
    return `${pad}${node.name}${node.size ? ` (${node.size})` : ''}`;
  }
  if (node.k === 'txt') {
    const attrs = [node.t, node.c, node.a ? `a:${node.a}` : '', node.opacity !== undefined ? 'op:' + node.opacity : ''].filter(Boolean).join(' ');
    return `${pad}"${node.txt}" [${attrs}]`;
  }
  if (node.k === 'icon' || node.k === 'gfx') {
    const attrs = [node.size, node.c, node.hasImage ? 'img' : '', node.opacity !== undefined ? 'op:' + node.opacity : ''].filter(Boolean).join(' ');
    return `${pad}${node.k} ${node.name}${attrs ? ` [${attrs}]` : ''}`;
  }
  if (node.k === 'repeat') {
    const lines = [`${pad}repeat x${node.count}:`];
    lines.push(renderDsl(node.template, indent + 1, origin));
    for (let idx = 0; idx < node.items.length; idx++) {
      const it = node.items[idx];
      if (!it) continue;
      const parts: string[] = [];
      if (it.name) parts.push(it.name);
      if (it.bg) parts.push(`bg:${it.bg}`);
      if (it.c) parts.push(`c:${it.c}`);
      if (it.bd) parts.push(`bd:${it.bd}`);
      if (it.t) parts.push('t:' + it.t);
      if (it.flex) parts.push(it.flex);
      if (it.op !== undefined) parts.push('op:' + it.op);
      if (it.r !== undefined) parts.push('r:' + it.r);
      if (it.vals) parts.push(`[${it.vals.join(' | ')}]`);
      lines.push(`${pad}  #${idx + 2}: ${parts.join(' ') || '(same listed values)'}`);
    }
    return lines.join('\n');
  }

  const attrs = [
    node.mapped ? `map:${node.mapped}` : '',
    node.flex,
    node.size,
    node.bg ? `bg:${node.bg}` : '',
    node.bd ? `bd:${node.bd}` : '',
    node.r ? `r:${node.r}` : '',
    node.op !== undefined ? `op:${node.op}` : '',
  ].filter(Boolean).join(' ');
  const head = `${pad}${node.k} ${node.name}${attrs ? ` [${attrs}]` : ''}`;

  if (!node.kids || node.kids.length === 0) return head;
  if (node.kids.length === 1 && node.kids[0] && (node.kids[0].k === 'txt' || node.kids[0].k === 'icon' || node.kids[0].k === 'gfx' || node.kids[0].k === 'ref')) {
    return `${head} -> ${renderDsl(node.kids[0], 0, origin)}`;
  }
  return [head, ...node.kids.map((c) => renderDsl(c, indent + 1, origin))].join('\n');
}

export interface AssetTarget {
  id: string;
  name: string;
  kind: 'icon' | 'gfx';
  format: 'svg' | 'png';
  size?: string;
}

export function collectAssets(node: IrNode, acc: AssetTarget[] = []): AssetTarget[] {
  if (node.k === 'icon' || node.k === 'gfx') {
    acc.push({
      id: node.id,
      name: node.name,
      kind: node.k,
      format: node.hasImage ? 'png' : 'svg',
      size: node.size,
    });
  } else if (node.k === 'box' || node.k === 'cmp') {
    if (node.kids) {
      for (const c of node.kids) collectAssets(c, acc);
    }
  }
  return acc;
}
