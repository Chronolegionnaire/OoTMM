#include <combo.h>
#include <combo/external.h>
#include "device.h"

typedef struct
{
    PackBuffer card;
    u8 sector[2048];
    u8 block[PACK_MAX_BLOCK];
} Workspace;

_Static_assert(sizeof(Workspace) <= PACK_WORK_SIZE, "Scene reader exceeds reserved memory");
_Static_assert(PACK_WORK_SIZE + 0x3000 + PACK_CACHE_MAX <= PACK_AUDIO_MAX, "Scene cache exceeds audio reservation");
_Static_assert(PACK_META == COMBO_META_ROM, "Cache must end before metadata");

static const PackIndex* sIndex;
static const PackEntry* volatile sSlots[3];
static Workspace* sWork;
static u8* sRam;
static int sDisk;
static int sLast;
static volatile int sLoading;

#if defined(DEBUG) && defined(GAME_OOT)
volatile u32 gExternalReads;
#endif

void Pack_StartCache(const PackIndex* index, int disk, uint8_t* work, uint8_t* ram)
{
    sIndex = index;
    sDisk = disk;
    sRam = ram;
    sWork = (Workspace*)work;
    sSlots[0] = sSlots[1] = sSlots[2] = NULL;
    sLast = 1;
}

void External_SetLoading(int loading)
{
    sLoading = loading;
}

static u32 slotOffset(int slot)
{
    return slot ? sIndex->sceneSize + (slot - 1) * sIndex->musicSize : 0;
}

static u32 cartBase(void)
{
    return PACK_META - sIndex->sceneSize - 2 * sIndex->musicSize;
}

static int fill(const PackEntry* e, int slot)
{
    u32 offset = slotOffset(slot);
    u32 cart = PACK_CART + cartBase() + offset;
    u32 pos = e->start - PACK_TAG;
    u32 crc = ~0u;
    PackBlock block = { 0 };
    if (!sDisk)
    {
        Pack_Begin();
        if (sRam)
            return Pack_ReadSdRange(sRam + offset, pos, e->length) &&
                   Pack_Crc(sRam + offset, e->length) == e->crc;
        if (!Pack_CardCache(cart, pos, e->length))
            return 0;
    }
    for (u32 i = 0; i < e->length; i += 2048)
    {
        u8* chunk = sRam ? sRam + offset + i : sWork->sector;
        if (sDisk)
        {
            u32 done = 0;
            while (done < 2048)
            {
                if (pos >= block.offset + block.length)
                {
                    Pack_Begin();
                    if (!Pack_Locate(pos, &block) || !Pack_ReadDiskBlock(&block, sWork->block))
                        return 0;
                }
                u32 n = MIN(block.offset + block.length - pos, 2048 - done);
                memcpy(chunk + done, sWork->block + (pos - block.offset), n);
                done += n;
                pos += n;
            }
        }
        if (!sRam)
        {
            Pack_Lock();
            int ok = (!sDisk || Pack_WriteCart(cart + i, chunk, 2048)) &&
                Pack_Dma(chunk, cart + i, 2048);
            Pack_Unlock();
            if (!ok)
                return 0;
        }
        crc = Pack_CrcUpdate(crc, chunk, 2048);
    }
    return ~crc == e->crc;
}

static int load(u32 address, u32 music)
{
    if (!sLoading || !sIndex)
        return 0;
    for (u32 i = 0; i < sIndex->count; ++i)
    {
        const PackEntry* e = &sIndex->entries[i];
        if (e->start != address || e->music != music)
            continue;
        if (!e->length || ((address | e->length) & 2047) ||
            e->length > (music ? sIndex->musicSize : sIndex->sceneSize) ||
            address < PACK_TAG + PACK_START || address + e->length > PACK_TAG + sIndex->end)
            break;
        int slot = music ? 3 - sLast : 0;
        sSlots[slot] = NULL;
        for (int attempt = 0; attempt < 2; ++attempt)
        {
#if defined(DEBUG) && defined(GAME_OOT)
            ++gExternalReads;
#endif
            if (fill(e, slot))
            {
                sSlots[slot] = e;
                if (music)
                    sLast = slot;
                return 1;
            }
        }
        break;
    }
    return 0;
}

void External_PreloadMusic(u32 address)
{
    if ((address & 0xfc000000) != PACK_TAG)
        return;
    for (int i = 1; i <= 2; ++i)
        if (sSlots[i] && sSlots[i]->start == address)
        {
            sLast = i;
            return;
        }
    if (!load(address, 1))
        Fault_AddHungupAndCrashImpl("Night preload", "Check companion disk");
}

static int contains(const PackEntry* e, u32 address, u32 size)
{
    return e && size <= e->length && address - e->start <= e->length - size;
}

u32 External_Read(u32 address, void* dst, u32 size)
{
    if (!contains(sSlots[0], address, size) &&
        (!load(address, 0) || !contains(sSlots[0], address, size)))
    {
        Fault_AddHungupAndCrashImpl("Scene cache miss", "Check scene pack");
        return 0;
    }
    u32 offset = address - sSlots[0]->start;
    if (!sRam)
        return cartBase() + offset;
    memcpy(dst, sRam + offset, size);
    osWritebackDCache(dst, size);
    return 0;
}

static s32 audioDma(OSPiHandle* handle, OSIoMesg* msg, s32 direction)
{
    u32 addr = msg->devAddr;
    if ((addr & 0xfc000000) != PACK_TAG || direction != OS_READ)
        return osEPiStartDma(handle, msg, direction);

    for (int i = 1; i <= 2; ++i)
    {
        const PackEntry* e = sSlots[i];
        if (!contains(e, addr, msg->size))
            continue;
        u32 offset = slotOffset(i) + (addr - e->start);
        if (!sRam)
        {
            msg->devAddr = cartBase() + offset;
            return osEPiStartDma(handle, msg, direction);
        }
        memcpy(msg->dramAddr, sRam + offset, msg->size);
        osWritebackDCache(msg->dramAddr, msg->size);
        return osSendMesg(msg->hdr.retQueue, msg, OS_MESG_NOBLOCK);
    }
    Fault_AddHungupAndCrashImpl("Audio cache miss", "Check scene pack");
    return -1;
}

#if defined(GAME_OOT)
PATCH_FUNC(0x800009e0, audioDma);
#else
PATCH_FUNC(0x800808d4, audioDma);
#endif
