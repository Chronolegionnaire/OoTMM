#include <combo.h>
#include <combo/dma.h>
#include <combo/external.h>
#include "device.h"

extern u32 __osDisableInt(void);
extern void __osRestoreInt(u32);
extern void __osPiGetAccess(void);
extern void __osPiRelAccess(void);
extern void __osResetGlobalIntMask(u32);

static u32 sPackDescriptor[4] __attribute__((section(".data"))) = { 0 };
EXPORT_SYMBOL(EXTERNAL_SCENE_PACK, sPackDescriptor);

#if defined(GAME_OOT)
void* External_ReserveAudio(u32 size)
{
    static u32 reserved;
    u32* heap = (u32*)0x8010a1b4;
    if (*heap != 0xfff00 - reserved || size > PACK_AUDIO_MAX - reserved)
        return NULL;
    *heap -= size;
    reserved += size;
    return (void*)(HEAP_BASE - reserved);
}
#endif

static u32 sMask;
static int sLive;
static char sStatus[] = "DD RAM 00000000";
static const char* sMessage;
static u32 sStart;
static int sPiError;
static u8* sDma;

static u32 count(void)
{
    u32 value;
    __asm__ volatile("mfc0 %0,$9" : "=r"(value));
    return value;
}

int Pack_TimedOut(void)
{
    return sPiError || count() - sStart > 2 * 46875000u;
}

static int waitPi(void)
{
    for (int i = 0; i < 65536; ++i)
        if (!(IO_READ(PI_STATUS_REG) & (PI_STATUS_DMA_BUSY | PI_STATUS_IO_BUSY)))
            return 1;
    sPiError = 1;
    return 0;
}

void Pack_Begin(void)
{
    sStart = count();
    sPiError = 0;
}

void Pack_Lock(void)
{
    if (sLive)
    {
        __osPiGetAccess();
        sMask = __osDisableInt();
    }
}

void Pack_Unlock(void)
{
    if (sLive)
    {
        waitPi();
        __osRestoreInt(sMask);
        __osPiRelAccess();
    }
}

void Pack_Poll(int sleep)
{
    if (!sLive)
        return;
    Pack_Unlock();
    if (sleep)
        Sleep_Usec(200);
    Pack_Lock();
}

uint32_t Pack_RegRead(uint32_t address)
{
    return waitPi() ? IO_READ(address) : ~0u;
}

void Pack_RegWrite(uint32_t address, uint32_t value)
{
    if (waitPi())
        IO_WRITE(address, value);
}

int Pack_Dma(u8* dst, uint32_t address, uint32_t size)
{
    if (size > 512 * PACK_SD_BATCH || !size || !waitPi())
        return 0;
    u8* target = dst && !(((u32)dst | size) & 15) ? dst : sDma;
    osInvalDCache(target, size);
    IO_WRITE(PI_DRAM_ADDR_REG, (u32)target & 0x1fffffff);
    IO_WRITE(PI_CART_ADDR_REG, address);
    IO_WRITE(PI_WR_LEN_REG, size - 1);
    if (!waitPi())
    {
        IO_WRITE(PI_STATUS_REG, PI_STATUS_RESET | PI_STATUS_CLR_INTR);
        return 0;
    }
    IO_WRITE(PI_STATUS_REG, PI_STATUS_CLR_INTR);
    if (dst && dst != target)
        memcpy(dst, sDma, size);
    return 1;
}

int Pack_WriteCart(uint32_t address, const uint8_t* src, uint32_t size)
{
    if (!size || size > 2048 || ((address | size | (u32)src) & 15) ||
        address < PACK_CART + PACK_META - PACK_CACHE_MAX || address > PACK_CART + PACK_META - size || !waitPi())
        return 0;
    osWritebackDCache((void*)src, size);
    IO_WRITE(PI_DRAM_ADDR_REG, (u32)src & 0x1fffffff);
    IO_WRITE(PI_CART_ADDR_REG, address);
    IO_WRITE(PI_RD_LEN_REG, size - 1);
    int ok = waitPi();
    IO_WRITE(PI_STATUS_REG, PI_STATUS_CLR_INTR | (ok ? 0 : PI_STATUS_RESET));
    return ok;
}

static int probeCache(int disk, u32 base)
{
    Pack_Begin();
    if (!disk)
        return Pack_CardCache(base, PACK_OFFSET & ~2047u, 2048) &&
               Pack_Dma(sDma, base + (PACK_OFFSET & 2047), 16) &&
               !memcmp(sDma, sPackDescriptor, 16);

    for (int i = 0; i < 2; ++i)
    {
        u32 word = i ? 0 : 0xc47a31e5;
        ((u32*)sDma)[0] = word;
        if (!Pack_WriteCart(base, sDma, 16) || !Pack_Dma(sDma, base, 16) || *(u32*)sDma != word)
            return 0;
    }
    return 1;
}

void External_Init(void)
{
    if (sPackDescriptor[0] != 0x4f455833 || sPackDescriptor[1] != 0x5041434b)
        return;

    u32 size = sPackDescriptor[2];
    if (size < 32 || size > 0x3000 || (size & 15) || comboDmaLoadFile(NULL, PACK_INDEX) != size)
        goto failed;
    u8* work = External_ReserveAudio(PACK_WORK_SIZE + size);
    if (!work)
        goto failed;
    PackBuffer* buf = (PackBuffer*)work;
    PackIndex* index = (PackIndex*)(work + PACK_WORK_SIZE);
    sDma = buf->dma;
    Pack_InitCrc(buf);
    comboDmaLoadFile(index, PACK_INDEX);
    if (Pack_Crc((u8*)index, size) != sPackDescriptor[3] || index->count != size / 16 - 1 ||
        index->sceneSize > PACK_CACHE_MAX || index->musicSize > PACK_CACHE_MAX / 2 ||
        ((index->sceneSize | index->musicSize) & 2047) || index->end > PACK_DISK_BYTES)
        goto failed;
    u32 bytes = index->sceneSize + index->musicSize * 2;
    if (!bytes || bytes > PACK_CACHE_MAX)
        goto failed;

    u32 mask = __osDisableInt();
    int ok = 0, disk = 0, cart = 0;
    Pack_Begin();
    if (waitPi() && !(IO_READ(MI_INTR_REG) & MI_INTR_PI) &&
        Pack_RegRead(PACK_CART + PACK_META + 0x18) == 0x4f454333 &&
        Pack_RegRead(PACK_CART + PACK_META + 0x1c) == bytes)
    {
        disk = Pack_DrivePresent();
        if (disk)
            ok = Pack_ReadDisk(buf) && Pack_Validate(buf, (u8*)sPackDescriptor);
        else
        {
            sStatus[0] = 'S';
            ok = Pack_ReadCard(buf, (u8*)sPackDescriptor);
        }
        if (ok && !sPiError)
            cart = probeCache(disk, PACK_CART + PACK_META - bytes);
        waitPi();
    }
    if (ok && disk)
        __osResetGlobalIntMask(0x800);
    __osRestoreInt(mask);
    if (!ok || sPiError)
        goto failed;
    u8* ram = cart ? NULL : External_ReserveAudio(bytes);
    if (!cart && !ram)
        goto failed;
    Pack_StartCache(index, disk, work, ram);
    sLive = 1;
    if (cart)
        memcpy(sStatus + 3, "CRT", 3);
    for (int i = 0; i < 8; ++i)
        sStatus[7 + i] = "0123456789abcdef"[(sPackDescriptor[3] >> (28 - 4 * i)) & 15];
    sMessage = sStatus;
    return;

failed:
    Fault_AddHungupAndCrashImpl("External assets", sStatus[0] == 'S' ? "Check SD and NDD" : "Check matching NDD file");
}

const char* External_Status(void)
{
    return sMessage;
}
