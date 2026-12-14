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
EXPORT_SYMBOL(EXTERNAL_PACK, sPackDescriptor);
static u32 sBankSize __attribute__((section(".data"))) = 0;
EXPORT_SYMBOL(EXTERNAL_BANK_SIZE, sBankSize);

#if defined(GAME_OOT)
void* External_ReserveAudio(u32 size)
{
    u32* heap = (u32*)0x8010a1b4;
    if (*heap != 0xfff00 || size > PACK_AUDIO_MAX)
        return NULL;
    *heap -= size;
    return (void*)(HEAP_BASE - size);
}
#endif

static u32 sMask;
static int sLive;
static char sStatus[] = "Pack DD 00000000";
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

void External_Init(void)
{
    if (sPackDescriptor[0] != 0x4f455832 || sPackDescriptor[1] != 0x5041434b)
        return;

    const u8* descriptor = (const u8*)sPackDescriptor;
    sMessage = "Pack unavailable";
    u32 size = sPackDescriptor[2];
    if (size < 16 || size > 0x8000 || (size & 15) || sBankSize > (PACK_AUDIO_MAX - PACK_WORK_SIZE - size) / 2 || (sBankSize & 15))
        goto failed;
    u8* memory = External_ReserveAudio(PACK_WORK_SIZE + size + 2 * sBankSize);
    if (!memory)
        goto failed;
    PackBuffer* buf = (PackBuffer*)(memory + PACK_WORK_SIZE - sizeof(PackBuffer));
    sDma = buf->dma;
    Pack_InitCrc(buf);

    u32 mask = __osDisableInt();
    int ok = 0;
    int disk = 0;
    Pack_Begin();
    if (waitPi() && !(IO_READ(MI_INTR_REG) & MI_INTR_PI))
    {
        disk = Pack_DrivePresent();
        if (disk)
            ok = Pack_ReadDisk(buf) && Pack_Validate(buf, descriptor);
        else
        {
            sStatus[5] = 'S';
            ok = Pack_ReadCard(buf, descriptor);
        }
        waitPi();
    }
    if (ok && disk)
        __osResetGlobalIntMask(0x800);
    __osRestoreInt(mask);
    if (!ok || sPiError)
        goto failed;
    if (comboDmaLoadFile(NULL, PACK_INDEX) != size)
        goto failed;
    uint32_t* index = (uint32_t*)(memory + PACK_WORK_SIZE + 2 * sBankSize);
    comboDmaLoadFile(index, PACK_INDEX);
    if (Pack_Crc((const u8*)index, size) != sPackDescriptor[3] ||
        index[1] < PACK_START || index[1] > PACK_DISK_BYTES ||
        index[2] > size / 4 || index[3] > size / 16 ||
        16 + index[2] * 4 + index[3] * 16 > size ||
        (index[0] && (index[0] != 4 + index[2] + index[3] * 4 ||
                      index[0] + PACK_BANK_COUNT * 2 > size / 4 || !sBankSize)))
        goto failed;
    Pack_StartWorker(index, disk, memory, sBankSize);
    sLive = 1;
    for (int i = 0; i < 8; ++i)
        sStatus[8 + i] = "0123456789abcdef"[(sPackDescriptor[3] >> (28 - 4 * i)) & 15];
    sMessage = sStatus;
    return;

failed:
    Fault_AddHungupAndCrashImpl("External assets", sStatus[5] == 'S' ? "Try matching NDD in /OOTMM/" : "Check matching NDD file");
}

const char* External_Status(void)
{
    return sMessage;
}
