import type { BoxRect, DesignContract } from './contract.ts';
import type { NamedBox, VisualDiffResult } from './png-diff.ts';
import type { PixelPlane } from './pixel-evidence.ts';
import type { CheckFinding } from './verify.ts';

export interface DynamicArea extends BoxRect {
  id: string;
  reason: 'time' | 'value' | 'identifier' | 'counter' | 'signal' | 'explicit';
  signalColor?: string;
}

function textReason(text: string, hint: boolean): DynamicArea['reason'] | undefined {
  const value = text.trim();
  if (/^\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]m)?$/i.test(value)) return 'time';
  if (/^(?:MRN\s*\d+|A-\d+)$/i.test(value)) return 'identifier';
  if (/^(?:\d+\s+(?:waveforms?|numerics?|alarms?|notifications?|items?|high|med|low)|(?:waveforms?|numerics?|alarms?|notifications?|items?)\s*[·:]?\s*\d+(?:\s+of\s+\d+)?)$/i.test(value)) return 'counter';
  if (hint && /\d/.test(value)) return 'value';
}

export function dynamicAreas(contract: DesignContract, explicit: NamedBox[] = []): DynamicArea[] {
  const areas = new Map<string, DynamicArea>();
  for (const text of contract.texts) {
    const reason = textReason(text.text, text.dynamicHint);
    if (reason && text.layerId && text.box) areas.set(text.layerId, { ...text.box, id: text.layerId, reason });
  }
  for (const layer of contract.layers) {
    if (layer.kind !== 'media' || !layer.box || layer.box.w < 60 || layer.box.w < layer.box.h) continue;
    if (/\b(grid|axis|axes|background|icon|legend)\b/i.test(layer.name)) continue;
    if (/\b(wave path|waveforms?|signal|traces?|sparkline|series)\b/i.test(layer.name)
      || /\bsignal\b/i.test(layer.path)) {
      areas.set(layer.id, { ...layer.box, id: layer.id, reason: 'signal', signalColor: layer.color });
    }
  }
  for (const { id, x, y, w, h } of explicit) {
    if (areas.get(id)?.reason !== 'signal') areas.set(id, { id, x, y, w, h, reason: 'explicit' });
  }
  return [...areas.values()];
}

export interface SignalEvidence {
  status: 'present' | 'missing' | 'filled' | 'inconclusive';
  referenceColumns: number;
  actualColumns: number;
}

export function measureSignal(area: DynamicArea, pixels: PixelPlane): SignalEvidence | undefined {
  if (area.reason !== 'signal' || !area.signalColor) return;
  const { x, y, w, h } = area;
  if (x < 0 || y < 0 || x + w > pixels.width || y + h > pixels.height) return;
  const ink = Number.parseInt(area.signalColor.slice(1), 16);
  const red = ink >> 16, green = (ink >> 8) & 255, blue = ink & 255;
  const matches = (image: Buffer, offset: number) => {
    const rgba = image.readUInt32BE(offset);
    return (rgba & 255) === 255 && Math.abs((rgba >>> 24) - red) <= 24
      && Math.abs(((rgba >>> 16) & 255) - green) <= 24 && Math.abs(((rgba >>> 8) & 255) - blue) <= 24;
  };

  // Count occupied columns so a moving trace can change shape. A dot or solid fill is not a trace.
  let referenceColumns = 0, actualColumns = 0, referenceInk = 0, actualInk = 0;
  for (let col = x; col < x + w; col++) {
    const refStart = referenceInk, actualStart = actualInk;
    for (let row = y; row < y + h; row++) {
      const p = row * pixels.stride + col;
      if (pixels.excluded[p]) return;
      if (matches(pixels.reference, p * 4)) referenceInk++;
      if (matches(pixels.actual, p * 4)) actualInk++;
    }
    if (referenceInk > refStart) referenceColumns++;
    if (actualInk > actualStart) actualColumns++;
  }
  const evidence: SignalEvidence = { status: 'inconclusive', referenceColumns, actualColumns };
  if (referenceColumns < w / 2 || referenceInk * 3 > w * h) return evidence;
  if (actualColumns < referenceColumns / 4) evidence.status = 'missing';
  else if (actualInk * 3 > w * h) evidence.status = 'filled';
  else evidence.status = 'present';
  return evidence;
}

export function signalFindings(visual: VisualDiffResult): CheckFinding[] {
  const results: CheckFinding[] = [];
  for (const { id, signal, signalColor } of visual.dynamic.areas) {
    if (!signal || signal.status === 'present' || signal.status === 'inconclusive') continue;
    const issue = signal.status === 'filled' ? 'excessive signal fill' : 'insufficient signal coverage';
    results.push({
      level: 'FAIL', category: 'layer', detail: 'signal', figmaId: id, issues: [issue + ' ' + signalColor],
      message: 'Signal [' + id + '] ' + issue + ' for ' + signalColor + ' ('
        + signal.actualColumns + ' columns vs ' + signal.referenceColumns + ' in the design)',
    });
  }
  return results;
}
