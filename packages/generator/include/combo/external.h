#ifndef COMBO_EXTERNAL_H
#define COMBO_EXTERNAL_H

void External_Init(void);
void External_PreloadMusic(u32 address);
void External_SetLoading(int loading);
void* External_ReserveAudio(u32 size);
u32 External_Read(u32 address, void* dst, u32 size);
const char* External_Status(void);

#endif
