#ifndef COMBO_EXTERNAL_DEVICE_H
#define COMBO_EXTERNAL_DEVICE_H

#include "pack.h"

void Pack_Lock(void);
void Pack_Unlock(void);
void Pack_Poll(int sleep);
void Pack_Begin(void);
#define PACK_WORK_SIZE 0x8000
#define PACK_AUDIO_MAX 0x5b800
#define PACK_CACHE_MAX 0x50000
#define PACK_META 0x03fdf000u
#define PACK_CART 0x10000000u

typedef struct {
    uint32_t start, length, crc, music;
} PackEntry;

typedef struct {
    uint32_t sceneSize, musicSize, count, end;
    PackEntry entries[];
} PackIndex;

void Pack_StartCache(const PackIndex* index, int disk, uint8_t* work, uint8_t* ram);
int Pack_WriteCart(uint32_t address, const uint8_t* src, uint32_t size);
int Pack_CardCache(uint32_t address, uint32_t offset, uint32_t size);
int Pack_TimedOut(void);
uint32_t Pack_RegRead(uint32_t address);
void Pack_RegWrite(uint32_t address, uint32_t value);
int Pack_Dma(uint8_t* dst, uint32_t address, uint32_t size);
int Pack_DrivePresent(void);
int Pack_ReadDisk(PackBuffer* buf);
int Pack_ReadDiskBlock(const PackBlock* block, uint8_t* data);
int Pack_ReadCard(PackBuffer* buf, const uint8_t* descriptor);

#endif
