export interface ParsedArgs {
  cmd: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

const common = ['refresh', 'offline', 'version'];
const scoped = [...common, 'only', 'collapse', 'no-collapse-chrome'];
const definitions = new Map([
  ['outline', [...common, 'depth']],
  ['spec', [...scoped, 'contract', 'out', 'map', 'geometry']],
  ['diff', scoped],
  ['assets', [...scoped, 'out', 'icons-only']],
  ['verify', [...scoped, 'app', 'selector', 'layer-map', 'out', 'wait', 'wait-for', 'widths', 'viewport',
    'all-findings', 'baseline', 'no-visual', 'max-diff', 'max-region-diff', 'region-size', 'regions', 'mask', 'dynamic']],
  ['cache', []],
]);

const switches = new Set(['refresh', 'offline', 'no-collapse-chrome', 'icons-only', 'no-visual', 'geometry', 'all-findings']);

export function parseArgs(argv: string[]): ParsedArgs {
  const [cmd = 'help', ...rest] = argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  if (['help', '--help', '-h'].includes(cmd) || rest.includes('--help') || rest.includes('-h')) {
    return { cmd: 'help', positionals: [], flags };
  }
  const allowed = definitions.get(cmd);
  if (!allowed) throw new Error('Unknown command "' + cmd + '". Run "figcheck help" for usage.');
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token) continue;
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const key = token.slice(2, eq < 0 ? undefined : eq);
    if (!allowed.includes(key)) throw new Error('Unknown option --' + key + ' for ' + cmd);
    if (flags.has(key)) throw new Error('Duplicate option --' + key);
    const inline = eq < 0 ? undefined : token.slice(eq + 1);
    if (switches.has(key)) {
      if (inline !== undefined && !['true', 'false'].includes(inline)) throw new Error('Expected boolean for --' + key);
      flags.set(key, inline !== 'false');
    } else {
      const value = inline ?? rest[++i];
      if (!value?.trim() || value.startsWith('--')) throw new Error('Expected a value for --' + key);
      flags.set(key, value.trim());
    }
  }
  if (positionals.length > (cmd === 'diff' ? 2 : 1)) throw new Error('Unexpected extra argument for ' + cmd);
  if (flags.get('offline') && (flags.get('refresh') || cmd === 'assets')) throw new Error('--offline cannot be combined with --refresh or assets');
  if (flags.get('no-visual') && ['max-diff', 'max-region-diff', 'region-size', 'regions', 'mask', 'dynamic'].some(k => flags.has(k))) {
    throw new Error('Visual options cannot be used with --no-visual');
  }
  if (flags.has('collapse') && flags.get('no-collapse-chrome')) throw new Error('Choose only one collapse mode');
  return { cmd, positionals, flags };
}

export function strFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === 'string' ? value : undefined;
}

export function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

export function numberFlag(flags: Map<string, string | boolean>, key: string, min: number, max: number, integer = true): number | undefined {
  if (!flags.has(key)) return undefined;
  const n = Number(strFlag(flags, key));
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new Error('--' + key + ' must be ' + (integer ? 'an integer ' : '') + 'between ' + min + ' and ' + max);
  }
  return n;
}

export function parseWidths(value?: string): number[] | undefined {
  if (!value) return undefined;
  const widths = value.split(',').map(s => Number(s.trim()));
  if (widths.some(n => !Number.isInteger(n) || n < 1 || n > 32768)) throw new Error('Invalid --widths. Use comma-separated positive integers.');
  return [...new Set(widths)];
}
