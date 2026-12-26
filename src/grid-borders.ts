import type { BoxRect } from './contract.ts';
import type { PixelPlane, PixelTarget } from './pixel-evidence.ts';
import type { CheckFinding } from './verify.ts';

export interface GridFrame {
  id: string;
  columns: number;
  rows: number;
}

export interface GridBorder extends GridFrame {
  perimeter: string[];
  brokenDividers: string[];
}

interface Cell extends BoxRect {
  id: string;
  color: string;
}

function adjacent(a: Cell, b: Cell) {
  return a.color === b.color && (
    (a.x === b.x && a.w === b.w && (a.y + a.h + 1 === b.y || b.y + b.h + 1 === a.y))
    || (a.y === b.y && a.h === b.h && (a.x + a.w + 1 === b.x || b.x + b.w + 1 === a.x))
  );
}

function inspectGrid(cells: Cell[], pixels: PixelPlane): GridBorder | undefined {
  const xs = [...new Set(cells.map(c => c.x))].sort((a, b) => a - b);
  const ys = [...new Set(cells.map(c => c.y))].sort((a, b) => a - b);
  if (xs.length < 2 || ys.length < 2 || xs.length * ys.length !== cells.length) return;
  const first = cells.find(c => c.x === xs[0] && c.y === ys[0]);
  const last = cells.find(c => c.x === xs.at(-1) && c.y === ys.at(-1));
  if (!first || !last) return;
  const left = first.x, top = first.y, right = last.x + last.w - 1, bottom = last.y + last.h - 1;
  if (left < 1 || top < 1 || right + 1 >= pixels.width || bottom + 1 >= pixels.height) return;
  const positions = new Set<string>();
  const perimeter: string[] = [];
  for (const c of cells) {
    const endX = c.x + c.w, endY = c.y + c.h;
    if (endX + 1 !== (xs[xs.indexOf(c.x) + 1] ?? right + 2)
      || endY + 1 !== (ys[ys.indexOf(c.y) + 1] ?? bottom + 2)) return;
    positions.add(c.x + ',' + c.y);
    if (c.x === left || c.y === top || endX === right + 1 || endY === bottom + 1) perimeter.push(c.id);
  }
  if (positions.size !== cells.length) return;
  for (let y = top - 1; y <= bottom + 1; y++) {
    const offset = y * pixels.stride;
    if (pixels.excluded.subarray(offset + left - 1, offset + right + 2).includes(1)) return;
  }

  const ink = Number.parseInt(first.color.slice(1) + 'ff', 16);
  // A solid surface cannot establish that the design has separate strokes.
  for (const cell of cells) {
    let surface = 0;
    for (let y = cell.y + 3; y < cell.y + cell.h - 3; y++) {
      for (let x = cell.x + 3; x < cell.x + cell.w - 3; x++) {
        if (pixels.reference.readUInt32BE((y * pixels.stride + x) * 4) !== ink) surface++;
      }
    }
    if (surface * 2 < (cell.w - 6) * (cell.h - 6)) return;
  }
  const drawn = (image: Buffer, vertical: boolean, at: number) => {
    const start = vertical ? top : left, end = vertical ? bottom : right;
    for (let i = start; i <= end; i++) {
      const p = vertical ? i * pixels.stride + at : at * pixels.stride + i;
      if (image.readUInt32BE(p * 4) !== ink) return false;
    }
    return true;
  };
  const brokenDividers: string[] = [];
  for (const vertical of [true, false]) {
    const bounds = vertical ? [left, right] : [top, bottom];
    for (const edge of bounds) {
      if (!drawn(pixels.reference, vertical, edge)
        || [-1, 0, 1].some(d => drawn(pixels.actual, vertical, edge + d))) return;
    }
    const starts = vertical ? xs : ys;
    for (const [index, start] of starts.slice(1).entries()) {
      // Figma rounds adjacent inside strokes independently. CSS draws a single 1 px gutter.
      if (![-2, -1, 0, 1, 2].some(d => drawn(pixels.reference, vertical, start - 1 + d))) return;
      if (!drawn(pixels.actual, vertical, start - 1)) {
        brokenDividers.push((vertical ? 'column' : 'row') + ' divider ' + (index + 1));
      }
    }
  }
  return { id: first.id, columns: xs.length, rows: ys.length, perimeter, brokenDividers };
}

export function measureGridBorders(targets: PixelTarget[], pixels: PixelPlane): GridBorder[] {
  const pending = new Set<Cell>();
  for (const target of targets) {
    if (!target.gridCell || !target.outline) continue;
    const { box, color } = target.outline;
    if (box.w >= 8 && box.h >= 8) pending.add({ ...box, color, id: target.id });
  }
  const grids: GridBorder[] = [];
  for (const seed of pending) {
    const cells = [seed];
    pending.delete(seed);
    for (const cell of cells) {
      for (const other of pending) {
        if (!adjacent(cell, other)) continue;
        pending.delete(other);
        cells.push(other);
      }
    }
    if (cells.length < 4) continue;
    const grid = inspectGrid(cells, pixels);
    if (grid) grids.push(grid);
  }
  return grids;
}

export function reviewGridBorders(findings: CheckFinding[], grids: GridBorder[]) {
  const borders = new Map(findings.filter(f => f.level === 'FAIL' && f.category === 'layer'
    && f.issues?.length === 1 && f.issues[0]?.startsWith('border none')).map(f => [f.figmaId, f]));
  for (const { id, columns, rows, perimeter, brokenDividers } of grids) {
    if (brokenDividers.length) {
      findings.push({ level: 'FAIL', category: 'layer', figmaId: id, detail: 'divider',
        issues: brokenDividers, message: 'Grid [' + id + '] missing or incomplete ' + brokenDividers.join(', ') });
      continue;
    }
    if (!perimeter.every(key => borders.has(key))) continue;
    for (const key of perimeter) {
      const finding = borders.get(key);
      if (finding) finding.grid = { id, columns, rows };
    }
  }
}
