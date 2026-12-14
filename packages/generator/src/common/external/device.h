#ifndef COMBO_EXTERNAL_DEVICE_H
#define COMBO_EXTERNAL_DEVICE_H

#include "pack.h"

void Pack_Lock(void);
void Pack_Unlock(void);
void Pack_Poll(int sleep);
void Pack_Begin(void);
#define PACK_WORK_SIZE 0x10000
#define PACK_AUDIO_MAX 0x5b800
#define PACK_BANK_MAX ((PACK_AUDIO_MAX - PACK_WORK_SIZE) / 2)
#define PACK_BANK_COUNT 0x90
void Pack_StartWorker(const uint32_t* index, int disk, void* memory, uint32_t bankSize);
int Pack_TimedOut(void);
uint32_t Pack_RegRead(uint32_t address);
void Pack_RegWrite(uint32_t address, uint32_t value);
int Pack_Dma(uint8_t* dst, uint32_t address, uint32_t size);
int Pack_DrivePresent(void);
int Pack_ReadDisk(PackBuffer* buf);
int Pack_ReadDiskBlock(const PackBlock* block, uint8_t* data);
int Pack_ReadCard(PackBuffer* buf, const uint8_t* descriptor);

#endif
