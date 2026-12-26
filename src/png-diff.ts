import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

import type { BoxRect } from './contract.ts';
import { measureSignal, type DynamicArea, type SignalEvidence } from './dynamic.ts';
import { measureGridBorders, type GridBorder } from './grid-borders.ts';
import { measurePixels, type PixelEvidence, type PixelTarget } from './pixel-evidence.ts';

export interface NamedBox extends BoxRect {
  name: string;
  id: string;
}

export interface VisualOptions {
  maxDiff?: number;
  tileSize?: number;
  maxRegionDiff?: number;
  regions?: NamedBox[];
  masks?: NamedBox[];
  evidenceTargets?: PixelTarget[];
  dynamicAreas?: DynamicArea[];
}

export interface RegionResult extends NamedBox {
  dynamicDiffPixels: number;
  diffPixels: number;
  totalPixels: number;
  maskedPixels: number;
  diffPercent: number | null;
  status: 'PASS' | 'FAIL' | 'MASKED';
}

export interface VisualDiffResult {
  status: 'PASS' | 'FAIL';
  globalStatus: 'PASS' | 'FAIL';
  sizeMismatch: boolean;
  maxDiff: number;
  figmaSize: { width: number; height: number };
  implSize: { width: number; height: number };
  comparedSize: { width: number; height: number };
  diffPixels: number;
  totalPixels: number;
  diffPercent: number;
  maskedPixels: number;
  maskedPercent: number;
  masks: NamedBox[];
  tileSize: number;
  maxRegionDiff: number;
  tiles: RegionResult[];
  regions: RegionResult[];
  layerEvidence: PixelEvidence[];
  gridBorders?: GridBorder[];
  dynamic: {
    areas: Array<DynamicArea & { totalPixels: number; diffPixels: number; signal?: SignalEvidence }>;
    totalPixels: number;
    diffPixels: number;
    otherPixels: number;
    otherDiffPixels: number;
    otherDiffPercent: number | null;
  };
  files: {
    figma: string;
    impl: string;
    diff: string;
    compare: string;
    regions: string;
  };
}

function padPng(src: PNG, targetW: number, targetH: number): PNG {
  if (src.width === targetW && src.height === targetH) return src;
  const out = new PNG({ width: targetW, height: targetH });
  // Fill with dark neutral background (#11151a)
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 17;
    out.data[i + 1] = 21;
    out.data[i + 2] = 26;
    out.data[i + 3] = 255;
  }
  PNG.bitblt(src, out, 0, 0, src.width, src.height, 0, 0);
  return out;
}

function buildSideBySide(left: PNG, mid: PNG, right: PNG): PNG {
  const divider = 4;
  const w = left.width;
  const h = left.height;
  const totalW = w * 3 + divider * 2;
  const out = new PNG({ width: totalW, height: h });

  // Purple divider tone so panel boundaries are unmistakable
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 131;
    out.data[i + 1] = 89;
    out.data[i + 2] = 162;
    out.data[i + 3] = 255;
  }

  PNG.bitblt(left, out, 0, 0, w, h, 0, 0);
  PNG.bitblt(mid, out, 0, 0, w, h, w + divider, 0);
  PNG.bitblt(right, out, 0, 0, w, h, (w + divider) * 2, 0);
  return out;
}

function clip(rect: NamedBox, width: number, height: number): NamedBox {
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  const w = Math.min(width, Math.round(rect.x + rect.w)) - x;
  const h = Math.min(height, Math.round(rect.y + rect.h)) - y;
  if (w <= 0 || h <= 0) throw new Error('Region outside the comparison: ' + rect.name);
  return { ...rect, x, y, w, h };
}

function outline(png: PNG, area: NamedBox): void {
  const right = area.x + area.w - 1;
  const bottom = area.y + area.h - 1;
  function mark(x: number, y: number): void {
    png.data.writeUInt32BE(0xff284dff, 4 * (y * png.width + x));
  }
  for (let x = area.x; x <= right; x++) {
    mark(x, area.y);
    mark(x, bottom);
  }
  for (let y = area.y; y <= bottom; y++) {
    mark(area.x, y);
    mark(right, y);
  }
}

export function comparePngBuffers(
  figmaBuf: Buffer,
  implBuf: Buffer,
  outDir: string,
  options: VisualOptions = {},
): VisualDiffResult {
  fs.mkdirSync(outDir, { recursive: true });

  const figmaRaw = PNG.sync.read(figmaBuf);
  const implRaw = PNG.sync.read(implBuf);

  const w = Math.max(figmaRaw.width, implRaw.width);
  const h = Math.max(figmaRaw.height, implRaw.height);

  const figmaPadded = padPng(figmaRaw, w, h);
  const implPadded = padPng(implRaw, w, h);
  const diffPng = new PNG({ width: w, height: h });

  const tileSize = options.tileSize ?? 128;
  const maxDiff = options.maxDiff ?? 15;
  const maxRegionDiff = options.maxRegionDiff ?? maxDiff;
  if (!Number.isFinite(maxDiff) || maxDiff < 0 || maxDiff > 100) throw new Error('Visual threshold must be between 0 and 100');
  if (!Number.isSafeInteger(tileSize) || tileSize < 8) throw new Error('Region size must be an integer of at least 8 pixels');
  if (!Number.isFinite(maxRegionDiff) || maxRegionDiff < 0 || maxRegionDiff > 100) throw new Error('Region threshold must be between 0 and 100');
  const masks = (options.masks ?? []).map(r => clip(r, w, h));
  const excluded = new Uint8Array(w * h);
  for (const mask of masks) {
    for (let y = mask.y; y < mask.y + mask.h; y++) excluded.fill(1, y * w + mask.x, y * w + mask.x + mask.w);
  }
  const maskedPixels = excluded.reduce((sum, value) => sum + value, 0);
  const totalPixels = w * h - maskedPixels;
  if (!totalPixels) throw new Error('Mask covers the entire comparison');
  pixelmatch(
    figmaPadded.data,
    implPadded.data,
    diffPng.data,
    w,
    h,
    { threshold: 0.15, includeAA: false },
  );

  const changed = new Uint8Array(w * h);
  const regionPng = new PNG({ width: w, height: h });
  PNG.bitblt(implPadded, regionPng, 0, 0, w, h, 0, 0);
  let diffPixels = 0;
  for (let p = 0; p < w * h; p++) {
    const offset = p * 4;
    if (excluded[p]) {
      diffPng.data.writeUInt32BE(0x3680c0ff, offset);
      regionPng.data.writeUInt32BE(0x3680c0ff, offset);
    } else if (diffPng.data.readUInt32BE(offset) === 0xff0000ff) {
      changed[p] = 1;
      diffPixels++;
    }
  }
  const plane = {
    stride: w, width: Math.min(figmaRaw.width, implRaw.width), height: Math.min(figmaRaw.height, implRaw.height),
    reference: figmaPadded.data, actual: implPadded.data, excluded, changed,
  };
  const dynamicMap = new Uint8Array(w * h);
  let dynamicPixels = 0, dynamicDiff = 0;
  const areas = (options.dynamicAreas ?? []).map(area => {
    let count = 0, different = 0;
    const x0 = Math.max(0, Math.round(area.x));
    const x1 = Math.min(w, Math.round(area.x + area.w));
    const y0 = Math.max(0, Math.round(area.y));
    const y1 = Math.min(h, Math.round(area.y + area.h));
    for (let y = y0; y < y1; y++) {
      for (let p = y * w + x0; p < y * w + x1; p++) {
        if (excluded[p]) continue;
        count++;
        different += changed[p] ?? 0;
        if (dynamicMap[p]) continue;
        dynamicMap[p] = 1;
        dynamicPixels++;
        dynamicDiff += changed[p] ?? 0;
      }
    }
    const signal = measureSignal(area, plane);
    return { ...area, totalPixels: count, diffPixels: different, ...(signal ? { signal } : {}) };
  });
  const otherPixels = totalPixels - dynamicPixels;
  const otherDiffPixels = diffPixels - dynamicDiff;

  function measure(rect: NamedBox): RegionResult {
    const area = clip(rect, w, h);
    let different = 0;
    let ignored = 0;
    let dynamicDiffPixels = 0;
    for (let y = area.y; y < area.y + area.h; y++) {
      for (let p = y * w + area.x; p < y * w + area.x + area.w; p++) {
        different += changed[p] ?? 0;
        ignored += excluded[p] ?? 0;
        if (dynamicMap[p] && changed[p]) dynamicDiffPixels++;
      }
    }
    const total = area.w * area.h - ignored;
    const failed = different * 100 > maxRegionDiff * total;
    if (failed) outline(regionPng, area);
    return {
      ...area, diffPixels: different, totalPixels: total, maskedPixels: ignored, dynamicDiffPixels,
      diffPercent: total ? Number((different * 100 / total).toFixed(2)) : null,
      status: !total ? 'MASKED' : failed ? 'FAIL' : 'PASS',
    };
  }
  const tiles: RegionResult[] = [];
  for (let y = 0; y < h; y += tileSize) {
    for (let x = 0; x < w; x += tileSize) {
      const id = x + ',' + y;
      tiles.push(measure({ x, y, w: tileSize, h: tileSize, id, name: 'Tile ' + id }));
    }
  }
  const regions = (options.regions ?? []).map(measure);
  const layerEvidence = (options.evidenceTargets ?? []).map(target => measurePixels(target, plane));
  const diffPercent = Number((diffPixels * 100 / totalPixels).toFixed(2));
  const comparePng = buildSideBySide(figmaPadded, implPadded, diffPng);

  const figmaPath = path.join(outDir, 'figma.png');
  const implPath = path.join(outDir, 'impl.png');
  const diffPath = path.join(outDir, 'diff.png');
  const comparePath = path.join(outDir, 'compare.png');
  const regionsPath = path.join(outDir, 'regions.png');

  fs.writeFileSync(figmaPath, PNG.sync.write(figmaRaw));
  fs.writeFileSync(implPath, PNG.sync.write(implRaw));
  fs.writeFileSync(diffPath, PNG.sync.write(diffPng));
  fs.writeFileSync(comparePath, PNG.sync.write(comparePng));
  fs.writeFileSync(regionsPath, PNG.sync.write(regionPng));

  const globalFailure = diffPixels * 100 > maxDiff * totalPixels;
  const sizeMismatch = figmaRaw.width !== implRaw.width || figmaRaw.height !== implRaw.height;
  const localFailure = tiles.some(tile => tile.status === 'FAIL') || regions.some(region => region.status === 'FAIL');
  return {
    status: globalFailure || localFailure || sizeMismatch ? 'FAIL' : 'PASS',
    globalStatus: globalFailure ? 'FAIL' : 'PASS',
    maxDiff,
    sizeMismatch,
    figmaSize: { width: figmaRaw.width, height: figmaRaw.height },
    implSize: { width: implRaw.width, height: implRaw.height },
    comparedSize: { width: w, height: h },
    diffPixels,
    totalPixels,
    diffPercent,
    maskedPixels,
    maskedPercent: Number((maskedPixels * 100 / (w * h)).toFixed(2)),
    masks,
    tileSize,
    maxRegionDiff,
    tiles,
    regions,
    layerEvidence,
    gridBorders: measureGridBorders(options.evidenceTargets ?? [], plane),
    dynamic: {
      areas, totalPixels: dynamicPixels, diffPixels: dynamicDiff, otherPixels, otherDiffPixels,
      otherDiffPercent: otherPixels ? Number((otherDiffPixels * 100 / otherPixels).toFixed(2)) : null,
    },
    files: {
      figma: figmaPath,
      impl: implPath,
      diff: diffPath,
      compare: comparePath,
      regions: regionsPath,
    },
  };
}
