import CRC32 from 'crc-32';
import { compressFile } from '#generator-platform';
import { applyWholeFileDedupe } from './compact';
import { GAMES } from '@ootmm/data';
import type { Patchfile } from './patch-build/patchfile';
import { RomCapacityError, type RomBuilder, type RomFile } from './rom-builder';
import { bufReadU32BE, bufWriteU32BE } from './util/buffer';
import { DISK_BYTES, PACK_START, writeDiskHeader } from './external-assets';

export const EXTERNAL_BASE = 0x40000000;
const MENU_FILES = [
  'custom/music_names',
  'custom/mm_adult_link_spin_attack_vtx_1', 'custom/mm_adult_link_spin_attack_vtx_2',
  'custom/mm_adult_link_spin_attack_vtx_3', 'custom/mm_adult_link_mask_mtx',
];
const BACK_EQUIPMENT = [
  'custom/eq_sheath_sword_oot_adult_full', 'custom/eq_sheath_shield_hylian_adult',
  'custom/eq_sheath_sword_oot_adult_empty',
];
export const RESIDENT_FILES = [
  ...MENU_FILES,
  ...BACK_EQUIPMENT,
  'custom/cosmetic_mm_link_child', 'custom/mm_adult_link_runtime', 'custom/mm_adult_link',
  'mm/objects/object_link_child', 'custom/cosmetic_mm_gameplay_keep', 'mm/objects/gameplay_keep',
];
const INDEX_VROM = 0xf1110000;
const CACHE_MAX = 0x50000;
const NIGHT_MAX = 0x18000;
const TITLE_SCENES = new Set(['oot/scenes/spot00_scene', 'oot/scenes/jyasinboss_scene']);
const DMA_OVERLAP = 0x1000;
const align = (n: number, unit = 16) => (n + unit - 1) & -unit;

export function* packBlocks() {
  const tracks = [146, 146, 137, 137, 137, 137, 137, 102];
  const sector = [232, 216, 208, 192, 176, 160, 144, 128, 112];
  let offset = 0;
  for (let z = 0; z < 16; ++z) {
    const zone = z < 8 ? z : 15 - z;
    const size = sector[z < 8 ? zone : zone + 1] * 85;
    for (let n = 0; n < tracks[zone] * 2; ++n) {
      if (offset >= PACK_START)
        yield { offset, size };
      offset += size;
    }
  }
}

function* sampleReferences(file: RomFile) {
  for (const [off, sample] of file.externalSamples ?? []) {
    const size = bufReadU32BE(file.data, off) & 0xffffff;
    if ((file.data[off] & 0x0f) !== 8 || !size || size > sample.length)
      throw new Error('Invalid custom soundfont reference');
    yield { file, off, sample };
  }
}

export async function storeRomSamples(builder: RomBuilder) {
  const refs = builder.allFiles().filter(f => f.externalAddress === undefined).flatMap(file => [...sampleReferences(file)]);
  if (!refs.length)
    return;
  const chunks = new Map<number, { data: Uint8Array; offset: number }[]>();
  let size = 0;
  const offsets = refs.map(({ sample }) => {
    const crc = CRC32.buf(sample);
    const bucket = chunks.get(crc) ?? [];
    const copy = bucket.find(x => x.data.length === sample.length && x.data.every((v, i) => sample[i] === v));
    if (copy)
      return copy.offset;
    const offset = size;
    size += align(sample.length);
    if (size + DMA_OVERLAP > builder.metaOffset - builder.currentPaddr())
      throw new RomCapacityError();
    bucket.push({ data: sample, offset });
    chunks.set(crc, bucket);
    return offset;
  });
  const data = new Uint8Array(size + DMA_OVERLAP);
  for (const bucket of chunks.values())
    for (const chunk of bucket)
      data.set(chunk.data, chunk.offset);
  const samples: RomFile = { name: 'custom/music_samples', game: 'raw', type: 'uncompressed', data, injected: false };
  await builder.inject(samples);
  for (const [i, { file, off }] of refs.entries())
    bufWriteU32BE(file.data, off + 4, samples.paddr! + offsets[i]);
}

type Bundle = { start: number; length: number; music: boolean; crc: number };

async function sceneFiles(builder: RomBuilder, capacity: number, required: number, force: boolean) {
  const native = builder.allFiles().filter(f => (f.game === 'oot' || f.game === 'mm') &&
    f.name?.startsWith(f.game + '/scenes/') && f.index !== undefined && f.type !== 'dummy');
  const files = native.filter(f => !f.injected && !f.alias && f.data.length && !(f.data.length & 15) && f.data.length <= capacity);
  const candidates: { file: RomFile; bytes: number }[] = [];
  for (const file of files) {
    const bytes = file.type === 'compressed' ? align((await compressFile(file.data)).length) : file.data.length;
    candidates.push({ file, bytes });
  }
  const scenes = candidates.filter(x => x.file.name!.endsWith('_scene') && !TITLE_SCENES.has(x.file.name!));
  const selected = new Map<RomFile, RomFile[]>();
  const order = (a: typeof candidates[number], b: typeof candidates[number]) => b.bytes - a.bytes;
  if (required <= 0)
    scenes.sort((a, b) => a.file.data.length - b.file.data.length);
  else
    scenes.sort(order);
  let room = 0;
  for (const { file, bytes } of scenes) {
    if (required <= 0 && (!force || selected.size))
      break;
    selected.set(file, [file]);
    const next = Math.max(room, align(file.data.length, 2048));
    required += next - room - bytes + 16;
    room = next;
  }
  if (required > 0) {
    const rooms = candidates.filter(x => /_room_\d+$/.test(x.file.name!)).sort(order);
    const owners = new Map<RomFile, RomFile | null>();
    for (const game of GAMES) {
      const byAddress = new Map(rooms.filter(r => r.file.game === game).map(r => [r.file.vaddr, r.file]));
      for (const scene of native.filter(f => f.game === game && f.name!.endsWith('_scene'))) {
        for (let i = 0; i + 8 <= scene.data.length; i += 4) {
          const room = byAddress.get(bufReadU32BE(scene.data, i));
          if (room && bufReadU32BE(scene.data, i + 4) === room.vaddr! + room.data.length)
            owners.set(room, owners.has(room) && owners.get(room) !== scene ? null : scene);
        }
      }
    }
    for (const { file, bytes } of rooms) {
      const scene = owners.get(file);
      const group = scene && selected.get(scene);
      if (!group)
        continue;
      const size = group.reduce((n, f) => n + f.data.length, file.data.length);
      if (size > capacity)
        continue;
      const next = Math.max(room, align(size, 2048));
      if (next - room >= bytes)
        continue;
      group.push(file);
      required += next - room - bytes;
      room = next;
      if (required <= 0)
        break;
    }
  }
  if (required > 0)
    throw new RomCapacityError(`The scene cache is full. Remove at least ${required.toLocaleString()} bytes of custom assets. Gameplay sounds and transformations must remain resident.`);
  return { selected, room };
}

export async function buildAssetPack(builder: RomBuilder, symbols: Patchfile['symbols']) {
  const disk = new Uint8Array(DISK_BYTES);
  const files = builder.allFiles();
  const bundles: Bundle[] = [];
  const log: string[] = [];
  let pos = align(PACK_START, 2048);
  const place = (data: Uint8Array, name: string) => {
    const start = pos;
    pos += align(data.length);
    if (pos > disk.length)
      throw new Error('The companion disk is full. Reduce the selected assets.');
    disk.set(data, start);
    log.push(`  ${start.toString(16).padStart(8, '0')}  ${data.length}  ${name}`);
    return EXTERNAL_BASE + start;
  };
  const move = (file: RomFile) => {
    if (file.injected || file.alias || file.paddr !== undefined || file.vaddr === undefined || !file.data.length)
      throw new Error(`Cannot move ${file.name} to external storage`);
    file.externalAddress = place(file.data, file.name!);
  };
  const finish = (start: number, music: boolean) => {
    pos = align(pos + (music ? DMA_OVERLAP : 0), 2048);
    if (pos > disk.length)
      throw new Error('The companion disk is full. Reduce the selected assets.');
    bundles.push({ start: EXTERNAL_BASE + start, length: pos - start, music, crc: CRC32.buf(disk.subarray(start, pos)) });
    return pos - start;
  };

  let musicSize = 0;
  for (const seq of files.filter(f => f.name?.startsWith('custom/music_night_'))) {
    const id = seq.sequenceBank;
    const bank = id !== undefined && files.filter(f => f.sequenceBank === id).length === 1 ?
      builder.fileByNameRequired('custom/music_bank_' + id) : undefined;
    const refs = bank ? [...sampleReferences(bank)] : [];
    const samples = new Set(refs.map(r => r.sample));
    const size = align(seq.data.length) + DMA_OVERLAP;
    if (size > NIGHT_MAX)
      continue;
    const start = pos;
    move(seq);
    if (bank && size + align(bank.data.length) + [...samples].reduce((n, sample) => n + align(sample.length), 0) <= NIGHT_MAX) {
      const offsets = new Map<Uint8Array, number>();
      for (const sample of samples)
        offsets.set(sample, place(sample, 'custom/music_sample'));
      for (const { off, sample } of refs)
        bufWriteU32BE(bank.data, off + 4, offsets.get(sample)!);
      move(bank);
    }
    musicSize = Math.max(musicSize, finish(start, true));
  }
  await storeRomSamples(builder);
  applyWholeFileDedupe(builder);
  const { headroom } = await builder.measurePackedSize();
  const required = 2 * musicSize + 32 + 16 * bundles.length - headroom;
  const { selected, room } = await sceneFiles(builder, CACHE_MAX - 2 * musicSize, required, !bundles.length);
  for (const group of selected.values()) {
    const start = pos;
    for (const file of group)
      move(file);
    finish(start, false);
  }
  const cacheSize = room + musicSize * 2;
  const index = new Uint8Array(16 + bundles.length * 16);
  if (!cacheSize || index.length > 0x3000)
    throw new Error('Invalid external scene layout');
  builder.reserveSceneCache(cacheSize);
  const view = new DataView(index.buffer);
  view.setUint32(0, room);
  view.setUint32(4, musicSize);
  view.setUint32(8, bundles.length);
  view.setUint32(12, pos);
  for (const [i, entry] of bundles.entries()) {
    const offset = 16 + i * 16;
    view.setUint32(offset, entry.start);
    view.setUint32(offset + 4, entry.length);
    view.setUint32(offset + 8, entry.crc);
    view.setUint32(offset + 12, Number(entry.music));
  }
  builder.addFile({ game: 'custom', name: 'external/index', type: 'uncompressed', vaddr: INDEX_VROM, data: index });
  const header = new Uint8Array(16);
  header.set(new TextEncoder().encode('OEX3PACK'));
  bufWriteU32BE(header, 8, index.length);
  bufWriteU32BE(header, 12, CRC32.buf(index));
  writeDiskHeader(disk, header);
  for (const game of GAMES) {
    const addr = symbols[game].get('EXTERNAL_SCENE_PACK')![0];
    const file = builder.fileByVRAM(game, addr)!;
    file.data.set(header, addr - file.vram![game]![0]);
  }
  const id = (CRC32.buf(index) >>> 0).toString(16).padStart(8, '0');
  log.unshift(`External pack CRC32  ${id}`,
    `${selected.size} scenes, ${bundles.length - selected.size} night tracks, ${pos - PACK_START} disk bytes`,
    `Cartridge cache ${cacheSize} bytes, scene ${room} bytes, two night buffers of ${musicSize} bytes`,
    `Audio heap reservation ${0x8000 + index.length} bytes on writable cartridges, ${0x8000 + index.length + cacheSize} bytes on read-only cartridges`,
    'Player forms, equipment, models, voices and regular songs remain in ROM. Storage reads finish during scene loading.');
  return { disk, log: log.join('\n') };
}
