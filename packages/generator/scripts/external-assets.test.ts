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
import { PAYLOAD_LAYOUT } from '../lib/combo/config';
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
  assert.equal(header.toString('ascii', 0, 8), 'OEX2PACK');
  assert(rom.indexOf(header) > 0 && rom.lastIndexOf(header) > rom.indexOf(header));
  const { table, entries } = verifyFlashRamLayout(rom);
  const dma = new Map<number, number>();
  for (let i = 0; i < entries; ++i) {
    const off = table + 16 * i;
    dma.set(rom.readUInt32BE(off), rom.readUInt32BE(off + 8));
  }
  const base = dma.get(0xf1110000)!;
  const index = rom.subarray(base, base + header.readUInt32BE(8));
  assert.equal(CRC32.buf(index) >>> 0, header.readUInt32BE(12));
  const spans = index.readUInt32BE(12);
  const complete = new Set<number>();
  let prevEnd = EXTERNAL_BASE + PACK_START;
  for (let i = 0; i < spans; ++i) {
    const p = 16 + i * 16;
    const start = index.readUInt32BE(p);
    const end = index.readUInt32BE(p + 4);
    const size = index.readUInt32BE(p + 8) - start;
    const local = index.readUInt32BE(p + 12);
    assert(start >= prevEnd && end > start && size >= 0 && start + size <= end);
    const off = start - EXTERNAL_BASE;
    if (start + size === end)
      complete.add(off);
    assert.deepEqual(rom.subarray(local, local + size), disk.subarray(off, off + size));
    prevEnd = end;
  }
  let n = 0;
  for (const { offset, size } of packBlocks()) {
    if (offset >= index.readUInt32BE(4))
      break;
    assert.equal(CRC32.buf(disk.subarray(offset, offset + size)) >>> 0, index.readUInt32BE(16 + spans * 16 + n * 4));
    ++n;
  }
  assert.equal(n, index.readUInt32BE(8));
  const position = (name: string) => {
    const line = log.split('\n').find(l => l.includes('  ' + name));
    assert(line, name);
    return parseInt(line.trim().split(' ')[0], 16);
  };
  const mapped = new Set(dma.values());
  const checkLocal = (name: string) => {
    const start = position(name);
    assert(!mapped.has(EXTERNAL_BASE + start), name);
    const line = log.split('\n').find(l => l.includes('  ' + name))!;
    const length = Number(line.trim().split(/\s+/)[1]);
    assert([...mapped].some(local => local < 0x3fdf000 &&
      rom.subarray(local, local + length).equals(disk.subarray(start, start + length))), name);
  };
  for (const name of ['custom/keep', 'custom/mm_adult_link', 'custom/mm_adult_link_spin_attack_vtx_1'])
    checkLocal(name);
  const names = dma.get(0xf1000000)!;
  const start = position('custom/music_names');
  assert(names > 0 && names < 0x3fdf000);
  assert.deepEqual(rom.subarray(names, names + 0x6000), disk.subarray(start, start + 0x6000));
  return { position, disk, log, spans, mapped, complete, checkLocal };
}

test('the Night category is reserved for BGM in both music formats', async () => {
  const oot = new JSZip().file('test.seq', Uint8Array.of(1)).file('test.meta', 'Test\n02\nfanfare\nField, nIgHt');
  const mm = new JSZip().file('02.zseq', Uint8Array.of(1)).file('categories.txt', '8-Night');
  await assert.rejects(readMusicTrack(oot, 'test.ootrs'), /Night category/);
  await assert.rejects(readMusicTrack(mm, 'test.mmrs'), /Night category/);
});

test('limited ROM space keeps voice read-ahead and completes looping instruments first', async () => {
  const builder = new RomBuilder(true);
  const symbols = { oot: new Map([['EXTERNAL_PACK', [0x80000000]]]), mm: new Map([['EXTERNAL_PACK', [0x80000000]]]) };
  for (const game of ['oot', 'mm'] as const)
    builder.addFile({ game, type: 'uncompressed', data: new Uint8Array(16), vram: { [game]: [0x80000000, 0x80000010] } });
  builder.addFile({ game: 'custom', type: 'uncompressed', external: true,
    data: new Uint8Array(0x8000), voiceRanges: [{ start: 0, size: 0x8000 }] });
  const bank = Buffer.alloc(0x50);
  bank.writeUInt32BE(0x08005000, 0);
  bank.writeUInt32BE(0x08006000, 16);
  bank.writeUInt32BE(32, 24);
  bank.writeUInt32BE(0xffffffff, 40);
  builder.addFile({ game: 'custom', type: 'uncompressed', external: true, data: bank, externalSamples: new Map([
    [0, new Uint8Array(0x5000).fill(1)], [16, new Uint8Array(0x6000).fill(2)],
  ]) });
  const headroom = 12672 * 2 + 0x6000 + 0x1000 + 128;
  builder.measurePackedSize = async () => ({ files: 0, extraDma: 0, total: 0, headroom });
  const { log } = await buildAssetPack(builder, symbols);
  const index = Buffer.from(builder.fileByNameRequired('external/index').data);
  const sizes = [16, 32, 48].map(off => index.readUInt32BE(off + 8) - index.readUInt32BE(off));
  assert.deepEqual(sizes, [12672, 12672, 0x6000]);
  assert(log.includes('1/2 custom instrument samples fully cached in ROM'));
  assert(builder.currentPaddr() + index.length + 16 <= headroom);
});

test('shared title samples stay in ROM without shortening voice or file-select read-ahead', async () => {
  const builder = new RomBuilder(true);
  const symbols = { oot: new Map([['EXTERNAL_PACK', [0x80000000]]]), mm: new Map([['EXTERNAL_PACK', [0x80000000]]]) };
  for (const game of ['oot', 'mm'] as const)
    builder.addFile({ game, type: 'uncompressed', data: new Uint8Array(16), vram: { [game]: [0x80000000, 0x80000010] } });
  builder.addFile({ game: 'custom', type: 'uncompressed', external: true,
    data: new Uint8Array(0x8000), voiceRanges: [{ start: 0, size: 0x8000 }] });
  const samples = [0x5000, 0x5000, 0x5000, 0x6000, 0x5000].map((size, i) => new Uint8Array(size).fill(i + 1));
  const shared = new Uint8Array(8192).fill(6);
  const field = [...samples.slice(0, 3), shared, shared.slice(), new Uint8Array(7552).fill(7)];
  const menus = [undefined, 'title', 'fileSelect'] as const;
  for (const [i, notes] of [field, samples.slice(2, 4), samples.slice(4)].entries()) {
    const data = Buffer.alloc(notes.length * 16);
    notes.forEach((sample, j) => data.writeUInt32BE(0x08000000 + sample.length, j * 16));
    builder.addFile({ game: 'custom', type: 'uncompressed', external: true, name: 'custom/music_bank_' + (96 + i),
      data, menuMusic: menus[i], externalSamples: new Map(notes.map((sample, j) => [16 * j, sample])) });
  }
  const headroom = 12672 * 2 + 6336 * 3 + shared.length + 0x5000 + 0x6000 + 0x1000 + 320;
  builder.measurePackedSize = async () => ({ files: 0, extraDma: 0, total: 0, headroom });
  const { log, menuFiles } = await buildAssetPack(builder, symbols);
  const index = Buffer.from(builder.fileByNameRequired('external/index').data);
  const sizes = Array.from({ length: index.readUInt32BE(12) }, (_, i) =>
    index.readUInt32BE(24 + i * 16) - index.readUInt32BE(16 + i * 16));
  assert.deepEqual(sizes, [12672, 6336, 6336, 0x5000, 8192, 8192, 6336, 0x6000, 12672]);
  assert.deepEqual(menuFiles, ['custom/music_bank_97', 'custom/music_bank_98']);
  assert(log.includes('2/2 title instrument samples fully cached in ROM'));
  assert(builder.currentPaddr() + index.length + 16 + 32 + 16 <= headroom);
});

test('music preloads use contiguous bank ranges and stay inside the audio reservation', async () => {
  const builder = new RomBuilder(true);
  const exports = new Map([['EXTERNAL_PACK', [0x80000000]], ['EXTERNAL_BANK_SIZE', [0x80000010]]]);
  const payloads = [Buffer.alloc(32), Buffer.alloc(32)];
  for (const [i, game] of (['oot', 'mm'] as const).entries())
    builder.addFile({ game, type: 'uncompressed', data: payloads[i], vram: { [game]: [0x80000000, 0x80000020] } });
  builder.addFile({ game: 'custom', type: 'uncompressed', external: true,
    data: new Uint8Array(0x8000), voiceRanges: [{ start: 0, size: 0x8000 }] });
  for (const id of [96, 239]) {
    const data = Buffer.alloc(32);
    data.writeUInt32BE(0x08024000, 0);
    data.writeUInt32BE(0x0800c000, 16);
    builder.addFile({ game: 'custom', type: 'uncompressed', external: true, name: 'custom/music_bank_' + id,
      data, externalSamples: new Map([[0, new Uint8Array(0x24000).fill(id)], [16, new Uint8Array(0xc000).fill(id + 1)]]) });
  }
  const headroom = 0x2a000;
  builder.measurePackedSize = async () => ({ files: 0, extraDma: 0, total: 0, headroom });
  const { disk, log } = await buildAssetPack(builder, { oot: exports, mm: exports });
  const index = Buffer.from(builder.fileByNameRequired('external/index').data);
  const table = index.readUInt32BE(0) * 4;
  const window = payloads[0].readUInt32BE(16);
  assert.equal(table, 16 + 5 * 16 + index.readUInt32BE(8) * 4);
  assert.equal(window, payloads[1].readUInt32BE(16));
  assert(window && 0x10000 + index.length + window * 2 <= 0x5b800);
  assert(builder.currentPaddr() + index.length + 16 <= headroom);
  assert.equal(index.readUInt32BE(24) - index.readUInt32BE(16), 12672);
  assert.match(log, /2 instrument banks preloaded/);
  for (const [i, id] of [96, 239].entries()) {
    const span = 32 + 32 * i;
    const pair = table + (id - 96) * 8;
    const start = index.readUInt32BE(pair);
    const end = start + index.readUInt32BE(pair + 4);
    assert.equal(start + 0x1000, index.readUInt32BE(span + 8));
    assert.equal(end, index.readUInt32BE(span + 20));
    assert.equal(index.readUInt32BE(span + 4), index.readUInt32BE(span + 16));
    assert(end - start <= window);
    assert.equal(disk[start - EXTERNAL_BASE], id);
    assert.equal(disk[end - 1 - EXTERNAL_BASE], id + 1);
  }
});

test('scene music packs soundfonts and sequences into unused space in the existing bank window', async () => {
  const builder = new RomBuilder(true);
  const exports = new Map([['EXTERNAL_PACK', [0x80000000]], ['EXTERNAL_BANK_SIZE', [0x80000010]]]);
  const oot = Buffer.alloc(32);
  for (const game of ['oot', 'mm'] as const)
    builder.addFile({ game, type: 'uncompressed', data: game === 'oot' ? oot : Buffer.alloc(32),
      vram: { [game]: [0x80000000, 0x80000020] } });
  const music = (name: string, data: Buffer, sequenceBank?: number) =>
    builder.addFile({ game: 'custom', type: 'uncompressed', external: true, name, data, sequenceBank });
  music('custom/music_seq_scene', Buffer.alloc(0x600, 6), 97);
  for (const [id, size] of [[96, 0x30000], [97, 0x4000]]) {
    const data = Buffer.alloc(32);
    data.writeUInt32BE(0x08000000 + size);
    builder.addFile({ game: 'custom', type: 'uncompressed', external: true, name: 'custom/music_bank_' + id,
      data, externalSamples: new Map([[0, Buffer.alloc(size, id)]]) });
  }
  music('custom/music_seq_other', Buffer.alloc(0x500, 5), 96);
  music('custom/music_night_duplicate', Buffer.alloc(0x600, 6), 97);
  music('custom/music_night_scene', Buffer.alloc(0x800, 8), 97);
  music('custom/music_seq_large', Buffer.alloc(0x30000, 7), 97);
  builder.measurePackedSize = async () => ({ files: 0, extraDma: 0, total: 0, headroom: 0x13000 });
  const { disk } = await buildAssetPack(builder, { oot: exports, mm: exports });
  const index = Buffer.from(builder.fileByNameRequired('external/index').data);
  const table = index.readUInt32BE(0) * 4;
  assert(table);
  const window = oot.readUInt32BE(16);
  assert.equal(index.readUInt32BE(table + 4), window);
  assert.equal(index.readUInt32BE(table) + window, builder.fileByNameRequired('custom/music_bank_96').externalAddress);
  const start = index.readUInt32BE(table + 8);
  const size = index.readUInt32BE(table + 12);
  assert.equal(size, 0x4000 + 32 + 0x600 + 0x800);
  assert.equal(builder.fileByNameRequired('custom/music_night_duplicate').externalAddress,
    builder.fileByNameRequired('custom/music_seq_scene').externalAddress);
  assert(size < window);
  assert.equal(disk[start - EXTERNAL_BASE + 0x4020], 6);
  assert.equal(disk[start - EXTERNAL_BASE + size - 1], 8);
  assert.equal(disk[start - EXTERNAL_BASE + size], 7);
});

test('shared sequence storage lets the next bank fit one disk block without growing the pack', async () => {
  const builder = new RomBuilder(true);
  const exports = new Map([['EXTERNAL_PACK', [0x80000000]], ['EXTERNAL_BANK_SIZE', [0x80000010]]]);
  for (const game of ['oot', 'mm'] as const)
    builder.addFile({ game, type: 'uncompressed', data: Buffer.alloc(32), vram: { [game]: [0x80000000, 0x80000020] } });
  const add = (name: string, length: number, sequenceBank?: number) =>
    builder.addFile({ game: 'custom', type: 'uncompressed', name, external: true, data: Buffer.alloc(length), sequenceBank });
  add('custom/music_bank_96', 0x1000);
  add('custom/music_seq_A', 0x2000, 96);
  add('custom/music_night_B', 0x2000, 96);
  add('custom/music_bank_97', 0x400);
  add('custom/music_seq_C', 0x2000, 97);
  await buildAssetPack(builder, { oot: exports, mm: exports });
  const offset = (name: string) => builder.fileByNameRequired('custom/music_' + name).externalAddress! - EXTERNAL_BASE;
  const [first, second] = packBlocks();
  assert.equal(offset('seq_A'), offset('night_B'));
  assert(offset('seq_A') + 0x2000 <= first.offset + first.size);
  assert(offset('bank_97') >= second.offset);
  assert(offset('seq_C') + 0x2000 <= second.offset + second.size);
  assert(offset('seq_C') + 0x2000 <= offset('bank_96') + 0x7400);
});

test('mono and stereo sample DMA survives slow reads, overlapping buffers and a CRC retry', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ootmm-stream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'stream');
  const src = 'src/common/external';
  execFileSync(process.env.CC || 'cc', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-idirafter', 'include',
    'scripts/external-stream.c', `${src}/disk.c`, `${src}/pack.c`, '-o', exe,
  ], { cwd: root });
  execFileSync(exe, [], { input: Uint8Array.from({ length: 50058 }, (_, i) => (i * 37 + (i >> 8)) & 255) });
});

test('the same SDK disk loads through DD, SummerCart64 and EverDrive native SD and SPI interfaces', async t => {
  const disk = new Uint8Array(DISK_BYTES);
  const descriptor = Buffer.alloc(16);
  descriptor.write('OEX2PACK');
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
    assert.equal(new TextDecoder().decode(descriptor.slice(0, 8)), 'OEX2PACK');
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
  assert(overflow.mapped.has(EXTERNAL_BASE + overflow.position('custom/music_seq_')));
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
  assert(!local.includes(Buffer.from('OEX2PACK')));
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
  const font = sampled.position('custom/music_bank_96');
  const off = sampled.disk.readUInt32BE(font + 0x34) - EXTERNAL_BASE;
  assert(sampled.complete.has(off));
  assert(sampled.log.includes('1/1 custom instrument samples fully cached in ROM'));
  assert(sampled.log.includes('Test'));
  assert.deepEqual(new Uint8Array(sampled.disk.subarray(off, off + sample.length)), sample);
  sampled.checkLocal('custom/music_bank_96');
  sampled.checkLocal('custom/music_seq_OOT_TITLE');
  assert(sampled.log.includes('1/1 title instrument samples fully cached in ROM'));
  assert.equal(sampled.disk[font + 0x30], 8);
  const combined = await demoMusic();
  const voice = process.env.OOTMM_TEST_VOICE;
  const voices = voice ? {
    voiceOotAdultLink: voice, voiceOotChildLink: voice, voiceMmAdultLink: voice, voiceMmChildLink: voice,
  } : {};
  const packed = await run({ mode: 'patch', patch, cosmetics: { music: combined, nightBgm: true, generateAssetDisk: true, ...voices } });
  const { position, disk, spans, mapped, log, checkLocal } = verifyPack(packed);
  for (const scene of NIGHT_SCENES)
    assert(mapped.has(position('custom/music_night_' + scene) + EXTERNAL_BASE));
  assert.equal(log.match(/custom\/music_night_/g)?.length, NIGHT_SCENES.length);
  assert.equal(log.match(/  custom\/music_seq_/g)?.length, 5);
  for (const slot of ['OOT_TITLE', 'OOT_FILE_SELECT'])
    checkLocal('custom/music_seq_' + slot);
  for (const scene of ['OOT_HYRULE_FIELD', 'MM_TERMINA_FIELD']) {
    const day = position('custom/music_seq_' + scene);
    const night = position('custom/music_night_' + scene);
    assert(mapped.has(day + EXTERNAL_BASE));
    assert(!disk.subarray(day, day + 64).equals(disk.subarray(night, night + 64)));
  }
  assert(spans >= 1);
  if (voice) {
    assert(spans > 1);
    for (const game of ['oot', 'mm'])
      assert(mapped.has(EXTERNAL_BASE + position(`custom/${game}_human_voice_bank`)));
  }
});
