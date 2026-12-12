/* Minimal JSON value, parser and serializer for sevyn-webd.
 *
 * The daemon deliberately does not depend on json-glib: the control
 * plane only needs objects/arrays/strings/numbers/bools/null, and one
 * less library in the image closure matters. Values are heap trees;
 * json_free() releases a whole tree. Object key order is insertion
 * order, which keeps TabState output stable for the shell/harness.
 */
#ifndef SEVYN_WEBD_JSON_H
#define SEVYN_WEBD_JSON_H

#include <stdbool.h>
#include <stddef.h>

typedef enum {
    JSON_NULL,
    JSON_BOOL,
    JSON_NUM,
    JSON_STR,
    JSON_ARR,
    JSON_OBJ
} JsonType;

typedef struct Json Json;
struct Json {
    JsonType type;
    bool boolean;      /* JSON_BOOL */
    double num;        /* JSON_NUM */
    char *str;         /* JSON_STR (owned) */
    Json **items;      /* JSON_ARR / JSON_OBJ values */
    char **keys;       /* JSON_OBJ keys, parallel to items */
    size_t len, cap;
};

Json *json_new_null(void);
Json *json_new_bool(bool v);
Json *json_new_num(double v);
Json *json_new_str(const char *v);        /* copies; NULL -> "" */
Json *json_new_arr(void);
Json *json_new_obj(void);
void json_free(Json *j);

/* Takes ownership of `value`. Replaces an existing key in place. */
void json_obj_set(Json *obj, const char *key, Json *value);
void json_arr_push(Json *arr, Json *value);   /* takes ownership */

Json *json_obj_get(const Json *obj, const char *key);   /* borrowed */
const char *json_obj_get_str(const Json *obj, const char *key, const char *fallback);
double json_obj_get_num(const Json *obj, const char *key, double fallback);
bool json_obj_get_bool(const Json *obj, const char *key, bool fallback);

/* Parse a complete JSON document. Returns NULL on any syntax error,
 * trailing garbage, or nesting deeper than 64 levels. */
Json *json_parse(const char *text);

Json *json_clone(const Json *j);

/* Serialize. Caller frees. Numbers that are integral print without a
 * decimal point (visitedAt/bytes stay readable); others use %.10g. */
char *json_stringify(const Json *j);

#endif
