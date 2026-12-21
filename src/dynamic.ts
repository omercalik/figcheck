import type { BoxRect, DesignContract } from './contract.ts';
import type { NamedBox } from './png-diff.ts';

export interface DynamicArea extends BoxRect {
  id: string;
  reason: 'time' | 'value' | 'identifier' | 'counter' | 'signal' | 'explicit';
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
      areas.set(layer.id, { ...layer.box, id: layer.id, reason: 'signal' });
    }
  }
  for (const { id, x, y, w, h } of explicit) areas.set(id, { id, x, y, w, h, reason: 'explicit' });
  return [...areas.values()];
}
