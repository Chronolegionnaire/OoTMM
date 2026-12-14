import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import CRC32 from 'crc-32';
import { buildAssetPack, EXTERNAL_BASE, packBlocks } from '../lib/combo/asset-pack';
import { RomBuilder, RomCapacityError } from '../lib/combo/rom-builder';
import { FILES } from '@ootmm/data';
import { CONFIG, PAYLOAD_LAYOUT } from '../lib/combo/config';
import { externalMusicSamples } from '../lib/combo/cosmetics/music-samples';
import { readMusicTrack } from '../lib/combo/cosmetics/music';
import { NIGHT_SCENES, NightTable, sceneGame } from '../lib/combo/cosmetics/night-music';
import { demoMusic } from './external-music-demo';
import type { GeneratorOutput, OptionsInput } from '../lib/combo';
import { DISK_BYTES, PACK_HEADER_OFFSET, PACK_START, writeDiskHeader } from '../lib/combo/external-assets';

const root = path.resolve(import.meta.dirname, '..');

function sampleBank() {
  const bank = Buffer.alloc(0x60);
  bank.writeUInt32BE(0x10, 8);
  bank[0x12] = 0x7f;
  bank.writeUInt32BE(0x30, 0x20);
  bank.writeUInt32BE(0x5000, 0x30);
  bank.writeUInt32BE(0xdeadbeef, 0x34);
  const meta = Uint8Array.of(2, 2, 0, 0xff, 1, 0, 0, 0);
  const sample = Uint8Array.from({ length: 0x5000 }, (_, i) => (i * 53) & 255);
  const file = new JSZip();
  file.file('note_deadbeef.zsound', sample);
  return { bank, sample, meta, file };
}

test('external music resolves instrument and legacy sample references', async () => {
  const { bank, sample, meta, file } = sampleBank();
  const sounds = file.file(/\.zsound$/);
  for (const ref of [undefined, ['ZSOUND:note_deadbeef.zsound:deadbeef'], ['ZSOUND:INST:0:NORM:note_deadbeef.zsound']]) {
    const data = new Uint8Array(bank);
    const samples = await externalMusicSamples(data, meta, sounds, ref);
    assert.deepEqual(samples.get(0x30), sample);
    assert.equal(data[0x30], 8);
  }
  await assert.rejects(externalMusicSamples(bank, meta, sounds, []), /Missing/);
  bank.writeUInt32BE(0x5001, 0x30);
  await assert.rejects(externalMusicSamples(bank, meta, sounds), /length/);
});

test('template sample sizes use verified ADPCM endpoints and never extend looping notes', async () => {
  const file = new JSZip();
  const note = new Uint8Array(9 * 3 + 1);
  file.file('note_deadbeef.zsound', note);
  const { meta, bank } = sampleBank();
  const font = Buffer.alloc(0xe0);
  bank.copy(font);
  font.writeUInt32BE(0xd0, 0x38);
  font.writeUInt32BE(0x40, 0x3c);
  font.writeUInt32BE(4, 0x40);
  font.writeUInt32BE(4, 0x44);
  font.writeUInt32BE(47, 0xd4);
  const sounds = file.file(/\.zsound$/);
  const samples = await externalMusicSamples(font, meta, sounds);
  assert.equal(font.readUInt32BE(0x30), 0x08000000 | note.length);
  assert.equal(font.readUInt32BE(0x40), 2);
  assert.deepEqual(samples.get(0x30), note);
  font.writeUInt32BE(32, 0x30);
  font.writeUInt32BE(64, 0xd4);
  font.writeUInt32BE(0xffffffff, 0xd8);
  await assert.rejects(externalMusicSamples(font, meta, sounds), /length/);
  font.writeUInt32BE(0, 0xd8);
  await externalMusicSamples(font, meta, sounds);
  assert.equal(font.readUInt32BE(0xd4), 48);
});

test('MMRS banks can end playback before the last ADPCM frame without losing the encoded tail', async () => {
  const { meta, bank } = sampleBank();
  const check = async (size: number, length: number, order: number, start: number, end: number, count: number) => {
    const font = Buffer.alloc(0x100);
    bank.copy(font);
    font.writeUInt32BE(size, 0x30);
    font.writeUInt32BE(0xd0, 0x38);
    font.writeUInt32BE(0x40, 0x3c);
    font.writeUInt32BE(order, 0x40);
    font.writeUInt32BE(4, 0x44);
    font.writeUInt32BE(start, 0xd0);
    font.writeUInt32BE(end, 0xd4);
    font.writeUInt32BE(count, 0xd8);
    const note = new Uint8Array(length);
    for (let i = 0; i + 9 <= length; i += 9)
      note[i + 8] = 0x42;
    const zip = new JSZip().file('note_deadbeef.zsound', note);
    const read = (data: Buffer) => externalMusicSamples(data, meta, zip.file(/\.zsound$/));
    const data = Buffer.from(font);
    const samples = await read(data);
    assert.deepEqual(samples.get(0x30), note);
    assert.equal(data.readUInt32BE(0x30), 0x08000000 | length);
    assert.equal(data.readUInt32BE(0x40), 2);
    assert.deepEqual(data.subarray(0xd0), font.subarray(0xd0));
    if (count) {
      await assert.rejects(read(font.subarray(0, 0xe0)), /length/);
      const badStart = Buffer.from(font);
      badStart.writeUInt32BE(end, 0xd0);
      await assert.rejects(read(badStart), /length/);
      const badEnd = Buffer.from(font);
      badEnd.writeUInt32BE(Math.floor(length / 9) * 16 + 1, 0xd4);
      await assert.rejects(read(badEnd), /length/);
    }
    note[Math.floor(length / 9) * 9 - 9] = 4;
    await assert.rejects(read(font), /predictor/);
  };
  await check(0xb560, 1648, 4, 1650, 2903, 0xffffffff);
  await check(0xb560, 8658, 4, 4592, 15260, 0xffffffff);
  await check(0x4c30, 85050, 2, 0, 65535, 0);
});

test('resolves all instrument ranges, drum and SFX samples in nested archives', async () => {
  const data = Buffer.alloc(0xb0);
  data.writeUInt32BE(0x30, 0);
  data.writeUInt32BE(0x38, 4);
  data.writeUInt32BE(0x10, 8);
  data.set([0, 12, 64], 0x10);
  data.writeUInt32BE(0x40, 0x30);
  const meta = Uint8Array.of(2, 2, 0, 255, 1, 1, 0, 1);
  const zip = new JSZip();
  const targets = ['INST:0:LOW', 'INST:0:NORM', 'INST:0:HIGH', 'DRUM:0:', 'SFX:0:'];
  const refs = targets.map((target, i) => {
    const header = 0x50 + 16 * i;
    data.writeUInt32BE(header, [0x18, 0x20, 0x28, 0x44, 0x38][i]);
    data.writeUInt32BE(16, header);
    zip.file(`group/Samples/n${i}.ZSOUND`, new Uint8Array(9).fill(i + 1));
    return `ZSOUND:${target}:samples/n${i}.zsound`;
  });
  const sounds = zip.file(/\.zsound$/i);
  const samples = await externalMusicSamples(data, meta, sounds, refs);
  assert.equal(samples.size, 5);
  for (const [i, sample] of Array.from(samples.values()).entries()) {
    assert.equal(sample.length, 16);
    assert.equal(sample[8], i + 1);
    assert.equal(sample[9], 0);
  }
  await assert.rejects(externalMusicSamples(data, meta, sounds, [...refs, 'ZSOUND:DRUM:0::samples/n1.zsound']), /Conflicting/);
  await assert.rejects(externalMusicSamples(data, meta, sounds, ['ZSOUND:SFX:5::samples/n0.zsound']), /Unknown/);
});

test('playable OoTR and MMR demo songs use separate night IDs and intact encoded notes', async () => {
  const music = await JSZip.loadAsync(await demoMusic());
  const ids = { oot: new Set<number>(), mm: new Set<number>() };
  const tables = { oot: new NightTable(), mm: new NightTable() };
  const sequences = new Set<string>();
  for (const scene of NIGHT_SCENES) {
    const game = sceneGame(scene);
    const files = music.file(new RegExp('^Slots/' + scene + '/Moonlight .*\\.(ootrs|mmrs)$'));
    assert.equal(files.length, 1);
    const archive = await JSZip.loadAsync(await files[0].async('uint8array'));
    const track = await readMusicTrack(archive, files[0].name);
    const sample = track.bankCustom!.samples!.get(0x40);
    assert.deepEqual(sample, await archive.file(/\.zsound$/)[0].async('uint8array'));
    sequences.add(Buffer.from(track.seq).toString('hex'));
    const id = tables[game].add(scene, 0x60, 0xf1000000, track.seq.length);
    assert(!ids[game].has(id) && id >= 0x82 && id < 0xff);
    assert(![0xa5, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xc3].includes(id));
    ids[game].add(id);
  }
  assert.equal(sequences.size, NIGHT_SCENES.length);
  const song = music.file('Slots/OOT_TITLE/Glass Steps.ootrs')!;
  const zip = await JSZip.loadAsync(await song.async('uint8array'));
  assert((await readMusicTrack(zip, song.name)).bankCustom?.samples?.size);
  zip.remove('tone.zbank');
  zip.remove('tone.bankmeta');
  await assert.rejects(readMusicTrack(zip, song.name), /soundfont bank/);
});

test('night music switches at dusk, dawn and shared-sequence boundaries in both games', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ootmm-night-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const game of ['OOT', 'MM']) {
    const exe = path.join(dir, game);
    execFileSync(process.env.CC || 'cc', [
      '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-idirafter', 'include',
      '-DGAME_' + game, 'scripts/external-night.c', '-o', exe,
    ], { cwd: root });
    execFileSync(exe);
  }
});

test('type 6 block map covers the SDK disk without gaps', () => {
  let cursor = PACK_START;
  const blocks = Array.from(packBlocks());
  assert.equal(blocks.length, 4251);
  for (const b of blocks) {
    assert.equal(b.offset, cursor);
    cursor += b.size;
  }
  assert.equal(cursor, 0x3dec800);
});

function verifyBootOrder(rom: Buffer, meta: number) {
  const boots = [
    { game: 'oot', base: 0x1060 - 0x460, loader: 0x6600, ready: 0x61c, prepare: 0x80002e80, main: 0x800a1c50, offset: 8 },
    { game: 'mm', base: 0x4dafa0 - 0x80060, loader: 0x982b0, ready: 0x80364, prepare: 0x80080250, main: 0x80174bf0, offset: 16 },
  ] as const;
  const call = (addr: number) => 0x0c000000 | ((addr & 0x0fffffff) >>> 2);
  for (const { game, base, loader, ready, prepare, main, offset } of boots) {
    const at = (addr: number) => rom.readUInt32BE(base + addr);
    const payload = rom.readUInt32BE(meta + offset);
    const length = rom.readUInt32BE(meta + offset + 4);
    const vram = PAYLOAD_LAYOUT[game].vram;
    const target = (op: number) => {
      assert.equal(op >>> 26, 3);
      const relative = 0x80000000 + ((op & 0x3ffffff) << 2) - vram;
      assert(relative >= 0 && relative < length, game + ' startup call must enter the payload');
      return payload + relative;
    };
    assert.equal(at(ready), call(prepare));
    assert.equal(at(ready + 12), 0x8fa40020);
    const wrapper = target(at(ready + 8));
    const init = rom.readUInt32BE(wrapper + 12);
    target(init);
    assert.equal(rom.readUInt32BE(wrapper + 28), call(main) - 0x04000000);
    let pc = loader;
    for (; pc < loader + 0x100 && at(pc) !== 0x03e00008; pc += 4)
      assert.notEqual(at(pc), init, game + ' must not initialize the reader before code DMA and memory clearing');
    assert(pc < loader + 0x100);
  }
}

function verifyFlashRamLayout(data: Uint8Array) {
  const rom = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const flash = 0x3fe0000;
  const meta = flash - 0x1000;
  verifyBootOrder(rom, meta);
  assert.equal(rom.length, 0x4000000);
  assert.equal(rom.subarray(0x3c, 0x40).toString('ascii'), 'EDEP');
  assert(rom.subarray(flash).every(byte => !byte));
  rom.fill(0xa5, flash);
  const table = rom.readUInt32BE(meta);
  const entries = rom.readUInt32BE(meta + 4);
  assert(table > 0 && entries > 0 && table + entries * 16 <= meta);
  const stride = rom.readUInt32BE(meta + 0x20);
  assert.equal(stride, Math.ceil(entries / 1024) * 16);
  for (let i = 1; i < entries; ++i) {
    const vrom = rom.readUInt32BE(table + 16 * i);
    assert(rom.readUInt32BE(table + 16 * (i - 1) + 4) <= vrom);
    if (i % stride === 0)
      assert.equal(rom.readUInt32BE(meta + 0x20 + 4 * (i / stride)), vrom);
  }
  for (const offset of [8, 16]) {
    const payload = rom.readUInt32BE(meta + offset);
    const length = rom.readUInt32BE(meta + offset + 4);
    assert(payload > 0 && length > 0 && payload + length <= meta);
    assert(rom.includes(Buffer.from([0x3c, 0x04, 0x13, 0xfd, 0x34, 0x84, 0xf0, offset])));
  }
  return { table, entries };
}

function verifyPack({ files }: GeneratorOutput) {
  const cart = files.find(f => f.name.endsWith('.z64'))!;
  const companion = files.find(f => f.name === cart.name + '.ndd')!;
  const log = files.find(f => f.name.includes('Cosmetics'))!.data;
  assert(typeof log === 'string' && typeof cart.data !== 'string' && typeof companion.data !== 'string');
  const rom = Buffer.from(cart.data.buffer, cart.data.byteOffset, cart.data.byteLength);
  const disk = Buffer.from(companion.data.buffer, companion.data.byteOffset, companion.data.byteLength);
  assert.equal(rom.length, 0x4000000);
  assert.equal(disk.length, 0x3dec800);
  const header = disk.subarray(PACK_HEADER_OFFSET, PACK_HEADER_OFFSET + 16);
  assert.equal(header.toString('ascii', 0, 8), 'OEX3PACK');
  assert(rom.indexOf(header) > 0 && rom.lastIndexOf(header) > rom.indexOf(header));
  const { table, entries } = verifyFlashRamLayout(rom);
  const dma = new Map<number, number>();
  for (let i = 0; i < entries; ++i) {
    const off = table + 16 * i;
    if (rom.readUInt32BE(off + 12) === 0xffffffff) {
      assert.equal(rom.readUInt32BE(off + 8), 0xffffffff);
      continue;
    }
    dma.set(rom.readUInt32BE(off), rom.readUInt32BE(off + 8));
  }
  const base = dma.get(0xf1110000)!;
  const index = rom.subarray(base, base + header.readUInt32BE(8));
  assert.equal(CRC32.buf(index) >>> 0, header.readUInt32BE(12));
  const scene = index.readUInt32BE(0);
  const audio = index.readUInt32BE(4);
  const cache = scene + audio * 2;
  const meta = 0x3fdf000;
  assert.equal(rom.readUInt32BE(meta + 24), 0x4f454333);
  assert.equal(rom.readUInt32BE(meta + 28), cache);
  assert(cache && cache <= 0x50000 && !(cache & 2047));
  assert(cache + index.length + 0x8000 <= 0x5b800);
  assert(table + entries * 16 <= meta - cache);
  assert(rom.subarray(meta - cache, meta).every(b => b === 0));
  assert.equal(index.length, 16 + 16 * index.readUInt32BE(8));
  const bundles = [];
  let prev = EXTERNAL_BASE + PACK_START;
  for (let off = 16; off < index.length; off += 16) {
    const start = index.readUInt32BE(off);
    const length = index.readUInt32BE(off + 4);
    const kind = index.readUInt32BE(off + 12);
    assert(kind === 0 || kind === 1);
    assert(start >= prev && length > 0 && length <= (kind ? audio : scene));
    assert.equal((start | length) & 2047, 0);
    prev = start + length;
    const bytes = disk.subarray(start - EXTERNAL_BASE, prev - EXTERNAL_BASE);
    assert.equal(CRC32.buf(bytes) >>> 0, index.readUInt32BE(off + 8));
    bundles.push({ start, end: prev, kind });
  }
  assert.equal(prev - EXTERNAL_BASE, index.readUInt32BE(12));
  for (const game of ['oot', 'mm'] as const) {
    const base = CONFIG[game].dmaAddr + (game === 'mm' ? 0x4d9f40 : 0);
    for (const [i, name] of FILES[game].entries()) {
      const at = base + 16 * i;
      const start = rom.readUInt32BE(at + 8);
      if (start === 0xffffffff)
        continue;
      if (start >= EXTERNAL_BASE) {
        assert.match(name, /^scenes\/.+_(scene|room_\d+)$/);
        const end = start + rom.readUInt32BE(at + 4) - rom.readUInt32BE(at);
        assert(bundles.some(b => !b.kind && start >= b.start && end <= b.end));
      } else {
        assert(start < meta - cache);
      }
    }
  }
  for (const addr of dma.values())
    assert(addr < meta - cache || bundles.some(b => b.kind && addr >= b.start && addr < b.end));
  const position = (name: string) => {
    const line = log.split('\n').find(l => l.includes('  ' + name));
    assert(line, name);
    return parseInt(line.trim().split(' ')[0], 16);
  };
  assert(!/  (?:custom\/(?:keep|eq_|mm_adult|.*voice|.*mask|music_seq_)|(?:mm|oot)\/objects)/.test(log));
  assert(dma.get(0xf1000000)! < meta - cache);
  return { position, disk, log, bundles, mapped: new Set(dma.values()), rom };
}

test('the Night category is reserved for BGM in both music formats', async () => {
  const oot = new JSZip().file('test.seq', Uint8Array.of(1)).file('test.meta', 'Test\n02\nfanfare\nField, nIgHt');
  const mm = new JSZip().file('02.zseq', Uint8Array.of(1)).file('categories.txt', '8-Night');
  await assert.rejects(readMusicTrack(oot, 'test.ootrs'), /Night category/);
  await assert.rejects(readMusicTrack(mm, 'test.mmrs'), /Night category/);
});

function cacheBuilder() {
  const builder = new RomBuilder(true);
  const symbols = { oot: new Map([['EXTERNAL_SCENE_PACK', [0x80000000]]]), mm: new Map([['EXTERNAL_SCENE_PACK', [0x80000000]]]) };
  for (const game of ['oot', 'mm'] as const)
    builder.addFile({ game, name: game + '/payload', type: 'uncompressed', data: new Uint8Array(16), vram: { [game]: [0x80000000, 0x80000010] } });
  return { builder, symbols };
}

test('night-only instruments are packed together and shared banks stay in ROM', async () => {
  for (const shared of [true, false]) {
    const { builder, symbols } = cacheBuilder();
    const { bank, sample } = sampleBank();
    bank[0x30] = 8;
    builder.addFile({ game: 'custom', name: 'custom/music_bank_96', type: 'uncompressed',
      data: bank, externalSamples: new Map([[0x30, sample]]) });
    for (const key of shared ? ['night_MM_TERMINA_FIELD', 'seq_OOT_TITLE'] : ['night_MM_TERMINA_FIELD'])
      builder.addFile({ game: 'custom', name: 'custom/music_' + key, type: 'uncompressed', sequenceBank: 96, data: new Uint8Array(64) });
    const { disk } = await buildAssetPack(builder, symbols);
    const addr = builder.fileByNameRequired('custom/music_bank_96').externalAddress;
    const ref = bank.readUInt32BE(0x34);
    assert.equal(addr === undefined, shared);
    assert.equal(ref < EXTERNAL_BASE, shared);
    if (!shared) {
      assert.deepEqual(disk.slice(ref - EXTERNAL_BASE, ref - EXTERNAL_BASE + sample.length), sample);
      assert.equal(disk[addr! - EXTERNAL_BASE + 0x30], 8);
    }
  }
});

test('capacity pressure can move scene bundles but never player assets or a room by itself', async () => {
  const { builder, symbols } = cacheBuilder();
  const resident = ['custom/oot_form_bank', 'custom/oot_human_voice_bank', 'mm/objects/object_link_goron', 'custom/music_seq_OOT_TITLE'];
  for (const [i, name] of resident.entries())
    builder.addFile({ game: 'custom', name, type: 'uncompressed', data: new Uint8Array(0x1000).fill(i) });
  for (let i = 0; i < 5; ++i)
    builder.addFile({ game: 'oot', name: 'oot/scenes/test' + i + '_scene', index: i + 10, type: 'uncompressed',
      vaddr: 0x100000 + i * 0x2000, data: new Uint8Array(0x2000) });
  builder.addFile({ game: 'oot', name: 'oot/scenes/other_room_0', index: 20, type: 'uncompressed',
    vaddr: 0x200000, data: new Uint8Array(0x2000) });
  builder.addFile({ game: 'raw', type: 'uncompressed', data: new Uint8Array(builder.metaOffset - 0xa000) });
  await buildAssetPack(builder, symbols);
  for (const name of [...resident, 'oot/scenes/other_room_0'])
    assert.equal(builder.fileByNameRequired(name).externalAddress, undefined);
  assert((await builder.measurePackedSize()).headroom >= 0);
  const impossible = cacheBuilder();
  impossible.builder.addFile({ game: 'raw', type: 'uncompressed', data: new Uint8Array(impossible.builder.metaOffset) });
  await assert.rejects(buildAssetPack(impossible.builder, impossible.symbols), RomCapacityError);
});

test('DD and SD cache fills, overlap, corruption retries and misses never access storage in play', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ootmm-stream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'stream');
  const src = 'src/common/external';
  execFileSync(process.env.CC || 'cc', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-idirafter', 'include',
    'scripts/external-stream.c', `${src}/disk.c`, `${src}/pack.c`, '-o', exe,
  ], { cwd: root });
  execFileSync(exe);
});

test('the same SDK disk loads through DD, SummerCart64 and EverDrive native SD and SPI interfaces', async t => {
  const disk = new Uint8Array(DISK_BYTES);
  const descriptor = Buffer.alloc(16);
  descriptor.write('OEX3PACK');
  descriptor.writeUInt32BE(32, 8);
  descriptor.writeUInt32BE(0x12345678, 12);
  writeDiskHeader(disk, descriptor);
  const block = 85 * 232;
  const offset = 64 * block;
  assert.equal(disk.length, 0x3dec800);
  assert.equal(Buffer.from(disk.subarray(0, 8)).toString('hex'), 'e848d31610160001');
  for (const lba of [0, 1, 8, 9, 14, 15]) {
    const reference = lba < 14 ? 0 : 14 * block;
    for (let i = 0; i < 85; ++i) {
      const start = lba * block + i * 232;
      assert.deepEqual(disk.subarray(start, start + 232), disk.subarray(reference, reference + 232));
    }
  }
  assert.deepEqual(disk.slice(offset, offset + 16), new Uint8Array(descriptor));
  for (let i = 16; i < 5 * 512; ++i)
    disk[offset + i] = (i * 37 + (i >> 8)) & 255;

  const dir = mkdtempSync(path.join(tmpdir(), 'ootmm-pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'reader');
  const src = 'src/common/external';
  execFileSync(process.env.CC || 'cc', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-I', src,
    'scripts/external-assets.c', ...['pack', 'card', 'disk'].map(name => `${src}/${name}.c`),
    '-o', exe,
  ], { cwd: root });
  execFileSync(exe, [], { input: disk.subarray(offset, offset + 5 * 512) });
});

test('optional asset disk, standalone samples, overflow warning and matching pairs for one seed', {
  skip: !process.env.OOTMM_TEST_ROMS,
}, async () => {
  const { generate } = await import('../lib/combo');
  const rom = (game: string) => new Uint8Array(readFileSync(path.join(root, '../../roms', game + '.z64')));
  const run = (opts: OptionsInput) => generate({
    oot: rom('oot'), mm: rom('mm'), opts, monitor: { onLog() {} },
  }).run();
  const sequence = async (size: number, categories = 'Field') => {
    const song = new JSZip();
    song.file('test.meta', 'Size check\n02\nbgm\n' + categories);
    song.file('test.seq', new Uint8Array(size));
    return song.generateAsync({ type: 'uint8array' });
  };
  const cosmetics = { music: await sequence(32, 'Field, nIgHt'), nightBgm: true, musicCategories: true };
  const checkPair = ({ files, hash }: GeneratorOutput) => {
    const cartridge = files.find(file => file.name.endsWith('.z64'))!;
    const disk = files.find(file => file.name.endsWith('.ndd'))!;
    assert(cartridge.name.startsWith(`OoTMM-${hash}-`));
    assert.equal(disk.name, cartridge.name + '.ndd');
    assert(typeof disk.data !== 'string' && typeof cartridge.data !== 'string');
    const descriptor = disk.data.slice(PACK_HEADER_OFFSET, PACK_HEADER_OFFSET + 16);
    assert.equal(new TextDecoder().decode(descriptor.slice(0, 8)), 'OEX3PACK');
    const bytes = Buffer.from(cartridge.data.buffer, cartridge.data.byteOffset, cartridge.data.byteLength);
    assert.equal(bytes.length, 64 * 1024 * 1024);
    assert.equal(bytes[0x3b], 0x43);
    const first = bytes.indexOf(descriptor);
    assert(first > 0 && bytes.lastIndexOf(descriptor) > first);
    return cartridge.name;
  };
  const diskOptions = { ...cosmetics, generateAssetDisk: true };
  const seed = await run({ seed: 'EXTERNAL-ASSET-SMOKE', cosmetics: diskOptions });
  const patch = seed.files.find(file => file.name.endsWith('.ootmm'))!.data;
  assert(typeof patch !== 'string');
  const again = await run({ mode: 'patch', patch, cosmetics: diskOptions });
  assert.equal(again.hash, seed.hash);
  assert.notEqual(checkPair(seed), checkPair(again));
  const normal = await run({ mode: 'patch', patch });
  assert(!normal.files.some(file => file.name.endsWith('.ndd')));
  const ordinary = normal.files.find(file => file.name.endsWith('.z64'))!.data;
  assert(typeof ordinary !== 'string' && ordinary[0x3b] === 0x4e);
  verifyFlashRamLayout(ordinary);
  checkPair(await run({ mode: 'patch', patch, cosmetics: { generateAssetDisk: true } }));
  const standaloneNight = await run({ mode: 'patch', patch, cosmetics });
  assert(!standaloneNight.files.some(file => file.name.endsWith('.ndd')));
  assert.match(String(standaloneNight.files.find(f => f.name.includes('Cosmetics'))!.data), /Night music[\s\S]*Size check/);
  const night = verifyPack(again);
  assert(night.mapped.has(EXTERNAL_BASE + night.position('custom/music_night_')));
  assert(!night.log.includes('custom/music_seq_'));
  for (const flags of [{ nightBgm: false }, { musicCategories: false }]) {
    const skipped = await run({ mode: 'patch', patch, cosmetics: { ...cosmetics, ...flags } });
    assert(!skipped.files.some(f => f.name.endsWith('.ndd')));
  }
  const small = await run({ mode: 'patch', patch, cosmetics: { music: await sequence(32), nightBgm: true } });
  assert(!small.files.some(f => f.name.endsWith('.ndd')));
  const oversized = await sequence(0x800000);
  await assert.rejects(run({ mode: 'patch', patch, cosmetics: { music: oversized } }), error =>
    error instanceof RomCapacityError && /enough space.*64 MB.*Generate Asset Disk/.test(error.message));
  const large = await run({ mode: 'patch', patch, cosmetics: { music: oversized, generateAssetDisk: true } });
  const overflow = verifyPack(large);
  assert(overflow.bundles.some(b => !b.kind));
  const { bank, sample, meta, file } = sampleBank();
  file.file('test.zbank', bank);
  file.file('test.bankmeta', meta);
  file.file('test.seq', new Uint8Array(32));
  file.file('test.meta', 'Test\n00\nbgm\n\nZSOUND:INST:0:NORM:note_deadbeef.zsound');
  const music = await new JSZip().file('Slots/OOT_TITLE/Test.ootrs', await file.generateAsync({ type: 'uint8array' }))
    .generateAsync({ type: 'uint8array' });
  const standalone = await run({ mode: 'patch', patch, cosmetics: { music, generateAssetDisk: false } });
  assert(!standalone.files.some(f => f.name.endsWith('.ndd')));
  const data = standalone.files.find(f => f.name.endsWith('.z64'))!.data;
  assert(typeof data !== 'string');
  const local = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  assert.equal(local[0x3b], 0x4e);
  assert(!local.includes(Buffer.from('OEX3PACK')));
  const { table, entries } = verifyFlashRamLayout(local);
  const sampleAddress = local.indexOf(sample);
  assert(sampleAddress > 0 && sampleAddress % 16 === 0);
  const localBank = Buffer.from(bank);
  localBank.writeUInt32BE(0x08005000, 0x30);
  localBank.writeUInt32BE(sampleAddress, 0x34);
  const addresses = Array.from({ length: entries }, (_, i) => local.readUInt32BE(table + i * 16 + 8));
  assert(addresses.includes(local.indexOf(localBank)));
  assert(!addresses.some(addr => (addr & 0xfc000000) === EXTERNAL_BASE));
  const sampled = verifyPack(await run({ mode: 'patch', patch, cosmetics: { music, generateAssetDisk: true } }));
  assert(sampled.rom.includes(sample));
  assert(!sampled.disk.includes(sample));
  assert(!sampled.log.includes('custom/music_bank_96'));
  assert(sampled.log.includes('Test'));
  const combined = await demoMusic();
  const voice = process.env.OOTMM_TEST_VOICE;
  const voices = voice ? {
    voiceOotAdultLink: voice, voiceOotChildLink: voice, voiceMmAdultLink: voice, voiceMmChildLink: voice,
  } : {};
  const packed = await run({ mode: 'patch', patch, cosmetics: { music: combined, nightBgm: true, generateAssetDisk: true, ...voices } });
  const { position, mapped, log, bundles } = verifyPack(packed);
  for (const scene of NIGHT_SCENES)
    assert(mapped.has(position('custom/music_night_' + scene) + EXTERNAL_BASE));
  assert.equal(bundles.filter(b => b.kind).length, NIGHT_SCENES.length);
  assert(!log.includes('custom/music_seq_'));
  assert(!log.includes('human_voice_bank'));
});
