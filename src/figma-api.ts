import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export interface FigmaColor {
  r: number;
  g: number;
  b: number;
  a?: number;
}

export interface FigmaPaint {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: FigmaColor;
  gradientStops?: Array<{ color: FigmaColor }>;
}

export interface FigmaTypeStyle {
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  lineHeightPx?: number;
  letterSpacing?: number;
  textAlignHorizontal?: string;
}

export interface FigmaBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  opacity?: number;
  characters?: string;
  componentId?: string;
  layoutMode?: string;
  itemSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  cornerRadius?: number;
  strokeWeight?: number;
  fills?: FigmaPaint[];
  strokes?: FigmaPaint[];
  style?: FigmaTypeStyle;
  absoluteBoundingBox?: FigmaBox;
  absoluteRenderBounds?: FigmaBox | null;
  children?: FigmaNode[];
}

export interface CachedNodeEntry {
  fileKey: string;
  nodeId: string;
  fileName: string;
  version: string;
  lastModified: string;
  depth?: number;
  document: FigmaNode;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFigmaNode(value: unknown): value is FigmaNode {
  return isRecord(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

export function getCacheDir(): string {
  const base = process.env.FIGCHECK_CACHE_DIR
    ? path.resolve(process.env.FIGCHECK_CACHE_DIR, 'figcheck-v1')
    : (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'figcheck', 'cache') : path.join(os.homedir(), '.cache', 'figcheck'));
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function readWindowsUserEnv(name: string): string {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = out.match(new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`));
    return match?.[1]?.trim() ?? '';
  } catch {
    return '';
  }
}

export function resolveFigmaToken(): string {
  const names = ['FIGMA_ACCESS_TOKEN', 'FIGMA_TOKEN', 'FIGMA_API_KEY'];
  for (const name of names) {
    const val = process.env[name];
    if (val && val.trim()) return val.trim();
  }
  for (const name of names) {
    const val = readWindowsUserEnv(name);
    if (val) return val;
  }
  throw new Error('FIGMA_ACCESS_TOKEN is not set. Set it in your User environment variables.');
}

class PermanentApiError extends Error {}

async function fetchWithRetry(url: string, token: string, retries = 3): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      // Connection: close avoids undici keep-alive resets on large Figma payloads
      const res = await fetch(url, {
        headers: { 'X-Figma-Token': token, Connection: 'close' },
        signal: AbortSignal.timeout(60000),
      });
      if (res.status === 429 && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after') || 2);
        if (retryAfter > 60) throw new PermanentApiError('Figma rate limit, retry in ' + retryAfter + ' seconds');
        await new Promise((r) => setTimeout(r, (Number.isFinite(retryAfter) ? Math.max(retryAfter, 2) : 2) * 1000));
        continue;
      }
      if (!res.ok) {
        const message = 'Figma API HTTP ' + res.status;
        if (res.status < 500 && res.status !== 408 && res.status !== 429) throw new PermanentApiError(message);
        throw new Error(message);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (err instanceof PermanentApiError) throw err;
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function isCacheFile(name: string): boolean {
  return /^[a-zA-Z0-9_-]+__I?\d+_\d+(?:_\d+_\d+)*(?:-(?:full|d\d+)(?:-v[\w-]+)?\.json|(?:-bounds)?(?:(?:-pinned)?-v[\w-]+)?\.png)$/.test(name);
}

export function cacheAvailable(p: string, offline = false): boolean {
  if (!fs.existsSync(p)) {
    if (offline) throw new Error(`Offline cache miss: ${path.basename(p)}`);
    return false;
  }
  const age = Date.now() - fs.statSync(p).mtimeMs;
  return offline || (age >= -1000 && age < 3600000);
}

function cachePath(fileKey: string, nodeId: string, depth?: number, version?: string): string {
  if (!/^[\w-]+$/.test(fileKey)) throw new Error('Invalid Figma file key');
  const safeNode = nodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (version && !/^[\w-]+$/.test(version)) throw new Error('Invalid Figma version');
  const suffix = (depth !== undefined ? `-d${depth}` : '-full') + (version ? '-v' + version : '');
  return path.join(getCacheDir(), `${fileKey}__${safeNode}${suffix}.json`);
}

export function readCachedNode(fileKey: string, nodeId: string, depth?: number, version?: string): CachedNodeEntry | null {
  const p = cachePath(fileKey, nodeId, depth, version);
  if (!fs.existsSync(p)) return null;
  const raw: unknown = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!isRecord(raw) || !isFigmaNode(raw.document)) return null;
  if (raw.document.id !== nodeId || (raw.fileKey && raw.fileKey !== fileKey) || (raw.nodeId && raw.nodeId !== nodeId)
    || (version && raw.version !== version)) return null;
  return {
    fileKey: typeof raw.fileKey === 'string' ? raw.fileKey : fileKey,
    nodeId: typeof raw.nodeId === 'string' ? raw.nodeId : nodeId,
    fileName: typeof raw.fileName === 'string' ? raw.fileName : '',
    version: typeof raw.version === 'string' ? raw.version : '',
    lastModified: typeof raw.lastModified === 'string' ? raw.lastModified : '',
    depth: typeof raw.depth === 'number' ? raw.depth : depth,
    document: raw.document,
  };
}

export interface FetchNodeOptions {
  depth?: number;
  version?: string;
  refresh?: boolean;
  offline?: boolean;
}

export async function fetchFigmaNode(
  fileKey: string,
  nodeId: string,
  opts: FetchNodeOptions = {},
): Promise<{ entry: CachedNodeEntry; fromCache: boolean; rawBytes: number }> {
  const p = cachePath(fileKey, nodeId, opts.depth, opts.version);
  if (!opts.refresh) {
    const versions = opts.version ? [opts.version, undefined] : [undefined];
    for (const version of versions) {
      const candidate = cachePath(fileKey, nodeId, opts.depth, version);
      if (!fs.existsSync(candidate) || !(opts.offline || opts.version || cacheAvailable(candidate))) continue;
      const cached = readCachedNode(fileKey, nodeId, opts.depth, version);
      if (cached && (!opts.version || cached.version === opts.version)) {
        return { entry: cached, fromCache: true, rawBytes: fs.statSync(candidate).size };
      }
    }
  }
  if (opts.offline) throw new Error('Offline cache miss or version mismatch: ' + path.basename(p));
  const token = resolveFigmaToken();
  const params = new URLSearchParams({ ids: nodeId });
  if (opts.depth !== undefined) params.set('depth', String(opts.depth));
  if (opts.version) params.set('version', opts.version);
  const url = 'https://api.figma.com/v1/files/' + encodeURIComponent(fileKey) + '/nodes?' + params;
  const buf = await fetchWithRetry(url, token);
  const parsed: unknown = JSON.parse(buf.toString('utf8'));
  if (!isRecord(parsed) || !isRecord(parsed.nodes)) {
    throw new Error(`Unexpected Figma API response for ${fileKey} ${nodeId}`);
  }
  const nodeWrapper = parsed.nodes[nodeId];
  if (!isRecord(nodeWrapper) || !isFigmaNode(nodeWrapper.document) || nodeWrapper.document.id !== nodeId) {
    throw new Error(`Node "${nodeId}" not found in file "${fileKey}"`);
  }

  const entry: CachedNodeEntry = {
    fileKey,
    nodeId,
    fileName: typeof parsed.name === 'string' ? parsed.name : '',
    version: typeof parsed.version === 'string' ? parsed.version : '',
    lastModified: typeof parsed.lastModified === 'string' ? parsed.lastModified : '',
    depth: opts.depth,
    document: nodeWrapper.document,
  };
  if (opts.version && entry.version !== opts.version) throw new Error('Figma returned an unexpected design version');
  const serialized = JSON.stringify(entry);
  fs.writeFileSync(p, serialized, 'utf8');
  return { entry, fromCache: false, rawBytes: buf.length };
}

export async function fetchFigmaImages(
  fileKey: string,
  nodeIds: string[],
  format: 'png' | 'svg' = 'png',
  scale = 1,
  version?: string,
  absoluteBounds = false,
): Promise<Map<string, string>> {
  if (nodeIds.length === 0) return new Map();
  const token = resolveFigmaToken();
  const params = new URLSearchParams({ ids: nodeIds.join(','), format });
  if (format === 'png') params.set('scale', String(scale));
  if (version) params.set('version', version);
  if (absoluteBounds) params.set('use_absolute_bounds', 'true');
  const url = 'https://api.figma.com/v1/images/' + encodeURIComponent(fileKey) + '?' + params;
  const buf = await fetchWithRetry(url, token);
  const parsed: unknown = JSON.parse(buf.toString('utf8'));
  const result = new Map<string, string>();
  if (isRecord(parsed) && isRecord(parsed.images)) {
    for (const [id, imgUrl] of Object.entries(parsed.images)) {
      if (typeof imgUrl === 'string' && imgUrl) {
        result.set(id, imgUrl);
      }
    }
  }
  return result;
}

export async function downloadBinary(url: string, retries = 3): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { Connection: 'close' }, signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Asset download HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function clearCache(): { removedFiles: number; freedBytes: number } {
  const dir = getCacheDir();
  if (!fs.existsSync(dir)) return { removedFiles: 0, freedBytes: 0 };
  let removedFiles = 0;
  let freedBytes = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!isCacheFile(name)) continue;
    const full = path.join(dir, name);
    const st = fs.lstatSync(full);
    if (st.isFile()) {
      freedBytes += st.size;
      fs.unlinkSync(full);
      removedFiles++;
    }
  }
  return { removedFiles, freedBytes };
}
