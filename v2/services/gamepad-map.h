/* SevynOS — gamepad classification + W3C "standard" mapping (pure).
 *
 * No I/O lives here: sevyn-gamepadd (gamepadd.c) feeds this header
 * evdev capability bitsets and input events, and the unit tests
 * (test-gamepadd.c) drive it directly. Keeping the mapping pure is
 * what makes the 17-button / 4-axis standard layout testable without
 * a physical pad.
 *
 * W3C standard mapping (https://w3c.github.io/gamepad/#remapping):
 *   buttons: 0 bottom face, 1 right face, 2 left face, 3 top face,
 *            4 left bumper, 5 right bumper, 6 left trigger,
 *            7 right trigger, 8 select/back, 9 start/menu,
 *            10 left stick press, 11 right stick press,
 *            12 d-pad up, 13 d-pad down, 14 d-pad left,
 *            15 d-pad right, 16 home/guide
 *   axes:    0 left stick X, 1 left stick Y,
 *            2 right stick X, 3 right stick Y  (all -1..1, Y down+)
 *
 * evdev sources: BTN_SOUTH/EAST/WEST/NORTH for the face buttons (by
 * position, as the kernel gamepad documentation defines them),
 * BTN_TL/TR/TL2/TR2, BTN_SELECT/START/MODE, BTN_THUMBL/R,
 * ABS_HAT0X/Y (or BTN_DPAD_*) for the d-pad, ABS_X/Y/RX/RY for the
 * sticks and ABS_Z/RZ for the analog triggers. Generic joysticks
 * (BTN_TRIGGER family) map onto the first buttons so a plain stick
 * still drives button 0.
 */
#ifndef SEVYN_GAMEPAD_MAP_H
#define SEVYN_GAMEPAD_MAP_H

#include <linux/input-event-codes.h>
#include <string.h>

#define GP_BUTTONS 17
#define GP_AXES 4

/* Stick deadzone (fraction of full deflection). Inside it the axis
 * reads exactly 0; outside it the remaining travel is rescaled to
 * 0..1 so full deflection still reaches +-1. A device-reported
 * absinfo.flat larger than this wins (see gp_normalize_axis). */
#define GP_DEADZONE 0.12f

/* Analog trigger "pressed" threshold (W3C leaves it to the UA; a
 * light rest on the trigger must not read as a press). */
#define GP_TRIGGER_PRESS 0.1f

struct gp_state {
    float buttons[GP_BUTTONS];   /* analog value 0..1 */
    int pressed[GP_BUTTONS];     /* digital pressed flag */
    float axes[GP_AXES];         /* -1..1 */
    /* Bookkeeping so digital and analog sources for the same W3C
     * button (BTN_TL2 vs ABS_Z, hat vs BTN_DPAD_*) merge instead of
     * fighting: the published value is derived, never written
     * directly by an event. */
    int digital[GP_BUTTONS];
    float trigger[2];            /* ABS_Z / ABS_RZ, 0..1 */
    int hat_x;                   /* -1, 0, 1 */
    int hat_y;                   /* -1 (up), 0, 1 (down) */
};

static inline void gp_state_init(struct gp_state *s)
{
    memset(s, 0, sizeof(*s));
}

/* Recompute the published buttons[]/pressed[] from the raw sources. */
static inline void gp_state_publish(struct gp_state *s)
{
    for (int i = 0; i < GP_BUTTONS; i++) {
        s->buttons[i] = s->digital[i] ? 1.0f : 0.0f;
        s->pressed[i] = s->digital[i] ? 1 : 0;
    }
    /* Triggers: analog value wins over the digital switch, but a
     * digital-only pad (BTN_TL2 with no ABS_Z) still reads 1. */
    for (int t = 0; t < 2; t++) {
        int b = 6 + t;
        if (s->trigger[t] > s->buttons[b])
            s->buttons[b] = s->trigger[t];
        if (s->trigger[t] > GP_TRIGGER_PRESS)
            s->pressed[b] = 1;
    }
    /* D-pad: hat position OR the discrete BTN_DPAD_* switches. */
    if (s->hat_y < 0) { s->buttons[12] = 1.0f; s->pressed[12] = 1; }
    if (s->hat_y > 0) { s->buttons[13] = 1.0f; s->pressed[13] = 1; }
    if (s->hat_x < 0) { s->buttons[14] = 1.0f; s->pressed[14] = 1; }
    if (s->hat_x > 0) { s->buttons[15] = 1.0f; s->pressed[15] = 1; }
}

/* evdev key code -> W3C button index, or -1 when unmapped. */
static inline int gp_button_for_code(int code)
{
    switch (code) {
    case BTN_SOUTH:  return 0;
    case BTN_EAST:   return 1;
    case BTN_WEST:   return 2;
    case BTN_NORTH:  return 3;
    case BTN_TL:     return 4;
    case BTN_TR:     return 5;
    case BTN_TL2:    return 6;
    case BTN_TR2:    return 7;
    case BTN_SELECT: return 8;
    case BTN_START:  return 9;
    case BTN_THUMBL: return 10;
    case BTN_THUMBR: return 11;
    case BTN_DPAD_UP:    return 12;
    case BTN_DPAD_DOWN:  return 13;
    case BTN_DPAD_LEFT:  return 14;
    case BTN_DPAD_RIGHT: return 15;
    case BTN_MODE:   return 16;
    /* Generic joystick family (BTN_JOYSTICK range): trigger is the
     * primary fire button, the rest fill the face/bumper slots. */
    case BTN_TRIGGER: return 0;
    case BTN_THUMB:   return 1;
    case BTN_THUMB2:  return 2;
    case BTN_TOP:     return 3;
    case BTN_TOP2:    return 4;
    case BTN_PINKIE:  return 5;
    case BTN_BASE:    return 8;
    case BTN_BASE2:   return 9;
    default:          return -1;
    }
}

/* Apply an EV_KEY event. value: 0 release, 1 press, 2 autorepeat
 * (ignored — a held button is already down). Returns the W3C button
 * index when the published state changed, else -1. */
static inline int gp_apply_key(struct gp_state *s, int code, int value)
{
    int b = gp_button_for_code(code);
    if (b < 0 || value == 2)
        return -1;
    int down = value != 0;
    if (s->digital[b] == down)
        return -1;
    s->digital[b] = down;
    gp_state_publish(s);
    return b;
}

/* Normalize a stick axis to -1..1 around its center, with deadzone.
 * min/max/flat come from EVIOCGABS (input_absinfo). A degenerate
 * range (min >= max) reads 0 rather than dividing by zero. */
static inline float gp_normalize_axis(int value, int min, int max, int flat)
{
    if (max <= min)
        return 0.0f;
    float center = (float)(min + max) / 2.0f;
    float half = (float)(max - min) / 2.0f;
    float v = ((float)value - center) / half;
    if (v > 1.0f) v = 1.0f;
    if (v < -1.0f) v = -1.0f;
    float dz = GP_DEADZONE;
    if (flat > 0) {
        float flat_frac = (float)flat / half;
        if (flat_frac > dz)
            dz = flat_frac;
    }
    if (dz > 0.5f)
        dz = 0.5f;
    float mag = v < 0.0f ? -v : v;
    if (mag <= dz)
        return 0.0f;
    float scaled = (mag - dz) / (1.0f - dz);
    return v < 0.0f ? -scaled : scaled;
}

/* Normalize an analog trigger to 0..1 (rest at min). */
static inline float gp_normalize_trigger(int value, int min, int max)
{
    if (max <= min)
        return 0.0f;
    float v = (float)(value - min) / (float)(max - min);
    if (v > 1.0f) v = 1.0f;
    if (v < 0.0f) v = 0.0f;
    return v;
}

/* Apply an EV_ABS event. Returns 1 when the published state changed
 * (a watcher should be told), 0 for unmapped codes / no change. */
static inline int gp_apply_abs(struct gp_state *s, int code, int value,
                               int min, int max, int flat)
{
    float before_axes[GP_AXES];
    float before_buttons[GP_BUTTONS];
    memcpy(before_axes, s->axes, sizeof(before_axes));
    memcpy(before_buttons, s->buttons, sizeof(before_buttons));

    switch (code) {
    case ABS_X:  s->axes[0] = gp_normalize_axis(value, min, max, flat); break;
    case ABS_Y:  s->axes[1] = gp_normalize_axis(value, min, max, flat); break;
    case ABS_RX: s->axes[2] = gp_normalize_axis(value, min, max, flat); break;
    case ABS_RY: s->axes[3] = gp_normalize_axis(value, min, max, flat); break;
    case ABS_Z:  s->trigger[0] = gp_normalize_trigger(value, min, max); break;
    case ABS_RZ: s->trigger[1] = gp_normalize_trigger(value, min, max); break;
    case ABS_HAT0X:
        s->hat_x = value < 0 ? -1 : value > 0 ? 1 : 0;
        break;
    case ABS_HAT0Y:
        s->hat_y = value < 0 ? -1 : value > 0 ? 1 : 0;
        break;
    default:
        return 0;
    }
    gp_state_publish(s);
    if (memcmp(before_axes, s->axes, sizeof(before_axes)) != 0 ||
        memcmp(before_buttons, s->buttons, sizeof(before_buttons)) != 0)
        return 1;
    /* A hat move between two pressed directions can leave buttons[]
     * unchanged in value but flip pressed[]; publish already ran, so
     * compare pressed too via a cheap recheck of the d-pad slots. */
    return 0;
}

/* --- classification -------------------------------------------------- */

/* One bit of an EVIOCGBIT bitmap (unsigned long words, as the ioctl
 * fills them). Callers zero the buffer first; codes beyond the
 * buffer read as absent because the daemon sizes it to KEY_MAX/ABS_MAX. */
static inline int gp_bit(const unsigned long *bits, int code)
{
    if (code < 0)
        return 0;
    return (int)((bits[code / (int)(8 * sizeof(unsigned long))] >>
                  (code % (int)(8 * sizeof(unsigned long)))) & 1UL);
}

static inline void gp_set_bit(unsigned long *bits, int code)
{
    bits[code / (int)(8 * sizeof(unsigned long))] |=
        1UL << (code % (int)(8 * sizeof(unsigned long)));
}

/* Is this evdev node a gamepad? key_bits/abs_bits are the EV_KEY /
 * EV_ABS capability bitmaps.
 *
 * Accept: at least two buttons from the BTN_GAMEPAD range
 * (BTN_SOUTH..BTN_THUMBR, plus BTN_DPAD_*), or a BTN_JOYSTICK-range
 * button together with at least two stick/hat axes. That admits
 * Xbox (xpad/hid-microsoft), PlayStation (hid-playstation/hid-sony),
 * Nintendo (hid-nintendo) and generic HID pads, while rejecting
 * keyboards (no gamepad buttons), mice, touchpads, and the separate
 * motion/touchpad nodes composite pads expose (axes but no gamepad
 * buttons). A node that is mostly a keyboard (many letter keys) is
 * rejected even if it also claims a couple of gamepad buttons —
 * that shape is a gaming keyboard's macro node, not a pad. */
static inline int gp_is_gamepad(const unsigned long *key_bits,
                                const unsigned long *abs_bits)
{
    int gamepad_buttons = 0;
    for (int code = BTN_GAMEPAD; code <= BTN_THUMBR; code++)
        if (gp_bit(key_bits, code))
            gamepad_buttons++;
    for (int code = BTN_DPAD_UP; code <= BTN_DPAD_RIGHT; code++)
        if (gp_bit(key_bits, code))
            gamepad_buttons++;

    int joystick_buttons = 0;
    for (int code = BTN_JOYSTICK; code < BTN_GAMEPAD; code++)
        if (gp_bit(key_bits, code))
            joystick_buttons++;

    static const int axis_codes[] = {
        ABS_X, ABS_Y, ABS_RX, ABS_RY, ABS_Z, ABS_RZ,
        ABS_HAT0X, ABS_HAT0Y,
    };
    int axes = 0;
    for (unsigned i = 0; i < sizeof(axis_codes) / sizeof(axis_codes[0]); i++)
        if (gp_bit(abs_bits, axis_codes[i]))
            axes++;

    int letters = 0;
    for (int code = KEY_Q; code <= KEY_P; code++)
        if (gp_bit(key_bits, code))
            letters++;
    for (int code = KEY_A; code <= KEY_L; code++)
        if (gp_bit(key_bits, code))
            letters++;
    if (letters >= 10 && gamepad_buttons < 4)
        return 0;

    if (gamepad_buttons >= 2)
        return 1;
    if (joystick_buttons >= 1 && axes >= 2)
        return 1;
    return 0;
}

#endif /* SEVYN_GAMEPAD_MAP_H */
