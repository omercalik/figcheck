export interface FigmaRef {
  fileKey: string;
  nodeId?: string;
}

export function normalizeNodeId(raw: string): string {
  const trimmed = raw.trim();
  if (/^\d+-\d+$/.test(trimmed)) {
    return trimmed.replace('-', ':');
  }
  return trimmed;
}

export function parseFigmaInput(input: string): FigmaRef {
  const trimmed = input.trim().replace(/^@/, '');

  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 10) {
      return {
        fileKey: trimmed.slice(0, colonIdx),
        nodeId: normalizeNodeId(trimmed.slice(colonIdx + 1)),
      };
    }
    throw new Error('Expected a Figma URL or fileKey:nodeId.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Figma URL.');
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  // /design/:fileKey/branch/:branchKey/:fileName or /design/:fileKey/:fileName or /file/:fileKey/:fileName
  const kindIdx = segments.findIndex((s) => s === 'design' || s === 'file');
  if (kindIdx === -1 || !segments[kindIdx + 1]) {
    throw new Error('Unsupported Figma URL path. Expected /design/:fileKey/... or /file/:fileKey/...');
  }

  let fileKey = segments[kindIdx + 1] ?? '';
  if (segments[kindIdx + 2] === 'branch' && segments[kindIdx + 3]) {
    fileKey = segments[kindIdx + 3] ?? fileKey;
  }

  const rawNodeId = parsed.searchParams.get('node-id');
  const nodeId = rawNodeId ? normalizeNodeId(rawNodeId) : undefined;
  return { fileKey, nodeId };
}
