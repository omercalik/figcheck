import type { ContractLayer, DesignContract } from './contract.ts';
import { dynamicAreas } from './dynamic.ts';
import type { LayerMatchEntry, LayerMatchReport, MatchConfidence } from './layer-match.ts';
import type { PixelEvidence } from './pixel-evidence.ts';
import type { VisualDiffResult } from './png-diff.ts';
import type { CheckFinding } from './verify.ts';

const advice = {
  binding: 'Correct the explicit selector or layer ID before checking styles.',
  target: 'Check the target bounds, overflow and available space at this viewport.',
  shift: 'Inspect the parent offset before changing its children.',
  geometry: 'Check dimensions, alignment and spacing on the enclosing layout.',
  grid: 'Check the outer frame. Internal dividers are intact.',
  divider: 'Inspect the indicated row or column divider for gaps or color changes.',
  style: 'Compare the painted control and its computed styles with the design.',
  typography: 'Check the rendered font and shared text styles.',
  content: 'Compare the label, locale and selected UI state.',
  dynamic: 'Repeat with matching data and UI state. Check layout separately.',
  signal: 'Check trace color and coverage after the drawing is ready.',
  match: 'Confirm the layer with --layer-map before editing CSS.',
  media: 'Inspect the icon or graphic and its visible bounds.',
  visual: 'Inspect the highlighted area in regions.png and compare.png.',
  border: 'Check which element draws the visible border before adding another one.',
  symbol: 'Review the fallback font for the visible arrow.',
  identical: 'The images match here. Confirm the computed style before changing CSS.',
};

type Action = keyof typeof advice;
type Priority = 'fix' | 'inspect' | 'review';

export interface Recommendation {
  component: string;
  componentId: string;
  priority: Priority;
  action: Action;
  suggestion: string;
  instanceIds: string[];
  layerIds: string[];
  findingIndexes: number[];
  example: {
    figmaId?: string;
    selector?: string;
    issue: string;
    confidence?: MatchConfidence;
    pixels?: PixelEvidence['status'];
  };
}

function actionFor(finding: CheckFinding, match: LayerMatchEntry | undefined, dynamic: boolean, area?: PixelEvidence): Action {
  if (finding.grid) return 'grid';
  if (finding.detail === 'divider') return 'divider';
  if (finding.detail === 'signal') return 'signal';
  if (finding.detail === 'binding') return 'binding';
  if (finding.category === 'layout' || finding.category === 'responsive') return 'target';
  if (finding.level === 'WARN' && finding.pixelReview) return finding.category === 'typography' ? 'symbol' : 'border';
  if (finding.detail === 'shift') return 'shift';
  if (finding.category === 'visual') return dynamic ? 'dynamic' : 'visual';
  if (finding.category === 'text') return dynamic ? 'dynamic' : 'content';
  if (finding.detail === 'unmatched' || match?.confidence === 'low') return 'match';
  if (finding.detail === 'group' || finding.issues?.some(i => /^(pos |size |padding |gap )/.test(i))) return 'geometry';
  if (match?.kind === 'media') return dynamic ? 'dynamic' : 'media';
  if (area?.status === 'identical' && (match?.method === 'text-geometry' || match?.method === 'container-structure')) return 'identical';
  if (finding.category === 'typography') return 'typography';
  return 'style';
}

function priorityFor(
  action: Action, match: LayerMatchEntry | undefined, area: PixelEvidence | undefined,
): Priority {
  if (action === 'border' || action === 'symbol' || action === 'identical') return 'review';
  if (action === 'binding' || action === 'target' || action === 'grid' || action === 'divider') return 'fix';
  if (action === 'signal' || action === 'match' || action === 'dynamic' || action === 'visual' || match?.confidence === 'low') return 'inspect';
  if (match?.method === 'attribute' || match?.method === 'layer-map') return 'fix';
  if (area && area.status !== 'changed') return 'inspect';
  return match?.confidence === 'high' || (match && area?.status === 'changed') ? 'fix' : 'inspect';
}

export function buildRecommendations(
  contract: DesignContract, findings: CheckFinding[], report?: LayerMatchReport, visual?: VisualDiffResult,
): Recommendation[] {
  const layers = new Map(contract.layers.map(layer => [layer.id, layer]));
  const matches = new Map([...(report?.matches ?? []), ...(report?.combinedText ?? [])].map(m => [m.figmaId, m]));
  const pixels = new Map(visual?.layerEvidence.map(area => [area.id, area]));
  const dynamic = new Set((visual?.dynamic.areas ?? dynamicAreas(contract)).map(area => area.id));
  const grouped = new Map<string, Recommendation>();
  const root = contract.layers.find(layer => layer.kind === 'root');

  function componentFor(layer?: ContractLayer) {
    if (layer?.component) return layer.component;
    const parent = layer?.parentId ? layers.get(layer.parentId) : undefined;
    const group = ((layer?.kind === 'text' || layer?.kind === 'media') && parent?.kind === 'container' ? parent : layer) ?? root;
    const id = group?.id ?? contract.nodeId;
    return { id, name: group?.name ?? contract.name, instanceId: id };
  }

  for (const [index, finding] of findings.entries()) {
    if (finding.known || (finding.level !== 'FAIL' && !finding.pixelReview)) continue;
    for (const id of finding.missingLayerIds ?? [finding.figmaId]) {
      const component = finding.grid
        ? { id: 'grid:' + finding.grid.id, instanceId: finding.grid.id, name: finding.grid.columns + 'x' + finding.grid.rows + ' grid' }
        : componentFor(id ? layers.get(id) : undefined);
      const match = id ? matches.get(id) : undefined;
      const area = id ? pixels.get(id) : undefined;
      const changing = id ? dynamic.has(id) : Boolean(visual && !visual.sizeMismatch
        && visual.diffPixels && visual.dynamic.diffPixels === visual.diffPixels);
      const action = actionFor(finding, match, changing, area);
      const priority = priorityFor(action, match, area);
      const key = [component.id, action, priority].join('|');
      let group = grouped.get(key);
      if (!group) {
        const issue = finding.issues?.find(i => action === 'geometry' ? /^(pos |size |padding |gap )/.test(i) : !finding.pixelReview?.includes(i))
          ?? (finding.missingLayerIds ? 'Static label not matched' : finding.message);
        group = {
          component: component.name, componentId: component.id, priority, action,
          suggestion: advice[action], layerIds: [], instanceIds: [], findingIndexes: [],
          example: {
            figmaId: id, issue, confidence: match?.confidence, pixels: area?.status,
            selector: action === 'style' || action === 'border' || (action === 'geometry' && /^(padding |gap )/.test(issue))
              ? match?.styleSource?.selector ?? finding.domSelector : finding.domSelector,
          },
        };
        grouped.set(key, group);
      }
      if (!group.instanceIds.includes(component.instanceId)) group.instanceIds.push(component.instanceId);
      if (id && !group.layerIds.includes(id)) group.layerIds.push(id);
      if (group.findingIndexes.at(-1) !== index) group.findingIndexes.push(index);
    }
  }
  const rank = { fix: 0, inspect: 1, review: 2 };
  const order: Action[] = ['binding', 'target', 'shift', 'geometry', 'grid', 'divider', 'style', 'typography', 'content', 'media', 'visual', 'signal', 'dynamic', 'match', 'border', 'symbol', 'identical'];
  return [...grouped.values()].sort((a, b) => rank[a.priority] - rank[b.priority]
    || order.indexOf(a.action) - order.indexOf(b.action)
    || b.instanceIds.length - a.instanceIds.length || b.layerIds.length - a.layerIds.length
    || b.findingIndexes.length - a.findingIndexes.length);
}
