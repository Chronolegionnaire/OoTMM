import { ENEMY_SPAWN_ENCOUNTERS, type Game } from '@ootmm/data';
import type { Settings } from './settings';

export type SpawnInventoryRow = {
  id: string;
  game: Game;
  actorId: number;
  sourceKey?: string;
  locations: string[];
  initialMiniboss: boolean;
  sharedController: boolean;
};

export type SpawnRegistryRow = Omit<SpawnInventoryRow, 'id' | 'initialMiniboss'> & {
  minibossEncounter: boolean;
  excluded: boolean;
};

const registry = ENEMY_SPAWN_ENCOUNTERS as unknown as Record<string, SpawnRegistryRow>;

export function spawnEncounter(id: string): SpawnRegistryRow {
  if (!registry || !Object.hasOwn(registry, id)) throw new Error('Unclassified enemy spawn: ' + id + '; run the spawn registry migration.');
  const row = registry[id];
  if (!row || typeof row.minibossEncounter !== 'boolean' || typeof row.excluded !== 'boolean')
    throw new Error('Invalid enemy spawn classification: ' + id);
  return row;
}

export function spawnEncounterAllows(id: string, settings: Settings, game: Game): boolean {
  const row = spawnEncounter(id);
  const only = game === 'oot' ? settings.enemyShuffleOotMinibossOnly : settings.enemyShuffleMmMinibossOnly;
  return !row.excluded && (!only || row.minibossEncounter) &&
    (!settings.enemyShufflePreserveMinibosses || only || !row.minibossEncounter);
}

export function validateSpawnRegistry(inventory: readonly SpawnInventoryRow[]): void {
  const expected = new Set<string>();
  for (const source of inventory) {
    if (expected.has(source.id)) throw new Error('Duplicate inventory spawn: ' + source.id);
    expected.add(source.id);
    const row = spawnEncounter(source.id);
    if (row.game !== source.game || row.actorId !== source.actorId || row.sourceKey !== source.sourceKey ||
      row.sharedController !== source.sharedController || !Array.isArray(row.locations) ||
      JSON.stringify([...row.locations].sort()) !== JSON.stringify(source.locations))
      throw new Error('Stale enemy spawn registry entry: ' + source.id);
  }
  for (const id of Object.keys(registry)) if (!expected.has(id))
    throw new Error('Unknown enemy spawn registry entry: ' + id);
}
