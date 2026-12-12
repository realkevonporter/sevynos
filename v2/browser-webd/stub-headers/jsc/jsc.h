/* STUB header for local syntax checking only. */
#ifndef STUB_JSC_H
#define STUB_JSC_H
#include <glib-object.h>
G_BEGIN_DECLS
typedef struct _JSCValue JSCValue;
char *jsc_value_to_string(JSCValue *value);
gboolean jsc_value_is_string(JSCValue *value);
G_END_DECLS
#endif
