#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <assert.h>

#define COMBO_COMBO_H
#define COMBO_META_ROM 0x03fdf000
#define PATCH_FUNC(a,b)
#define MIN(a,b) ((a) < (b) ? (a) : (b))
#define OS_MESG_NOBLOCK 0
#define OS_READ 0
typedef uint32_t u32;
typedef uint8_t u8;
typedef int32_t s32;
typedef int OSPiHandle;
typedef struct {
    struct { void* retQueue; } hdr;
    u32 devAddr, size;
    void* dramAddr;
} OSIoMesg;

static int faults, transfers, writes, corrupt, completions;
static int osSendMesg(void* queue, OSIoMesg* msg, int mode)
{
    assert(!mode && !queue && msg);
    ++completions;
    return 0;
}
static int osEPiStartDma(OSPiHandle* handle, OSIoMesg* msg, s32 direction);
#define osWritebackDCache(ptr,size) ((void)0)
#define Fault_AddHungupAndCrashImpl(a,b) (++faults)
#define Pack_ReadDiskBlock testReadBlock
#define Pack_ReadSdRange testReadSd
#include "../src/common/external/stream.c"
#undef Pack_ReadDiskBlock
#undef Pack_ReadSdRange

static u8 disk[PACK_DISK_BYTES], ram[PACK_CACHE_MAX + 16], cart[PACK_CACHE_MAX + 16];
static u8 work[PACK_WORK_SIZE + 16];
static u32 reserved;
static int locked;

static u8* target(u32 address, u32 size)
{
    u32 offset = address - PACK_CART - cartBase();
    assert(offset < reserved && size <= reserved - offset);
    return cart + offset;
}

int Pack_Dma(u8* dst, u32 address, u32 size)
{
    assert(locked && sLoading);
    memcpy(dst, target(address, size), size);
    if (corrupt)
    {
        --corrupt;
        dst[0] ^= 1;
    }
    return 1;
}

int Pack_WriteCart(u32 address, const u8* src, u32 size)
{
    assert(locked && sLoading && sDisk && !(address & 2047));
    ++writes;
    memcpy(target(address, size), src, size);
    return 1;
}

int Pack_CardCache(u32 address, u32 offset, u32 size)
{
    assert(!sDisk && sLoading && !sRam);
    ++transfers;
    ++writes;
    memcpy(target(address, size), disk + offset, size);
    return 1;
}

int testReadBlock(const PackBlock* b, u8* dst)
{
    assert(sDisk && sLoading);
    ++transfers;
    memcpy(dst, disk + b->offset, b->length);
    return 1;
}

int testReadSd(u8* dst, u32 offset, u32 size)
{
    assert(!sDisk && sLoading && sRam);
    ++transfers;
    memcpy(dst, disk + offset, size);
    return 1;
}

void Pack_Lock(void) { assert(!locked); locked = 1; }
void Pack_Unlock(void) { assert(locked); locked = 0; }
void Pack_Begin(void) { assert(sLoading); }
int Pack_TimedOut(void) { return 0; }
void Pack_Poll(int sleep) { (void)sleep; }
uint32_t Pack_RegRead(u32 addr) { (void)addr; abort(); }
void Pack_RegWrite(u32 addr, u32 data) { (void)addr; (void)data; abort(); }

static int osEPiStartDma(OSPiHandle* handle, OSIoMesg* msg, s32 direction)
{
    assert(!handle && direction == OS_READ && !sRam);
    memcpy(msg->dramAddr, target(PACK_CART + msg->devAddr, msg->size), msg->size);
    return osSendMesg(NULL, msg, 0);
}

static void replay(const PackIndex* index, int dd, int writable)
{
    reserved = index->sceneSize + 2 * index->musicSize;
    assert(reserved && reserved <= PACK_CACHE_MAX);
    memset(cart, 0x5a, sizeof(cart));
    memset(ram, 0x5a, sizeof(ram));
    memset(work, 0x5a, sizeof(work));
    Pack_InitCrc((PackBuffer*)work);
    Pack_StartCache(index, dd, work, writable ? NULL : ram);
    transfers = writes = faults = 0;
    corrupt = writable;
    u8 dst[0x1000];
    const PackEntry* prev = NULL;
    for (u32 i = 0; i < index->count; ++i)
    {
        const PackEntry* e = &index->entries[i];
        assert(Pack_Crc(disk + (e->start - PACK_TAG), e->length) == e->crc);
        External_SetLoading(1);
        if (e->music)
            External_PreloadMusic(e->start);
        else
            External_Read(e->start, dst, 16);
        assert(!corrupt && !faults);
        External_SetLoading(0);
        int count = transfers;
        for (u32 offset = 0; offset < e->length; offset += 0x2b0)
        {
            u32 n = MIN(e->length - offset, sizeof(dst));
            if (e->music)
            {
                OSIoMesg msg = { { NULL }, e->start + offset, n, dst };
                completions = 0;
                assert(!audioDma(NULL, &msg, OS_READ) && completions == 1);
            }
            else
            {
                u32 src = External_Read(e->start + offset, dst, n);
                if (src)
                    memcpy(dst, target(PACK_CART + src, n), n);
            }
            assert(!memcmp(dst, disk + (e->start - PACK_TAG) + offset, n));
        }
        if (e->music)
        {
            if (prev)
            {
                OSIoMesg msg = { { NULL }, prev->start, 512, dst };
                assert(!audioDma(NULL, &msg, OS_READ));
                assert(!memcmp(dst, disk + (prev->start - PACK_TAG), 512));
            }
            prev = e;
        }
        assert(!faults && !locked && count == transfers);
    }
    int count = transfers;
    External_Read(PACK_TAG + PACK_START, dst, 16);
    OSIoMesg bad = { { NULL }, PACK_TAG + PACK_START, 16, dst };
    assert(audioDma(NULL, &bad, OS_READ) == -1);
    External_PreloadMusic(PACK_TAG + PACK_START);
    assert(faults == 3 && count == transfers);
    assert(writable == !!writes);
    for (int i = 0; i < 16; ++i)
        assert(work[PACK_WORK_SIZE + i] == 0x5a && ram[reserved + i] == 0x5a && cart[reserved + i] == 0x5a);
    fprintf(stderr, "%s %s, %u bundles, %d transfers, %d writes, no gameplay I/O\n",
        dd ? "DD" : "SD", writable ? "cart" : "RAM", index->count, transfers, writes);
}

int main(int argc, char** argv)
{
    uint32_t words[0x3000 / 4];
    PackIndex* index = (PackIndex*)words;
    Pack_InitCrc((PackBuffer*)work);
    if (argc == 3)
    {
        FILE* input = fopen(argv[1], "rb");
        assert(input && fread(disk, 1, sizeof(disk), input) == sizeof(disk));
        fclose(input);
        input = fopen(argv[2], "rb");
        assert(input);
        size_t count = fread(words, 4, sizeof(words) / 4, input);
        fclose(input);
        for (size_t i = 0; i < count; ++i)
            words[i] = __builtin_bswap32(words[i]);
        assert(count == (index->count + 1) * 4);
    }
    else
    {
        index->sceneSize = 0x20000;
        index->musicSize = 0x18000;
        index->count = 6;
        index->end = PACK_DISK_BYTES;
        for (u32 i = 0; i < index->count; ++i)
        {
            uint32_t pos = 0x200000 + i * 0xa00000;
            PackEntry* e = &index->entries[i];
            e->music = i & 1;
            e->length = e->music ? index->musicSize : index->sceneSize;
            e->start = PACK_TAG + pos;
            for (u32 j = 0; j < e->length; ++j)
                disk[pos + j] = ((j * 173) ^ (j >> 7)) + i;
            e->crc = Pack_Crc(disk + pos, e->length);
        }
    }
    for (int d = 0; d < 2; ++d)
        for (int w = 0; w < 2; ++w)
            replay(index, d, w);
    return 0;
}
