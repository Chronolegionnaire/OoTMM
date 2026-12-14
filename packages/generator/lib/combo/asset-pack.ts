import CRC32 from 'crc-32';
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
const MIN_INSTRUMENT_START = 2 * 0x500;
const AUDIO_RESERVE_MAX = 0x5b800;
const WORKER_BYTES = 0x10000;
const BANK_COUNT = 0x90;
const DMA_OVERLAP = 0x1000;
const align = (n: number) => (n + 15) & ~15;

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

type Clip = { start: number; data: Uint8Array; instrument?: boolean; looping?: boolean; menu?: RomFile['menuMusic'] };
type Span = { start: number; end: number; prefixEnd: number; rom: number };

function prefixes(clips: Clip[], limit: number, room: number, complete?: Set<Clip>, instrumentLimit: number | Map<Clip, number> = limit) {
  const chunks = new Map<number, { data: Uint8Array; rom: number }[]>();
  const entries: Span[] = [];
  let size = 0;
  for (const clip of clips) {
    const length = typeof instrumentLimit === 'number' ? (clip.instrument && !clip.menu ? instrumentLimit : limit) :
      instrumentLimit.get(clip) ?? limit;
    const data = complete?.has(clip) ? clip.data : clip.data.subarray(0, length);
    const crc = CRC32.buf(data);
    const bucket = chunks.get(crc) ?? [];
    let copy = bucket.find(x => x.data.length === data.length && x.data.every((v, i) => data[i] === v));
    if (!copy) {
      copy = { data, rom: size };
      size += align(data.length);
      if (size && size + 0x1000 > room)
        return null;
      bucket.push(copy);
      chunks.set(crc, bucket);
    }
    entries.push({ start: clip.start, end: clip.start + clip.data.length,
      prefixEnd: clip.start + data.length, rom: copy.rom });
  }
  const bytes = new Uint8Array(size ? size + 0x1000 : 0);
  for (const bucket of chunks.values())
    for (const chunk of bucket)
      bytes.set(chunk.data, chunk.rom);
  return bytes.length <= room ? { entries, bytes } : null;
}

function cacheSamples(clips: Clip[], room: number, reserve: number, menuReserve: number) {
  const instruments = clips.filter(c => c.instrument);
  const complete = new Set(instruments);
  const title = new Set(instruments.filter(c => c.menu === 'title'));
  const budget = room - reserve;
  const limits = [12672, 9504, 6336, 4752];
  for (const limit of [...limits, 3168, 1584, 1024, 0]) {
    const full = prefixes(clips, limit, budget, complete);
    if (full)
      return full;
    let best = prefixes(clips, limit, room);
    if (!best)
      continue;

    let instrumentLimit = limit;
    let available = budget;
    if (title.size && limit >= MIN_INSTRUMENT_START) {
      const target = best.bytes.length <= budget ? budget : room - menuReserve;
      for (const length of [...limits, MIN_INSTRUMENT_START]) {
        if (length > limit)
          continue;
        const pinned = prefixes(clips, limit, target, title, length);
        if (pinned) {
          best = pinned;
          instrumentLimit = length;
          available = target;
          break;
        }
      }
    }

    const costs = new Map<Clip, number>();
    if (instrumentLimit < limit) {
      const uses = new Map<number, number>();
      for (const span of best.entries)
        uses.set(span.rom, (uses.get(span.rom) ?? 0) + 1);
      best.entries.forEach((span, i) => {
        const clip = clips[i];
        if (clip.instrument && clip.data.length <= limit)
          costs.set(clip, (span.end - span.prefixEnd) / (uses.get(span.rom)! * (clip.looping ? 2 : 1)));
      });
    }
    const priority = (clip: Clip) => {
      if (clip.menu === 'title')
        return 3;
      if (costs.has(clip))
        return 2;
      return clip.menu === 'fileSelect' ? 1 : 0;
    };
    instruments.sort((a, b) => priority(b) - priority(a) ||
      (costs.get(a) ?? 0) - (costs.get(b) ?? 0) ||
      Number(!!b.looping) - Number(!!a.looping) || a.data.length - b.data.length);
    let lo = 0, hi = instruments.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const next = prefixes(clips, limit, available, new Set(instruments.slice(0, mid)), instrumentLimit);
      if (next) {
        best = next;
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }
  throw new Error('Insufficient ROM space for the external index. No audio was downsampled.');
}

function planBanks(clips: Clip[], banks: Map<number, Clip[]>, capacityLimit: number, budgets: number[]) {
  const pack = (capacity: number, budget: number) => {
    const lengths = new Map<Clip, number>();
    for (const bank of banks.values()) {
      const last = bank[bank.length - 1];
      const boundary = last.start + align(last.data.length) - capacity;
      for (const clip of bank) {
        const cut = boundary <= bank[0].start ? 0 : boundary + DMA_OVERLAP - clip.start;
        lengths.set(clip, Math.max(0, cut));
      }
    }
    return prefixes(clips, 12672, budget, undefined, lengths);
  };
  for (const budget of new Set(budgets)) {
    if (budget <= 0)
      continue;
    let best = pack(capacityLimit, budget);
    if (!best)
      continue;
    let lo = 0, hi = capacityLimit / 16;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const next = pack(mid * 16, budget);
      if (next) {
        best = next;
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return best;
  }
  return null;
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
  const refs = builder.allFiles().flatMap(file => [...sampleReferences(file)]);
  if (!refs.length)
    return;
  const clips = refs.map(({ sample }) => ({ start: 0, data: sample }));
  const packed = prefixes(clips, Infinity, builder.metaOffset - builder.currentPaddr());
  if (!packed)
    throw new RomCapacityError();
  const samples: RomFile = { name: 'custom/music_samples', game: 'raw', type: 'uncompressed',
    data: packed.bytes, injected: false };
  await builder.inject(samples);
  for (const [i, { file, off }] of refs.entries())
    bufWriteU32BE(file.data, off + 4, samples.paddr! + packed.entries[i].rom);
}

export async function buildAssetPack(builder: RomBuilder, symbols: Patchfile['symbols']) {
  const disk = new Uint8Array(DISK_BYTES);
  const clips: Clip[] = [];
  const files: string[] = [];
  let pos = align(PACK_START);
  const place = (data: Uint8Array, label: string, padding = 0, reuse?: number) => {
    const start = reuse === undefined ? pos : reuse - EXTERNAL_BASE;
    if (reuse === undefined) {
      pos += align(data.length) + padding;
      if (pos > disk.length)
        throw new Error(`External disk is full while adding ${label}. Reduce the selected assets.`);
      disk.set(data, start);
    }
    files.push(`  ${start.toString(16).padStart(8, '0')}  ${data.length}  ${label}`);
    return EXTERNAL_BASE + start;
  };
  const supportsBanks = GAMES.every(game => symbols[game].get('EXTERNAL_BANK_SIZE')?.length === 1);
  const banks = new Map<number, Clip[]>();
  const ungrouped = new Map<Uint8Array, Clip>();
  const selected = builder.allFiles().filter(f => f.external && f.type !== 'dummy')
    .sort((a, b) => Number(!!b.voiceRanges) - Number(!!a.voiceRanges));
  const groups = new Map<number, RomFile[]>();
  const bankId = (file: RomFile) => {
    const id = supportsBanks && file.name?.startsWith('custom/music_bank_') ?
      Number(file.name.slice('custom/music_bank_'.length)) - 0x60 : -1;
    return Number.isInteger(id) && id >= 0 && id < BANK_COUNT ? id : -1;
  };
  for (const file of selected) {
    const id = bankId(file);
    if (id >= 0)
      groups.set(id, [file]);
  }
  const ordered: RomFile[] = [];
  const copies = new Map<RomFile, RomFile>();
  for (const file of selected) {
    const group = file.sequenceBank === undefined ? undefined : groups.get(file.sequenceBank - 0x60);
    if (group) {
      const same = group.find(other => other.sequenceBank === file.sequenceBank &&
        other.data.length === file.data.length && other.data.every((v, i) => file.data[i] === v));
      if (same)
        copies.set(file, same);
      group.push(file);
    } else if (bankId(file) < 0) {
      ordered.push(file);
    }
  }
  function* layout() {
    yield* ordered;
    const pending = [...groups.values()].map(group => {
      const samples = new Set(group[0].externalSamples?.values());
      const data = group.filter(f => !copies.has(f)).map(f => f.data);
      return { group, bytes: [...samples, ...data].reduce((sum, item) => sum + align(item.length), 0) };
    });
    pending.sort((a, b) => b.bytes - a.bytes);
    let padding = [...copies.keys()].reduce((sum, f) => sum + align(f.data.length), 0);
    for (const { offset, size } of packBlocks()) {
      while (pending.length && pos < offset + size) {
        const remaining = offset + size - pos;
        let best = 0, filled = 0;
        for (const [i, entry] of pending.entries()) {
          const tail = (entry.bytes - 1) % size + 1;
          if (tail <= remaining && tail > filled) {
            best = i;
            filled = tail;
          }
        }
        const gap = align(offset + size) - pos;
        if (!filled && gap <= padding) {
          pos += gap;
          padding -= gap;
          break;
        }
        const [next] = pending.splice(best, 1);
        yield* next.group;
      }
      if (!pending.length)
        return;
    }
    if (pending.length)
      throw new Error('External disk is full while adding music. Reduce the selected assets.');
  }
  for (const file of layout()) {
    if (file.injected || file.alias || file.paddr !== undefined || file.vaddr === undefined || !file.data.length)
      throw new Error(`Cannot move ${file.name ?? 'unnamed file'} to external storage`);
    const id = bankId(file);
    const grouped = id >= 0;
    const samples = grouped ? new Map<Uint8Array, Clip>() : ungrouped;
    for (const { off, sample } of sampleReferences(file)) {
      let clip = samples.get(sample);
      if (!clip) {
        const start = place(sample, 'custom/music_sample', grouped ? 0 : DMA_OVERLAP);
        clip = { start, data: sample, instrument: true, looping: false };
        samples.set(sample, clip);
        clips.push(clip);
      }
      const loop = bufReadU32BE(file.data, off + 8);
      if (file.menuMusic && clip.menu !== 'title')
        clip.menu = file.menuMusic;
      if (loop && loop + 12 <= file.data.length && bufReadU32BE(file.data, loop + 8))
        clip.looping = true;
      bufWriteU32BE(file.data, off + 4, clip.start);
    }
    if (grouped && samples.size)
      banks.set(id, [...samples.values()]);
    const rate = file.voiceRateCap ? ` (up to ${file.voiceRateCap} Hz, no storage downsampling)` : '';
    file.externalAddress = place(file.data, (file.name ?? 'audio') + rate, 0, copies.get(file)?.externalAddress);
    for (const { start, size } of file.voiceRanges ?? []) {
      const from = start & ~15;
      clips.push({ start: file.externalAddress + from, data: file.data.subarray(from, start + size) });
    }
  }
  if (files.length === 0)
    throw new Error('No assets are available for external storage.');

  const checksums: number[] = [];
  for (const { offset, size } of packBlocks()) {
    if (offset >= pos)
      break;
    checksums.push(CRC32.buf(disk.subarray(offset, offset + size)));
  }
  const bankBytes = banks.size && 16 + checksums.length * 4 + clips.length * 16 + BANK_COUNT * 8 <= 0x8000 ? BANK_COUNT * 8 : 0;
  const maxSpans = Math.floor((0x8000 - 16 - checksums.length * 4 - bankBytes) / 16);
  const cached = clips.length <= maxSpans ? clips : clips
    .sort((a, b) => Number(b.menu === 'title') - Number(a.menu === 'title'))
    .slice(0, maxSpans).sort((a, b) => a.start - b.start);
  const index = new Uint8Array(align(16 + cached.length * 16 + checksums.length * 4 + bankBytes));
  const room = (await builder.measurePackedSize()).headroom - index.length - 16;
  const menuFiles = selected.filter(f => f.menuMusic && f.name && f.data.length % 16 === 0)
    .sort((a, b) => Number(b.menuMusic === 'title') - Number(a.menuMusic === 'title'));
  const bytes = (files: RomFile[]) => files.reduce((sum, f) => sum + align(f.data.length), 0);
  const reserve = bytes(selected.filter(f => f.name && RESIDENT_FILES.includes(f.name))) + bytes(menuFiles);
  const menuReserve = bytes(selected.filter(f => f.name && MENU_FILES.includes(f.name))) + bytes(menuFiles);
  const equipment = bytes(selected.filter(f => f.name && BACK_EQUIPMENT.includes(f.name)));
  const capacity = ((AUDIO_RESERVE_MAX - WORKER_BYTES - index.length) / 2) & ~15;
  const plan = bankBytes ? planBanks(cached, banks, capacity,
    [room - reserve, room - menuReserve - equipment, room - menuReserve]) : null;
  const local = plan ?? cacheSamples(cached, room, reserve, menuReserve);
  let prefixBase = 0;
  if (local.bytes.length) {
    const prefix: RomFile = { name: 'external/sample_starts', type: 'uncompressed', game: 'raw',
      data: local.bytes, injected: false };
    await builder.inject(prefix);
    prefixBase = prefix.paddr!;
  }
  let cursor = 0;
  const word = (n: number) => { bufWriteU32BE(index, cursor, n); cursor += 4; };
  word(0);
  word(pos);
  word(checksums.length);
  word(local.entries.length);
  for (const item of local.entries) {
    word(item.start);
    word(item.end);
    word(item.prefixEnd);
    word(item.rom + prefixBase);
  }
  for (const crc of checksums)
    word(crc);
  let bankSize = 0;
  let preloadCount = 0;
  let preloadedFiles = 0;
  if (bankBytes) {
    const spans = new Map(local.entries.map(e => [e.start, e]));
    for (const [id, clips] of banks) {
      const first = clips.map(c => spans.get(c.start)!).find(e => e.prefixEnd < e.end);
      if (!first)
        continue;
      const last = clips[clips.length - 1];
      const start = Math.max(first.start, first.prefixEnd - DMA_OVERLAP);
      const length = last.start + align(last.data.length) - start;
      if (length > capacity)
        continue;
      bufWriteU32BE(index, cursor + id * 8, start);
      bufWriteU32BE(index, cursor + id * 8 + 4, length);
      bankSize = Math.max(bankSize, length);
      ++preloadCount;
    }
    if (bankSize && plan) {
      for (const [id, group] of groups) {
        if (group[0].menuMusic || group.length === 1)
          continue;
        const offset = cursor + id * 8;
        const start = bufReadU32BE(index, offset);
        if (!start)
          continue;
        let end = start + bufReadU32BE(index, offset + 4);
        for (const file of group) {
          if (copies.has(file))
            continue;
          const next = end + align(file.data.length);
          if (file.externalAddress !== end || next - start > bankSize)
            break;
          end = next;
          ++preloadedFiles;
        }
        bufWriteU32BE(index, offset + 4, end - start);
      }
    }
    if (bankSize)
      bufWriteU32BE(index, 0, cursor / 4);
  }
  builder.addFile({ game: 'custom', name: 'external/index', type: 'uncompressed', vaddr: INDEX_VROM, data: index });

  const header = new Uint8Array(16);
  header.set(new TextEncoder().encode('OEX2PACK'));
  bufWriteU32BE(header, 8, index.length);
  bufWriteU32BE(header, 12, CRC32.buf(index));
  writeDiskHeader(disk, header);
  for (const game of GAMES) {
    const addr = symbols[game].get('EXTERNAL_PACK')![0];
    const file = builder.fileByVRAM(game, addr)!;
    file.data.set(header, addr - file.vram![game]![0]);
    if (bankSize) {
      const sizeAddr = symbols[game].get('EXTERNAL_BANK_SIZE')![0];
      const target = builder.fileByVRAM(game, sizeAddr)!;
      bufWriteU32BE(target.data, sizeAddr - target.vram![game]![0], bankSize);
    }
  }
  const id = (CRC32.buf(index) >>> 0).toString(16).padStart(8, '0');
  const complete = new Set(local.entries.filter(e => e.prefixEnd === e.end).map(e => e.start));
  const instruments = clips.filter(c => c.instrument);
  const title = instruments.filter(c => c.menu === 'title');
  const resident = (group: Clip[]) => group.filter(c => complete.has(c.start)).length;
  const log = [
    `External pack CRC32  ${id}`,
    `${files.length} assets, ${pos - PACK_START} bytes, ${local.bytes.length} ROM bytes for sample cache`,
    `${resident(instruments)}/${instruments.length} custom instrument samples fully cached in ROM`,
    ...(bankSize ? [`${preloadCount} instrument banks preloaded on demand, two ${bankSize}-byte audio buffers`] : []),
    ...(preloadedFiles ? [`${preloadedFiles} soundfont and sequence files included in the same audio buffers`] : []),
    ...(title.length ? [`${resident(title)}/${title.length} title instrument samples fully cached in ROM`] : []),
    ...files,
  ].join('\n');
  return { disk, log, menuFiles: menuFiles.map(f => f.name!) };
}
