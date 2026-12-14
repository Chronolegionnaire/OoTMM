#ifndef COMBO_EXTERNAL_H
#define COMBO_EXTERNAL_H

void External_Init(void);
void External_PreloadBank(u32 bank, u32 player);
void* External_ReserveAudio(u32 size);
void External_Read(u32 address, void* dst, u32 size);
const char* External_Status(void);

#endif
