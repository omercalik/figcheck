import { collectLeafValues, type IrNode } from './ir.ts';

export interface DiffEntry {
  op: '~' | '+' | '-';
  path: string;
  detail: string;
}

function nodeLabel(n: IrNode, fallbackIndex: number): string {
  if (n.k === 'repeat') return `repeat#${fallbackIndex}`;
  if (n.k === 'txt') return n.name || n.txt.slice(0, 24) || `txt#${fallbackIndex}`;
  return n.name || `${n.k}#${fallbackIndex}`;
}

function summarize(n: IrNode): string {
  if (n.k === 'txt') return `"${n.txt}" [${n.t}${n.c ? ' ' + n.c : ''}]`;
  if (n.k === 'icon' || n.k === 'gfx') return `${n.k}:${n.name}${n.size ? ' ' + n.size : ''}`;
  if (n.k === 'ref') return n.name;
  if (n.k === 'repeat') return `repeat x${n.count}`;
  const vals = collectLeafValues(n).slice(0, 6);
  const tail = vals.length > 0 ? ` [${vals.join(', ')}]` : '';
  return `${n.k}:${n.name}${tail}`;
}

type Layer = Exclude<IrNode, { k: 'repeat' }>;

type Origin = Pick<Layer, 'x' | 'y'>;

function relativePosition(layer: Origin, parent: Origin): string | undefined {
  if (layer.x === undefined || layer.y === undefined || parent.x === undefined || parent.y === undefined) return undefined;
  return (layer.x - parent.x) + ',' + (layer.y - parent.y);
}

function dimensions(layer: Layer): string | undefined {
  if (layer.w !== undefined && layer.h !== undefined) return layer.w + 'x' + layer.h;
  return layer.k === 'txt' ? undefined : layer.size;
}

export function diffRawIr(
  base: IrNode,
  target: IrNode,
  currentPath = 'root',
  parents?: { base: Origin; target: Origin; baseFrame?: Origin; targetFrame?: Origin },
): DiffEntry[] {
  const diffs: DiffEntry[] = [];
  if (base.k === 'repeat' || target.k === 'repeat') throw new Error('Diff requires uncompressed layers');

  if (base.k !== target.k) {
    diffs.push({ op: '~', path: currentPath, detail: `kind ${base.k} -> ${target.k} (${summarize(target)})` });
    return diffs;
  }

  if (parents) {
    if (parents.baseFrame && parents.targetFrame) {
      const start = relativePosition(parents.base, parents.baseFrame);
      const end = relativePosition(parents.target, parents.targetFrame);
      if (start !== end) diffs.push({ op: '~', path: currentPath + '.parentOffset',
        detail: start + ' -> ' + end + ' (parent position in frame, px)' });
    }
    const from = relativePosition(base, parents.base);
    const to = relativePosition(target, parents.target);
    if (from !== to) diffs.push({ op: '~', path: currentPath + '.position', detail: (from ?? '?') + ' -> ' + (to ?? '?') + ' (parent-relative px)' });
  }
  const beforeSize = dimensions(base);
  const afterSize = dimensions(target);
  if (beforeSize !== afterSize) {
    diffs.push({ op: '~', path: currentPath + '.size', detail: (beforeSize ?? '?') + ' -> ' + (afterSize ?? '?') });
  }

  if (base.k === 'txt' && target.k === 'txt') {
    if (base.opacity !== target.opacity) diffs.push({ op: '~', path: currentPath + '.opacity', detail: (base.opacity ?? 1) + ' -> ' + (target.opacity ?? 1) });
    if (base.a !== target.a) diffs.push({ op: '~', path: `${currentPath}.align`, detail: `${base.a ?? 'left'} -> ${target.a ?? 'left'}` });
    if (base.txt !== target.txt) diffs.push({ op: '~', path: `${currentPath}.txt`, detail: `"${base.txt}" -> "${target.txt}"` });
    if (base.t !== target.t) diffs.push({ op: '~', path: `${currentPath}.t`, detail: `${base.t} -> ${target.t}` });
    if (base.c !== target.c) diffs.push({ op: '~', path: `${currentPath}.c`, detail: `${base.c ?? 'none'} -> ${target.c ?? 'none'}` });
    return diffs;
  }

  if ((base.k === 'icon' || base.k === 'gfx') && (target.k === 'icon' || target.k === 'gfx')) {
    if (base.name !== target.name) diffs.push({ op: '~', path: `${currentPath}.name`, detail: `${base.name} -> ${target.name}` });
    if (base.opacity !== target.opacity) diffs.push({ op: '~', path: currentPath + '.opacity', detail: (base.opacity ?? 1) + ' -> ' + (target.opacity ?? 1) });
    if (base.hasImage !== target.hasImage) diffs.push({ op: '~', path: currentPath + '.image', detail: String(!!base.hasImage) + ' -> ' + String(!!target.hasImage) });
    if (base.c !== target.c) diffs.push({ op: '~', path: `${currentPath}.c`, detail: `${base.c ?? 'none'} -> ${target.c ?? 'none'}` });
    return diffs;
  }

  if (base.k === 'ref' && target.k === 'ref') {
    if (base.name !== target.name) diffs.push({ op: '~', path: currentPath, detail: `${base.name} -> ${target.name}` });
    return diffs;
  }

  if ((base.k === 'box' || base.k === 'cmp') && (target.k === 'box' || target.k === 'cmp')) {
    const props: Array<['cid' | 'flex' | 'bg' | 'bd' | 'r' | 'op', string | number | undefined, string | number | undefined]> = [
      ['cid', base.cid, target.cid],
      ['flex', base.flex, target.flex],
      ['bg', base.bg, target.bg],
      ['bd', base.bd, target.bd],
      ['r', base.r, target.r],
      ['op', base.op, target.op],
    ];
    for (const [key, bv, tv] of props) {
      if (bv !== tv) {
        diffs.push({ op: '~', path: `${currentPath}.${key}`, detail: `${bv ?? 'none'} -> ${tv ?? 'none'}` });
      }
    }

    const bk = base.kids ?? [];
    const tk = target.kids ?? [];
    if (bk.length === 0 && tk.length === 0) return diffs;

    const bKeys = bk.map((n, i) => nodeLabel(n, i));
    const tKeys = tk.map((n, i) => nodeLabel(n, i));
    const bUnique = new Set(bKeys).size === bk.length;
    const tUnique = new Set(tKeys).size === tk.length;

    if (bUnique && tUnique) {
      const before = new Set(bKeys);
      const after = new Set(tKeys);
      const commonBase = bKeys.filter((key) => after.has(key));
      const commonTarget = tKeys.filter((key) => before.has(key));
      const moved = commonBase.findIndex((key, i) => commonTarget[i] !== key);
      if (moved !== -1) {
        diffs.push({ op: '~', path: `${currentPath}.order`, detail: `First reordered child at ${moved}: ${commonBase[moved]} -> ${commonTarget[moved]}` });
      }
      const bMap = new Map<string, IrNode>();
      const tMap = new Map<string, IrNode>();
      for (let i = 0; i < bk.length; i++) {
        const k = bKeys[i];
        const v = bk[i];
        if (k && v) bMap.set(k, v);
      }
      for (let i = 0; i < tk.length; i++) {
        const k = tKeys[i];
        const v = tk[i];
        if (k && v) tMap.set(k, v);
      }

      for (const [name, bn] of bMap) {
        const tn = tMap.get(name);
        if (!tn) {
          diffs.push({ op: '-', path: `${currentPath}/${name}`, detail: `REMOVED ${summarize(bn)}` });
        } else {
          diffs.push(...diffRawIr(bn, tn, `${currentPath}/${name}`, { base, target }));
        }
      }
      for (const [name, tn] of tMap) {
        if (!bMap.has(name)) {
          diffs.push({ op: '+', path: `${currentPath}/${name}`, detail: `ADDED ${summarize(tn)}` });
        }
      }
    } else {
      const max = Math.max(bk.length, tk.length);
      for (let i = 0; i < max; i++) {
        const bn = bk[i];
        const tn = tk[i];
        const label = tn ? nodeLabel(tn, i) : (bn ? nodeLabel(bn, i) : `#${i}`);
        if (!bn && tn) {
          diffs.push({ op: '+', path: `${currentPath}/${label}[${i}]`, detail: `ADDED ${summarize(tn)}` });
        } else if (bn && !tn) {
          diffs.push({ op: '-', path: `${currentPath}/${label}[${i}]`, detail: `REMOVED ${summarize(bn)}` });
        } else if (bn && tn) {
          diffs.push(...diffRawIr(bn, tn, `${currentPath}/${label}[${i}]`, { base, target }));
        }
      }
    }
  }

  return diffs;
}

export function formatDiff(entries: DiffEntry[]): string {
  if (entries.length === 0) return '(no changes in compared properties; graphic pixels and vector paths were not compared)';
  return entries.map((e) => `${e.op} ${e.path}: ${e.detail}`).join('\n');
}
