import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DesignContract } from './contract.ts';
import type { VerifyReport } from './verify.ts';
import { publicMessage } from './usage-log.ts';
import { resolveRegion, regionKeys } from './regions.ts';
import type { NamedBox } from './png-diff.ts';

export function visualRegions(contract: DesignContract, keys?: string): NamedBox[] {
  if (!keys) return [];
  const regions = [
    ...contract.layers,
    ...contract.texts.flatMap(t => t.dynamicHint && t.layerId && t.box
      ? [{ id: t.layerId, name: 'Dynamic ' + t.layerId, path: t.layerId, box: t.box }] : []),
  ];
  return regionKeys(keys).map(key => {
    const region = resolveRegion(regions, key);
    if (!region?.box) throw new Error('Missing visual bounds for ' + key);
    return { id: region.id, name: region.name, ...region.box };
  });
}

export async function withVerificationRun(
  out: string,
  execute: (dir: string, runId: string) => Promise<VerifyReport>,
): Promise<VerifyReport> {
  const runId = randomUUID();
  const dir = path.resolve(out, 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  function publish(data: object): void {
    const contents = JSON.stringify({ ...data, runId, artifactDir: dir }, null, 2) + '\n';
    const pending = path.join(dir, 'pending.json');
    fs.writeFileSync(path.join(dir, 'verify-report.json'), contents);
    fs.writeFileSync(pending, contents);
    fs.renameSync(pending, path.resolve(out, 'verify-report.json'));
  }
  publish({ status: 'running' });
  try {
    const result = await execute(dir, runId);
    publish(result);
    return result;
  } catch (error) {
    publish({ status: 'error', message: publicMessage(error instanceof Error ? error.message : String(error)) });
    throw error;
  }
}
