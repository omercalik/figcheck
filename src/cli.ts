#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseFigmaInput, normalizeNodeId } from './url.ts';
import {
  clearCache,
  downloadBinary,
  fetchFigmaImages,
  fetchFigmaNode,
  getCacheDir,
  isCacheFile,
  type FigmaNode,
} from './figma-api.ts';
import {
  applyTokens,
  buildTokenMaps,
  collapseRepeats,
  collectAssets,
  type CollapseNames,
  type IrNode,
  renderDsl,
  renderTokenHeader,
} from './ir.ts';
import { diffRawIr, formatDiff } from './diff.ts';
import { buildDesignContract } from './contract.ts';
import { formatVerifyReport, runVerify } from './verify.ts';
import { appendUsageEntry, publicMessage, type UsageLogRecord } from './usage-log.ts';
import { loadBaseline } from './baseline.ts';
import { boolFlag, numberFlag, parseArgs, parseWidths, strFlag } from './options.ts';
import { designViewport, regionKeys, selectDesign, selectDiffPairs } from './regions.ts';
import { visualRegions, withVerificationRun } from './verification-run.ts';


function loadComponentMap(mapPath: string | undefined): Record<string, string> | undefined {
  const target = mapPath || (fs.existsSync('figma-map.json') ? 'figma-map.json' : undefined);
  if (!target) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function loadLayerMap(mapPath: string | undefined): Record<string, string> | undefined {
  if (!mapPath) return undefined;
  const raw: unknown = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid layer map JSON in "${mapPath}": expected an object mapping Figma node ID/name/path to CSS selector.`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k.trim() || typeof v !== 'string' || !v.trim()) throw new Error('Expected a non-empty layer key and CSS selector');
    out[k.trim()] = v.trim();
  }
  return out;
}

function buildCollapseSet(flags: Map<string, string | boolean>): CollapseNames {
  if (boolFlag(flags, 'no-collapse-chrome')) return new Set();
  const custom = strFlag(flags, 'collapse');
  if (custom) {
    return new Set(custom.split(',').map((s) => s.trim()).filter(Boolean));
  }
  return 'chrome';
}

function renderOutline(doc: FigmaNode, fileName: string, version: string): string {
  const lines: string[] = [
    `# OUTLINE | ${fileName} (v${version})`,
    `Root: [${doc.type}] ${doc.id} "${doc.name}" | children=${doc.children?.length ?? 0}`,
    '',
  ];

  const texts: Array<{ y: number; id: string; name: string; text: string }> = [];
  const screens: Array<{ x: number; y: number; w: number; h: number; id: string; name: string; kids: string[] }> = [];
  const others: Array<{ id: string; type: string; name: string; w: number; h: number }> = [];

  for (const c of doc.children ?? []) {
    if (c.visible === false) continue;
    const b = c.absoluteBoundingBox;
    const x = Math.round(b?.x ?? 0);
    const y = Math.round(b?.y ?? 0);
    const w = Math.round(b?.width ?? 0);
    const h = Math.round(b?.height ?? 0);
    if (c.type === 'TEXT') {
      texts.push({ y, id: c.id, name: c.name, text: (c.characters ?? '').replace(/\s+/g, ' ').trim() });
    } else if ((c.type === 'FRAME' || c.type === 'COMPONENT' || c.type === 'INSTANCE') && w >= 600) {
      screens.push({
        x, y, w, h, id: c.id, name: c.name,
        kids: (c.children ?? []).map((ch) => `${ch.type}:${ch.name}`),
      });
    } else {
      others.push({ id: c.id, type: c.type, name: c.name, w, h });
    }
  }

  if (texts.length > 0) {
    lines.push(`## Scenario / Section Notes (${texts.length})`);
    for (const t of texts.sort((a, b) => a.y - b.y)) {
      lines.push(`- [${t.id}] ${t.name}: "${t.text}"`);
    }
    lines.push('');
  }

  if (screens.length > 0) {
    const rows = new Map<number, typeof screens>();
    for (const s of screens) {
      const ry = Math.round(s.y / 250) * 250;
      const list = rows.get(ry) ?? [];
      list.push(s);
      rows.set(ry, list);
    }
    lines.push(`## Frames (${screens.length})`);
    let rIdx = 1;
    for (const [, list] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
      list.sort((a, b) => a.x - b.x);
      lines.push(`\nRow ${rIdx++} (${list.length}):`);
      for (const s of list) {
        lines.push(`  ${s.id} | ${s.w}x${s.h} | ${s.name}`);
      }
    }
    const first = screens[0];
    if (first && first.kids.length > 0) {
      lines.push(`\nSample top-level regions (${first.id}): ${first.kids.join(' | ')}`);
    }
  }
  if (others.length || !screens.length) {
    lines.push(`## Other direct children (${others.length})`);
    for (const o of others) {
      lines.push(`- [${o.type}] ${o.id} "${o.name}" ${o.w}x${o.h}`);
    }
  }

  return lines.join('\n');
}

function printHelp(): void {
  console.log(`figcheck — Token-efficient Figma compiler, state differ & Playwright verifier

Usage:
  figcheck outline <figma-url> [--depth 2] [--refresh]
  figcheck spec    <figma-url> [--only <names,paths,ids>] [--geometry] [--contract <file.json>] [--out <file>] [--map <figma-map.json>]
  figcheck diff    <base-url> <target-url-or-nodeId> [--only <names>]
  figcheck assets  <figma-url> --out <dir> [--icons-only] [--only <names>]
  figcheck verify  <figma-url> --app <url> [--selector <css>] [--only <region>] [--viewport 1440x1024] [--layer-map <file.json>]
                   [--out <dir>] [--widths 1366,1920,2560] [--wait 1500] [--wait-for <css>] [--no-visual] [--all-findings] [--max-diff 15]
                   [--region-size 128] [--max-region-diff 15] [--regions <names,ids>] [--mask <names,ids>]
                   [--dynamic <names,ids>]  Classify changing content without masking pixels.
                   [--baseline <report.json>]  Fail only on differences that this accepted report does not contain.
  Data options:    [--version <design-version>] [--refresh | --offline] (assets requires network)
  Selection:       [--no-collapse-chrome | --collapse <names>]
  figcheck cache   info | clear

Verify writes a current verify-report.json and isolated artifacts in runs/<run-id>/.
Exit codes: 0 completed, 1 design differences (only new ones with --baseline), 2 invalid input or execution error.

Environment:
  FIGMA_ACCESS_TOKEN  Read-only Figma Personal Access Token (env or Windows User env)
  FIGCHECK_CACHE_DIR  Optional custom cache directory
  FIGCHECK_USAGE_REPORT  Optional private file for local statistics
  FIGCHECK_NO_LOG     Set to 1 to disable usage logging`);
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const cmd = rawArgv[0] ?? 'help';
  const startedAt = Date.now();
  const logMeta: Omit<UsageLogRecord, 'cmd' | 'status' | 'durationMs'> = {};

  const flushLog = (status: UsageLogRecord['status']): void => {
    try {
      const reportPath = appendUsageEntry({
        cmd,
        status,
        durationMs: Date.now() - startedAt,
        ...logMeta,
      });
      if (reportPath) {
        console.error('[figcheck] Wrote local usage statistics.');
      }
    } catch {
      // Never fail a user command if usage logging fails
    }
  };

  try {
    const parsed = parseArgs(rawArgv);
    const { positionals, flags } = parsed;
    const refresh = boolFlag(flags, 'refresh');
    const offline = boolFlag(flags, 'offline');
    const version = strFlag(flags, 'version');
    const fetchOptions = { refresh, offline, version };
    const only = strFlag(flags, 'only');
    const onlyList = only ? regionKeys(only) : [];
    if (parsed.cmd === 'help') {
      printHelp();
      return;
    }

    if (cmd === 'cache') {
      const sub = positionals[0] || 'info';
      if (sub !== 'clear' && sub !== 'info') throw new Error('Expected cache info or cache clear');
      if (sub === 'clear') {
        const res = clearCache();
        console.log(`Cleared ${res.removedFiles} cached file(s) (${(res.freedBytes / 1024 / 1024).toFixed(2)} MB freed).`);
      } else {
        const dir = getCacheDir();
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(isCacheFile) : [];
        let bytes = 0;
        for (const f of files) {
          const st = fs.statSync(path.join(dir, f));
          if (st.isFile()) bytes += st.size;
        }
        console.log(`Cache dir: ${dir}\nFiles: ${files.length} | Size: ${(bytes / 1024 / 1024).toFixed(2)} MB`);
      }
      return;
    }

    if (cmd === 'outline') {
      const input = positionals[0];
      if (!input) throw new Error('Missing <figma-url>.');
      const ref = parseFigmaInput(input);
      if (!ref.nodeId) throw new Error('Figma URL must include a node-id parameter.');
      const depth = numberFlag(flags, 'depth', 1, 1000) ?? 2;
      const { entry, fromCache, rawBytes } = await fetchFigmaNode(ref.fileKey, ref.nodeId, { ...fetchOptions, depth });
      const out = renderOutline(entry.document, entry.fileName, entry.version);
      console.log(out);
      console.error(`\n[figcheck outline | cache=${fromCache ? 'hit' : 'miss'} | ~${Math.round(out.length / 4)} est. tokens]`);
      logMeta.cacheHit = fromCache;
      logMeta.rawBytes = rawBytes;
      logMeta.outputChars = out.length;
      flushLog('ok');
      return;
    }

    if (cmd === 'spec') {
      const input = positionals[0];
      if (!input) throw new Error('Missing <figma-url>.');
      const ref = parseFigmaInput(input);
      if (!ref.nodeId) throw new Error('Figma URL must include a node-id parameter.');

      const { entry, fromCache, rawBytes } = await fetchFigmaNode(ref.fileKey, ref.nodeId, fetchOptions);
      const collapseNames = buildCollapseSet(flags);
      const componentMap = loadComponentMap(strFlag(flags, 'map'));
      const geometry = boolFlag(flags, 'geometry');
      const scopedRaw = selectDesign(entry.document, onlyList, { collapseNames, componentMap, preserveWrappers: geometry });

      const contractPath = strFlag(flags, 'contract');
      if (contractPath) {
        const contract = buildDesignContract(ref.fileKey, scopedRaw.k === 'repeat' ? ref.nodeId : scopedRaw.id, scopedRaw);
        contract.viewport = designViewport(entry.document);
        contract.frameId = ref.nodeId;
        contract.version = entry.version;
        contract.lastModified = entry.lastModified;
        fs.mkdirSync(path.dirname(path.resolve(contractPath)), { recursive: true });
        fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
      }

      const collapsed = geometry ? scopedRaw : collapseRepeats(scopedRaw);
      const toks = buildTokenMaps([collapsed]);
      const tokenized = applyTokens(collapsed, toks);
      const origin = geometry && scopedRaw.k !== 'repeat' ? { x: scopedRaw.x ?? 0, y: scopedRaw.y ?? 0 } : undefined;
      const dsl = renderTokenHeader(toks) + renderDsl(tokenized, 0, origin);

      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(outPath, dsl, 'utf8');
        console.log(`Wrote DSL to ${outPath}`);
      } else {
        console.log(dsl);
      }

      const estTok = Math.round(dsl.length / 4);
      const rawTok = Math.round(rawBytes / 4);
      const pct = rawBytes > 0 ? (100 - (dsl.length / rawBytes) * 100).toFixed(2) : '0';
      console.error(`\n[figcheck spec | cache=${fromCache ? 'hit' : 'miss'} | raw ~${rawTok.toLocaleString()} -> DSL ~${estTok.toLocaleString()} est. tokens (-${pct}%)]`);
      logMeta.cacheHit = fromCache;
      logMeta.rawBytes = rawBytes;
      logMeta.outputChars = dsl.length;
      flushLog('ok');
      return;
    }

    if (cmd === 'diff') {
      const baseInput = positionals[0];
      const targetInput = positionals[1];
      if (!baseInput || !targetInput) throw new Error('Usage: figcheck diff <base-url> <target-url-or-nodeId>');

      const baseRef = parseFigmaInput(baseInput);
      if (!baseRef.nodeId) throw new Error('Base URL must include a node-id.');

      const targetRef = /^@?https?:\/\//.test(targetInput) || /^[\w-]{11,}:/.test(targetInput)
        ? parseFigmaInput(targetInput)
        : { fileKey: baseRef.fileKey, nodeId: normalizeNodeId(targetInput) };
      if (!targetRef.nodeId) throw new Error('Target must specify a node-id.');

      const collapseNames = buildCollapseSet(flags);
      const baseRes = await fetchFigmaNode(baseRef.fileKey, baseRef.nodeId, fetchOptions);
      const sameFile = targetRef.fileKey === baseRef.fileKey;
      const targetRes = await fetchFigmaNode(targetRef.fileKey, targetRef.nodeId, {
        ...fetchOptions, version: sameFile ? baseRes.entry.version : version,
      });
      if (sameFile && (!baseRes.entry.version || baseRes.entry.version !== targetRes.entry.version)) {
        throw new Error('Cannot compare frames without a common design version');
      }
      const baseDoc = baseRes.entry.document;
      const targetDoc = targetRes.entry.document;
      const pairs = selectDiffPairs(baseDoc, targetDoc, onlyList, collapseNames);
      const toks = buildTokenMaps(pairs.flatMap(pair => [pair.before, pair.after].filter((n): n is IrNode => !!n)));
      const entries = pairs.flatMap(({ key, parents, before, after }) => {
        if (!before) return [{ op: '+' as const, path: key, detail: 'Region found only on target' }];
        if (!after) return [{ op: '-' as const, path: key, detail: 'Region found only on base' }];
        return diffRawIr(applyTokens(before, toks), applyTokens(after, toks), key, parents);
      });
      const body = formatDiff(entries);
      const usedTokens = new Set(body.match(/\$[ct]\d+/g) ?? []);
      const headerLines: string[] = [];
      if (usedTokens.size > 0) {
        const usedColors = [...toks.colorMap.entries()].filter(([, k]) => usedTokens.has(k)).map(([v, k]) => `${k}=${v}`);
        const usedTypos = [...toks.typoMap.entries()].filter(([, k]) => usedTokens.has(k)).map(([v, k]) => `${k}="${v}"`);
        if (usedColors.length > 0 || usedTypos.length > 0) {
          headerLines.push('# TOKENS');
          if (usedColors.length > 0) headerLines.push(`colors: ${usedColors.join(' ')}`);
          if (usedTypos.length > 0) headerLines.push(`typo: ${usedTypos.join(' | ')}`);
        }
      }
      const text = [
        `# DIFF | ${baseRef.nodeId} ("${baseRes.entry.document.name}") -> ${targetRef.nodeId} ("${targetRes.entry.document.name}")`,
        'Versions: ' + baseRes.entry.version + ' -> ' + targetRes.entry.version,
        ...headerLines,
        body,
      ].join('\n');

      console.log(text);
      console.error(`\n[figcheck diff | ${entries.length} changes | ~${Math.round(text.length / 4)} est. tokens]`);
      logMeta.cacheHit = baseRes.fromCache && targetRes.fromCache;
      logMeta.rawBytes = baseRes.rawBytes + targetRes.rawBytes;
      logMeta.outputChars = text.length;
      logMeta.changes = entries.length;
      flushLog('ok');
      return;
    }

    if (cmd === 'assets') {
      const input = positionals[0];
      const outDir = strFlag(flags, 'out');
      if (!input || !outDir) throw new Error('Usage: figcheck assets <figma-url> --out <dir>');
      const targetOutDir: string = outDir;
      const ref = parseFigmaInput(input);
      if (!ref.nodeId) throw new Error('Figma URL must include a node-id.');

      const { entry, fromCache } = await fetchFigmaNode(ref.fileKey, ref.nodeId, fetchOptions);
      if (!entry.version) throw new Error('Cannot export assets without a design version');
      const rawIr = selectDesign(entry.document, onlyList, { collapseNames: buildCollapseSet(flags) });

      const iconsOnly = boolFlag(flags, 'icons-only');
      const allAssets = collectAssets(rawIr).filter((a) => !iconsOnly || a.kind === 'icon');
      const svgTargets = allAssets.filter((a) => a.format === 'svg');
      const pngTargets = allAssets.filter((a) => a.format === 'png');

      fs.mkdirSync(targetOutDir, { recursive: true });
      const manifest: Array<{ id: string; name: string; file: string; hash: string; size?: string }> = [];
      const hashToFile = new Map<string, string>();
      const duplicateIds: string[] = [];
      const failures: Array<{ id: string; reason: string }> = [];

      async function exportBatch(targets: typeof allAssets, fmt: 'svg' | 'png'): Promise<void> {
        const batchSize = 40;
        for (let i = 0; i < targets.length; i += batchSize) {
          const chunk = targets.slice(i, i + batchSize);
          let urlMap: Map<string, string>;
          try {
            urlMap = await fetchFigmaImages(ref.fileKey, chunk.map(c => c.id), fmt, fmt === 'png' ? 2 : 1, entry.version);
          } catch (error) {
            const reason = publicMessage(error instanceof Error ? error.message : String(error));
            failures.push(...chunk.map(({ id }) => ({ id, reason })));
            continue;
          }
          for (const item of chunk) {
            const url = urlMap.get(item.id);
            if (!url) {
              failures.push({ id: item.id, reason: 'No image URL returned by Figma' });
              continue;
            }
            let buf: Buffer;
            try {
              buf = await downloadBinary(url);
              if (!buf.length) throw new Error('Empty image response');
            } catch (error) {
              failures.push({ id: item.id, reason: publicMessage(error instanceof Error ? error.message : String(error)) });
              continue;
            }
            const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
            let fileName = hashToFile.get(hash);
            if (!fileName) {
              const safeName = item.name.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'asset';
              fileName = `${safeName}-${hash}.${fmt}`;
              fs.writeFileSync(path.join(targetOutDir, fileName), buf);
              hashToFile.set(hash, fileName);
            } else {
              duplicateIds.push(item.id);
            }
            manifest.push({ id: item.id, name: item.name, file: fileName, hash, size: item.size });
          }
        }
      }

      await exportBatch(svgTargets, 'svg');
      await exportBatch(pngTargets, 'png');
      fs.writeFileSync(path.join(targetOutDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      console.log(`Exported ${hashToFile.size} unique asset(s) (${manifest.length} total refs) to ${targetOutDir}`);
      logMeta.cacheHit = fromCache;
      logMeta.assets = { unique: hashToFile.size, references: manifest.length };
      const result = {
        version: entry.version, requested: allAssets.length, exported: manifest.length, unique: hashToFile.size,
        deduplicated: duplicateIds.length, duplicateIds, failures,
      };
      fs.writeFileSync(path.join(targetOutDir, 'asset-report.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
      if (failures.length) throw new Error(failures.length + '/' + allAssets.length + ' assets failed. See asset-report.json.');
      flushLog('ok');
      return;
    }

    if (cmd === 'verify') {
      const input = positionals[0];
      const appUrl = strFlag(flags, 'app');
      if (!input || !appUrl) throw new Error('Usage: figcheck verify <figma-url> --app <http://...> [--selector <css>] [--out <dir>]');

      const ref = parseFigmaInput(input);
      if (!ref.nodeId) throw new Error('Figma URL must include a node-id.');

      const outDir = strFlag(flags, 'out') || path.join(process.cwd(), '.figcheck-verify');
      const frameId = ref.nodeId;
      const baseline = loadBaseline(strFlag(flags, 'baseline'), outDir);
      const report = await withVerificationRun(outDir, async (dir, runId) => {
        if (onlyList.length > 1) throw new Error('--only must select one Figma layer when verifying');
        const { entry, fromCache } = await fetchFigmaNode(ref.fileKey, frameId, fetchOptions);
        if (!entry.version && !boolFlag(flags, 'no-visual')) throw new Error('Cannot compare an image without a design version');
        const scoped = selectDesign(entry.document, onlyList, { collapseNames: buildCollapseSet(flags) });
        if (scoped.k === 'repeat') throw new Error('Expected a single uncompressed region');
        const contract = buildDesignContract(ref.fileKey, scoped.id, scoped);
        contract.viewport = designViewport(entry.document, strFlag(flags, 'viewport'));
        contract.frameId = frameId;
        contract.version = entry.version;
        contract.lastModified = entry.lastModified;
        fs.writeFileSync(path.join(dir, 'contract.json'), JSON.stringify(contract, null, 2) + '\n', 'utf8');
        const maxDiff = numberFlag(flags, 'max-diff', 0, 100, false) ?? 15;
        logMeta.cacheHit = fromCache;
        return runVerify(contract, {
          appUrl, selector: strFlag(flags, 'selector'), outDir: dir, runId,
          widths: parseWidths(strFlag(flags, 'widths')),
          waitMs: numberFlag(flags, 'wait', 0, 300000),
          waitFor: strFlag(flags, 'wait-for'),
          noVisual: boolFlag(flags, 'no-visual'),
          refresh, offline, version: entry.version, fromCache, maxDiff,
          baseline,
          layerMap: loadLayerMap(strFlag(flags, 'layer-map')),
          dynamicRegions: visualRegions(contract, strFlag(flags, 'dynamic')),
          visualOptions: {
            maxRegionDiff: numberFlag(flags, 'max-region-diff', 0, 100, false) ?? maxDiff,
            tileSize: numberFlag(flags, 'region-size', 8, 32768) ?? 128,
            regions: visualRegions(contract, strFlag(flags, 'regions')),
            masks: visualRegions(contract, strFlag(flags, 'mask')),
          },
        });
      });

      const formatted = formatVerifyReport(report, boolFlag(flags, 'all-findings'));
      console.log(formatted);
      console.log('Report: ' + path.resolve(outDir, 'verify-report.json'));
      logMeta.outputChars = formatted.length;
      const lm = report.layerMatching?.summary;
      logMeta.verification = {
        ...report.summary, known: report.baseline?.known, matched: lm?.matched, total: lm?.totalFigmaLayers, diffPercent: report.visual?.diffPercent,
      };
      flushLog(report.status === 'differences' ? 'differences' : 'ok');
      if (report.status === 'differences') {
        process.exitCode = 1;
      }
      return;
    }

    throw new Error(`Unknown command "${cmd}". Run "figcheck help" for usage.`);
  } catch (err: unknown) {
    flushLog('error');
    throw err;
  }
}

main().catch((err: unknown) => {
  console.error('Error: ' + publicMessage(err instanceof Error ? err.message : String(err)));
  process.exitCode = 2;
});
