#include <combo.h>
#include <combo/dma.h>

int comboMultibyteCharSize(u8 c)
{
    switch (c)
    {
    case 0x05:
    case 0x13:
    case 0x0e:
    case 0x0c:
    case 0x1e:
    case 0x06:
    case 0x14:
    case 0x11:
        return 2;
    case 0x07:
    case 0x12:
        return 3;
    case 0x15:
        return 4;
    }
    return 1;
}

/* Instant text */
static int DisplayTextBox_LoadFile(u8* dst, u32 vromAddr, u32 size)
{
    u8 buffer[1024];
    int ret;
    u32 i;
    u8 c;
    int len;

    u8* start = dst;
    int foreign = (vromAddr & VROM_FOREIGN_OFFSET) != 0;
    ret = LoadFile(buffer, vromAddr, size);
    *dst++ = 8;

    i = foreign ? 11 : 0; /* Skip Tatl's textbox header. */
    while (i < size)
    {
        c = buffer[i++];
        if (foreign)
        {
            if (c == 0xbf)
            {
                *dst++ = 2;
                gPlay->msgCtx.msgLength = dst - start;
                break;
            }
            if (c < 0x10)
            {
                *dst++ = 5;
                *dst++ = c == 5 ? 0x44 : 0x40 + c;
                continue;
            }
            if (c == 0x13)
                continue;
            if (c == 0x11)
                c = 1;
            if (c == 0x12)
                c = 4;
        }
        if (c == 0x10)
        {
            *dst++ = 9;
        }
        *dst++ = c;
        len = comboMultibyteCharSize(c);
        while (len-- > 1)
            *dst++ = buffer[i++];
        if (c == 0x04)
        {
            *dst++ = 8;
        }
    }
    return ret;
}

PATCH_CALL(0x800dcc7c, DisplayTextBox_LoadFile);
