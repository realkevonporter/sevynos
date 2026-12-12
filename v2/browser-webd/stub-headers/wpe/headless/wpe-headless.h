/* STUB header for local syntax checking only. See ../wpe-platform.h. */
#ifndef STUB_WPE_HEADLESS_H
#define STUB_WPE_HEADLESS_H

#include <wpe/wpe-platform.h>

G_BEGIN_DECLS
WPEDisplay *wpe_display_headless_new(void);
WPEDisplay *wpe_display_headless_new_for_device(const char *name, GError **error);
G_END_DECLS
#endif
