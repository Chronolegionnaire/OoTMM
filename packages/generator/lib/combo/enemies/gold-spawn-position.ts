import { GOLD_SPAWN_OFFSETS } from '@ootmm/data';

type Entry = { offset: number[]; habitat?: string };

export function goldSpawnPosition(key: string, raw: string, habitat: string) {
  const entries: Readonly<Record<string, Entry>> = GOLD_SPAWN_OFFSETS;
  const entry = entries[key];
  if (!entry || (entry.habitat && entry.habitat !== habitat))
    throw Error(`Missing Gold Skulltula spawn for ${key} (${habitat})`);
  const actor = Buffer.from(raw, 'hex');
  const [dx, dy, dz] = entry.offset;
  const hover = !entry.habitat && habitat === 'air' ? 40 : 0;
  const position = [actor.readInt16BE(2) + dx, actor.readInt16BE(4) + dy + hover, actor.readInt16BE(6) + dz] as const;
  if (position.some(v => !Number.isInteger(v) || v < -0x8000 || v > 0x7fff))
    throw Error(`Gold Skulltula anchor coordinates exceed signed 16-bit range: ${key}`);
  return position;
}
