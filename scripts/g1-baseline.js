#!/usr/bin/env node
// Records the G1 errors the published plugins have today, so only new ones block.
// Usage: node scripts/g1-baseline.js <dir with one folder per plugin>
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, g1Key } from '../src/check.js';

const root = process.argv[2];
if (!root) {
  process.stderr.write('Usage: node scripts/g1-baseline.js <plugins-dir>\n');
  process.exit(2);
}

const knownErrors = (dir) => {
  const { id, findings } = check(dir, { g1Baseline: {} });
  return [id, [...new Set(findings.filter((f) => f.severity === 'error' && f.rule.startsWith('G1.')).map(g1Key))].sort()];
};

const entries = readdirSync(root)
  .map((name) => join(root, name))
  .filter((dir) => existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'volumio-plugin.json')))
  .map(knownErrors)
  .filter(([id, keys]) => typeof id === 'string' && keys.length > 0)
  .sort(([a], [b]) => a.localeCompare(b));

const out = new URL('../registry/g1-baseline.json', import.meta.url);
writeFileSync(out, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
process.stdout.write(`${entries.length} plugins with known G1 errors written to registry/g1-baseline.json\n`);
