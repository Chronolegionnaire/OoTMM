#include <combo.h>
#include <combo/external.h>
#include "device.h"

extern u32 __osDisableInt(void);
extern void __osRestoreInt(u32);

typedef struct
{
    uint32_t start, end, prefixEnd, rom;
} VoiceSpan;

typedef struct
{
    u32 offset, end;
    u8 data[PACK_MAX_BLOCK];
} Block;

#define TAIL_SIZE 0x2000
typedef struct
{
    u32 offset, end;
    u8 data[TAIL_SIZE];
} Tail;

typedef struct
{
    OSThread thread;
    OSMesgQueue queue;
    OSMesg messages[64];
    const uint32_t* index;
    const uint32_t* banks[2];
    u32 bankSize;
    int disk;
    unsigned next;
    u32 pending[4];
    Block blocks[2];
    Tail tails[2];
    ALIGNED(16) u8 stack[4096];
} Worker;

_Static_assert(sizeof(Worker) + sizeof(PackBuffer) <= PACK_WORK_SIZE, "External worker exceeds reserved memory");
static Worker* sWorker;

#if defined(DEBUG) && defined(GAME_OOT)
volatile u32 gExternalReads;
#endif

static u8* bankBuffer(Worker* w, u32 slot)
{
    return (u8*)w + PACK_WORK_SIZE + slot * w->bankSize;
}

static Block* getBlock(u32 offset, PackBlock* b, int ahead)
{
    Worker* w = sWorker;
    const uint32_t* index = w->index;
    if (offset >= index[1] || !Pack_Locate(offset, b) || b->index >= index[2])
        return NULL;
    for (int i = 0; i < 2; ++i)
        if (w->blocks[i].offset == b->offset)
        {
            w->next = i ^ 1;
            return &w->blocks[i];
        }

    u32 mask = __osDisableInt();
    unsigned victim = w->next;
    if (ahead)
    {
        for (int i = 0; i < 2; ++i)
            if (w->blocks[i].offset && w->blocks[i].end == b->offset)
                victim = i;
    }
    Block* slot = &w->blocks[victim];
    Tail* tail = &w->tails[victim];
    int rotate = ahead && slot->offset && slot->end == b->offset &&
                 slot->end - slot->offset >= TAIL_SIZE;
    if (rotate)
    {
        tail->offset = 0;
        __osRestoreInt(mask);
        memcpy(tail->data, slot->data + (slot->end - slot->offset - TAIL_SIZE), TAIL_SIZE);
        mask = __osDisableInt();
        tail->end = slot->end;
        tail->offset = slot->end - TAIL_SIZE;
    }
    slot->offset = 0;
    __osRestoreInt(mask);
    for (int i = 0; i < 2; ++i)
    {
#if defined(DEBUG) && defined(GAME_OOT)
        ++gExternalReads;
#endif
        Pack_Begin();
        if (w->disk ? Pack_ReadDiskBlock(b, slot->data) :
                      Pack_ReadSdRange(slot->data, b->offset, b->length))
        {
            if (Pack_Crc(slot->data, b->length) == index[4 + 4 * index[3] + b->index])
            {
                mask = __osDisableInt();
                slot->end = b->offset + b->length;
                slot->offset = b->offset;
                w->next = victim ^ 1;
                __osRestoreInt(mask);
                return slot;
            }
        }
    }
    return NULL;
}

static void transfer(OSIoMesg* msg)
{
    u32 pos = msg->devAddr - PACK_TAG;
    u32 size = msg->size;
    u8* dst = msg->dramAddr;
    const uint32_t* bank = NULL;
    if (!dst)
    {
        Worker* w = sWorker;
        bank = w->index + w->index[0] + 2 * (msg->devAddr - 0x60);
        if (w->banks[size] == bank)
            goto done;
        w->banks[size] = NULL;
        dst = bankBuffer(w, size);
        pos = bank[0] - PACK_TAG;
        size = bank[1];
    }
    while (size)
    {
        PackBlock b;
        Block* block = getBlock(pos, &b, 0);
        if (!block)
        {
            Fault_AddHungupAndCrashImpl("External read failed", "Check companion disk");
            return;
        }
        u32 n = b.offset + b.length - pos;
        if (n > size)
            n = size;
        memcpy(dst, block->data + (pos - b.offset), n);
        dst += n;
        pos += n;
        size -= n;
    }
    if (bank)
        sWorker->banks[msg->size] = bank;
    else
        osWritebackDCache(msg->dramAddr, msg->size);
done:
    osSendMesg(msg->hdr.retQueue, (OSMesg)msg, OS_MESG_NOBLOCK);
}

static void processRequest(Worker* w, OSMesg request)
{
    if ((u32)request < 0x80000000)
    {
        PackBlock b;
        u32 hint = (u32)request - PACK_TAG;
        u32 pos = hint & ~1u;
        getBlock(pos, &b, hint & 1);
        for (unsigned i = 0; i < ARRAY_COUNT(w->pending); ++i)
            if (w->pending[i] == pos)
                w->pending[i] = 0;
    }
    else
        transfer((OSIoMesg*)request);
}

static void run(void* arg)
{
    Worker* w = arg;
    for (;;)
    {
        OSMesg request;
        osRecvMesg(&w->queue, &request, OS_MESG_BLOCK);
        processRequest(w, request);
    }
}

void Pack_StartWorker(const uint32_t* index, int disk, void* memory, uint32_t bankSize)
{
    Worker* w = memory;
    memset(w, 0, sizeof(*w));
    sWorker = w;
    w->index = index;
    w->bankSize = bankSize;
    w->disk = disk;
    osCreateMesgQueue(&w->queue, w->messages, ARRAY_COUNT(w->messages));
    osCreateThread(&w->thread, 23, run, w, w->stack + sizeof(w->stack), 11);
    osStartThread(&w->thread);
}

void External_Read(u32 address, void* dst, u32 size)
{
    OSMesgQueue done;
    OSMesg result;
    OSIoMesg msg;
    osCreateMesgQueue(&done, &result, 1);
    msg.hdr.retQueue = &done;
    msg.devAddr = address;
    msg.dramAddr = dst;
    msg.size = size;
    osSendMesg(&sWorker->queue, &msg, OS_MESG_BLOCK);
    osRecvMesg(&done, NULL, OS_MESG_BLOCK);
}

void External_PreloadBank(u32 bank, u32 player)
{
    Worker* w = sWorker;
    if (!w || !w->index[0] || bank < 0x60 || bank >= 0xf0)
        return;
    const uint32_t* range = w->index + w->index[0] + 2 * (bank - 0x60);
    u32 slot = player != 0;
    if (!range[1] || range[1] > w->bankSize || range[0] < PACK_TAG + PACK_START ||
        range[0] > PACK_TAG + w->index[1] - range[1] || w->banks[slot] == range)
        return;
    External_Read(bank, NULL, slot);
}

static const VoiceSpan* findVoice(u32 address)
{
    const uint32_t* index = sWorker->index;
    const VoiceSpan* spans = (const VoiceSpan*)(index + 4);
    u32 lo = 0, hi = index[3];
    while (lo < hi)
    {
        u32 mid = (lo + hi) / 2;
        if (address < spans[mid].start)
            hi = mid;
        else if (address >= spans[mid].end)
            lo = mid + 1;
        else
            return &spans[mid];
    }
    return NULL;
}

static void prefetch(u32 offset, int continuation)
{
    Worker* w = sWorker;
    u32 mask = __osDisableInt();
    int freeSlot = -1;
    for (unsigned i = 0; i < ARRAY_COUNT(w->pending); ++i)
    {
        if ((i < ARRAY_COUNT(w->blocks) && w->blocks[i].offset == offset) || w->pending[i] == offset)
        {
            __osRestoreInt(mask);
            return;
        }
        if (!w->pending[i])
            freeSlot = i;
    }
    if (freeSlot >= 0)
        w->pending[freeSlot] = offset;
    __osRestoreInt(mask);
    if (freeSlot >= 0 && osSendMesg(&w->queue, (OSMesg)(PACK_TAG + offset + continuation), OS_MESG_NOBLOCK))
        w->pending[freeSlot] = 0;
}

static void warmVoice(const VoiceSpan* clip)
{
    PackBlock b;
    u32 pos = clip->prefixEnd - clip->start > 0x1000 ? clip->prefixEnd - 0x1000 : clip->start;
    if (!Pack_Locate(pos - PACK_TAG, &b))
        return;
    prefetch(b.offset, 0);
    if (PACK_TAG + b.offset + b.length < clip->end &&
        PACK_TAG + b.offset + b.length - pos <= TAIL_SIZE)
        prefetch(b.offset + b.length, 1);
}

static void readSample(OSIoMesg* msg, const VoiceSpan* clip)
{
    Worker* w = sWorker;
    u8* dst = msg->dramAddr;
    u32 pos = msg->devAddr - PACK_TAG;
    u32 size = msg->size;
    u32 ahead = 0;
    while (size && PACK_TAG + pos < clip->end)
    {
        u32 mask = __osDisableInt();
        u32 next = 0;
        u32 n = 0;
        for (int i = 0; i < 2; ++i)
        {
            const Block* b = &w->blocks[i];
            const Tail* tail = &w->tails[i];
            if (b->offset && pos >= b->offset && pos < b->end)
            {
                next = b->end;
                n = next - pos;
                if (n > size)
                    n = size;
                memcpy(dst, b->data + (pos - b->offset), n);
                w->next = i ^ 1;
                break;
            }
            if (tail->offset && pos >= tail->offset && pos < tail->end)
            {
                next = tail->end;
                n = next - pos;
                if (n > size)
                    n = size;
                memcpy(dst, tail->data + (pos - tail->offset), n);
                break;
            }
        }
        __osRestoreInt(mask);
        if (!n)
        {
            PackBlock b;
            if (!Pack_Locate(pos, &b))
                break;
            next = b.offset + b.length;
            n = next - pos;
            if (n > size)
                n = size;
            External_Read(PACK_TAG + pos, dst, n);
        }
        if (!ahead)
            ahead = next;
        pos += n;
        dst += n;
        size -= n;
    }
    if (size)
        memset(dst, 0, size);
    osWritebackDCache(msg->dramAddr, msg->size);
    if (ahead && PACK_TAG + ahead < clip->end &&
        PACK_TAG + ahead - msg->devAddr <= TAIL_SIZE)
        prefetch(ahead, 1);
}

static s32 audioDma(OSPiHandle* handle, OSIoMesg* msg, s32 direction)
{
    u32 addr = msg->devAddr;
    if ((addr & 0xfc000000) != PACK_TAG || direction != OS_READ)
        return osEPiStartDma(handle, msg, direction);

    const VoiceSpan* clip = findVoice(addr);
    if (!clip || clip->prefixEnd != clip->end)
    {
        Worker* w = sWorker;
        for (int i = 0; i < 2; ++i)
        {
            const uint32_t* range = w->banks[i];
            if (!range)
                continue;
            if (!clip)
            {
                if (msg->size > range[1] || addr - range[0] > range[1] - msg->size)
                    continue;
            }
            else if (clip->end > range[0] + range[1] || clip->prefixEnd < range[0])
                continue;
            else if (addr < range[0])
            {
                if (addr + msg->size > clip->prefixEnd)
                    break;
                msg->devAddr = clip->rom + addr - clip->start;
                return osEPiStartDma(handle, msg, direction);
            }
            u32 n = clip && clip->end - addr < msg->size ? clip->end - addr : msg->size;
            memcpy(msg->dramAddr, bankBuffer(w, i) + (addr - range[0]), n);
            if (n < msg->size)
                memset((u8*)msg->dramAddr + n, 0, msg->size - n);
            osWritebackDCache(msg->dramAddr, msg->size);
            return osSendMesg(msg->hdr.retQueue, msg, OS_MESG_NOBLOCK);
        }
    }
    if (clip && (addr + msg->size <= clip->prefixEnd ||
                 (clip->prefixEnd == clip->end && msg->size <= 0x1000)))
    {
        if (clip->prefixEnd < clip->end)
        {
            u32 warm = clip->prefixEnd - clip->start > 0x2800 ? clip->prefixEnd - 0x2800 : clip->start;
            if (addr <= warm && warm < addr + msg->size)
                warmVoice(clip);
        }
        msg->devAddr = clip->rom + addr - clip->start;
        return osEPiStartDma(handle, msg, direction);
    }
    if (clip && msg->size <= 0x1000)
    {
        readSample(msg, clip);
        return osSendMesg(msg->hdr.retQueue, msg, OS_MESG_NOBLOCK);
    }
    return osSendMesg(&sWorker->queue, msg, OS_MESG_BLOCK);
}

#if defined(GAME_OOT)
PATCH_FUNC(0x800009e0, audioDma);
#else
PATCH_FUNC(0x800808d4, audioDma);
#endif
