#ifndef COMBO_ENEMY_ROOM_PROFILE_H
#define COMBO_ENEMY_ROOM_PROFILE_H

#ifdef OOTMM_PROFILE_ENEMY_ROOM_LOAD
typedef struct
{
    u32 scene;
    s32 room;
    u32 frame;
    u32 sequence;
    u32 batchTicks;
    u32 modelTicks;
    u32 overlayReadTicks;
    u32 overlayVerifyTicks;
    u32 overlayRelocateTicks;
    u32 overlayReads;
} EnemyRoomProfile;

extern volatile EnemyRoomProfile gEnemyRoomProfile;
extern int gEnemyRoomProfileActive;

static inline u32 enemyRoomProfileCount(void)
{
    u32 count;
    __asm__ volatile("mfc0 %0, $9" : "=r"(count) :: "memory");
    return count;
}

#define ENEMY_ROOM_PROFILE_START(name) u32 name = enemyRoomProfileCount()
#define ENEMY_ROOM_PROFILE_END(field, start) do { \
    if (gEnemyRoomProfileActive) \
        gEnemyRoomProfile.field += enemyRoomProfileCount() - (start); \
} while (0)
#else
#define ENEMY_ROOM_PROFILE_START(name) ((void)0)
#define ENEMY_ROOM_PROFILE_END(field, start) ((void)0)
#endif

#endif
