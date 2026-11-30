/* Run after @ootmm/data:build, from any working directory. Existing authored
 * flags survive refreshes. Removed/stale entries fail rather than silently
 * changing classification. The generated YAML is checked in, not regenerated
 * during seed generation. */
import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { enemySpawnInventory } from '../src/enemies';
import type { SpawnRegistryRow } from '../src/enemy-spawn-registry';

const file = path.resolve(import.meta.dirname, '../../../data/enemy-logic/spawn-encounters.yml');
const previous = parse(fs.readFileSync(file, 'utf8')) as Record<string, SpawnRegistryRow>;
const check = process.argv.includes('--check');
const inventory = enemySpawnInventory(!check);
if (!inventory.length) throw new Error('Empty spawn inventory');
const next: Record<string, SpawnRegistryRow> = {};
const ids = new Set(inventory.map(row => row.id));
const unknown = Object.keys(previous).filter(id => !ids.has(id));
if (unknown.length) throw new Error('Removed spawn IDs require manual review: ' + unknown.join(', '));
let added = 0;
for (const { id, initialMiniboss, ...source } of inventory) {
  const old = previous[id];
  if (old && (old.game !== source.game || old.actorId !== source.actorId || old.sourceKey !== source.sourceKey ||
      old.sharedController !== source.sharedController || !Array.isArray(old.locations) ||
      JSON.stringify([...old.locations].sort()) !== JSON.stringify(source.locations)))
    throw new Error('Changed spawn requires manual review: ' + id);
  if (old && (typeof old.minibossEncounter !== 'boolean' || typeof old.excluded !== 'boolean'))
    throw new Error('Missing flags for ' + id);
  if (!old) added++;
  next[id] = { ...source, minibossEncounter: old?.minibossEncounter ?? initialMiniboss, excluded: old?.excluded ?? false };
}
if (check && added) throw new Error(`${added} unclassified spawn(s); run without --check to add them`);
if (!check) {
  const header = '# Authoritative encounter flags for planner-addressable enemy sources.\n# New entries are initially classified using the legacy rules; audit the flags.\n# Physical aliases share one entry. Shared controllers are keyed by source name.\n# excluded: true prevents a replacement, without enabling otherwise forbidden sources.\n';
  fs.writeFileSync(file, header + stringify(next, { lineWidth: 0 }));
}
console.log(JSON.stringify({ total: inventory.length, miniboss: Object.values(next).filter(r => r.minibossEncounter).length,
  ordinary: Object.values(next).filter(r => !r.minibossEncounter).length,
  excluded: Object.values(next).filter(r => r.excluded).length,
  sharedControllers: Object.values(next).filter(r => r.sharedController).length, added, check }, null, 2));
