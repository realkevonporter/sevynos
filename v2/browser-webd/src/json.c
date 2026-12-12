#define _GNU_SOURCE
#include "json.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static Json *json_alloc(JsonType type)
{
    Json *j = calloc(1, sizeof(*j));
    if (j)
        j->type = type;
    return j;
}

Json *json_new_null(void) { return json_alloc(JSON_NULL); }
Json *json_new_bool(bool v)
{
    Json *j = json_alloc(JSON_BOOL);
    if (j)
        j->boolean = v;
    return j;
}
Json *json_new_num(double v)
{
    Json *j = json_alloc(JSON_NUM);
    if (j)
        j->num = v;
    return j;
}
Json *json_new_str(const char *v)
{
    Json *j = json_alloc(JSON_STR);
    if (j)
        j->str = strdup(v ? v : "");
    return j;
}
Json *json_new_arr(void) { return json_alloc(JSON_ARR); }
Json *json_new_obj(void) { return json_alloc(JSON_OBJ); }

void json_free(Json *j)
{
    if (!j)
        return;
    free(j->str);
    for (size_t i = 0; i < j->len; i++) {
        json_free(j->items[i]);
        if (j->keys)
            free(j->keys[i]);
    }
    free(j->items);
    free(j->keys);
    free(j);
}

static bool json_reserve(Json *j, size_t need)
{
    if (j->cap >= need)
        return true;
    size_t cap = j->cap ? j->cap * 2 : 8;
    while (cap < need)
        cap *= 2;
    Json **items = realloc(j->items, cap * sizeof(*items));
    if (!items)
        return false;
    j->items = items;
    if (j->type == JSON_OBJ) {
        char **keys = realloc(j->keys, cap * sizeof(*keys));
        if (!keys)
            return false;
        j->keys = keys;
    }
    j->cap = cap;
    return true;
}

void json_obj_set(Json *obj, const char *key, Json *value)
{
    if (!obj || obj->type != JSON_OBJ || !value) {
        json_free(value);
        return;
    }
    for (size_t i = 0; i < obj->len; i++) {
        if (strcmp(obj->keys[i], key) == 0) {
            json_free(obj->items[i]);
            obj->items[i] = value;
            return;
        }
    }
    if (!json_reserve(obj, obj->len + 1)) {
        json_free(value);
        return;
    }
    obj->keys[obj->len] = strdup(key);
    obj->items[obj->len] = value;
    obj->len++;
}

void json_arr_push(Json *arr, Json *value)
{
    if (!arr || arr->type != JSON_ARR || !value) {
        json_free(value);
        return;
    }
    if (!json_reserve(arr, arr->len + 1)) {
        json_free(value);
        return;
    }
    arr->items[arr->len++] = value;
}

Json *json_obj_get(const Json *obj, const char *key)
{
    if (!obj || obj->type != JSON_OBJ)
        return NULL;
    for (size_t i = 0; i < obj->len; i++)
        if (strcmp(obj->keys[i], key) == 0)
            return obj->items[i];
    return NULL;
}

const char *json_obj_get_str(const Json *obj, const char *key, const char *fallback)
{
    Json *v = json_obj_get(obj, key);
    return (v && v->type == JSON_STR) ? v->str : fallback;
}
double json_obj_get_num(const Json *obj, const char *key, double fallback)
{
    Json *v = json_obj_get(obj, key);
    return (v && v->type == JSON_NUM) ? v->num : fallback;
}
bool json_obj_get_bool(const Json *obj, const char *key, bool fallback)
{
    Json *v = json_obj_get(obj, key);
    return (v && v->type == JSON_BOOL) ? v->boolean : fallback;
}

/* --- parser ------------------------------------------------------- */

typedef struct {
    const char *p;
    int depth;
} Parser;

static void skip_ws(Parser *ps)
{
    while (*ps->p == ' ' || *ps->p == '\t' || *ps->p == '\n' || *ps->p == '\r')
        ps->p++;
}

static bool consume(Parser *ps, const char *word)
{
    size_t n = strlen(word);
    if (strncmp(ps->p, word, n) != 0)
        return false;
    ps->p += n;
    return true;
}

/* Append one Unicode code point as UTF-8. Returns new length or -1. */
static int utf8_encode(char *out, unsigned cp)
{
    if (cp < 0x80) {
        out[0] = (char)cp;
        return 1;
    }
    if (cp < 0x800) {
        out[0] = (char)(0xC0 | (cp >> 6));
        out[1] = (char)(0x80 | (cp & 0x3F));
        return 2;
    }
    if (cp < 0x10000) {
        out[0] = (char)(0xE0 | (cp >> 12));
        out[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (char)(0x80 | (cp & 0x3F));
        return 3;
    }
    out[0] = (char)(0xF0 | (cp >> 18));
    out[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
    out[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
    out[3] = (char)(0x80 | (cp & 0x3F));
    return 4;
}

static bool parse_hex4(Parser *ps, unsigned *out)
{
    unsigned v = 0;
    for (int i = 0; i < 4; i++) {
        char c = ps->p[i];
        v <<= 4;
        if (c >= '0' && c <= '9')
            v |= (unsigned)(c - '0');
        else if (c >= 'a' && c <= 'f')
            v |= (unsigned)(c - 'a' + 10);
        else if (c >= 'A' && c <= 'F')
            v |= (unsigned)(c - 'A' + 10);
        else
            return false;
    }
    ps->p += 4;
    *out = v;
    return true;
}

/* Parse a JSON string; ps->p at opening quote. Caller frees result. */
static char *parse_string_raw(Parser *ps)
{
    if (*ps->p != '"')
        return NULL;
    ps->p++;
    size_t cap = 32, len = 0;
    char *out = malloc(cap);
    if (!out)
        return NULL;
    while (*ps->p && *ps->p != '"') {
        unsigned char c = (unsigned char)*ps->p;
        char tmp[4];
        int n = 0;
        if (c < 0x20) {           /* control chars must be escaped */
            free(out);
            return NULL;
        }
        if (c == '\\') {
            ps->p++;
            switch (*ps->p) {
            case '"': tmp[0] = '"'; n = 1; ps->p++; break;
            case '\\': tmp[0] = '\\'; n = 1; ps->p++; break;
            case '/': tmp[0] = '/'; n = 1; ps->p++; break;
            case 'b': tmp[0] = '\b'; n = 1; ps->p++; break;
            case 'f': tmp[0] = '\f'; n = 1; ps->p++; break;
            case 'n': tmp[0] = '\n'; n = 1; ps->p++; break;
            case 'r': tmp[0] = '\r'; n = 1; ps->p++; break;
            case 't': tmp[0] = '\t'; n = 1; ps->p++; break;
            case 'u': {
                ps->p++;
                unsigned cp;
                if (!parse_hex4(ps, &cp)) {
                    free(out);
                    return NULL;
                }
                if (cp >= 0xD800 && cp <= 0xDBFF) {   /* high surrogate */
                    unsigned lo;
                    if (ps->p[0] == '\\' && ps->p[1] == 'u') {
                        ps->p += 2;
                        if (!parse_hex4(ps, &lo) || lo < 0xDC00 || lo > 0xDFFF) {
                            free(out);
                            return NULL;
                        }
                        cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                    } else {
                        cp = 0xFFFD;                  /* lone surrogate */
                    }
                } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
                    cp = 0xFFFD;
                }
                n = utf8_encode(tmp, cp);
                break;
            }
            default:
                free(out);
                return NULL;
            }
        } else {
            tmp[0] = (char)c;
            n = 1;
            ps->p++;
        }
        if (len + (size_t)n + 1 > cap) {
            cap = (len + (size_t)n + 1) * 2;
            char *grown = realloc(out, cap);
            if (!grown) {
                free(out);
                return NULL;
            }
            out = grown;
        }
        memcpy(out + len, tmp, (size_t)n);
        len += (size_t)n;
    }
    if (*ps->p != '"') {
        free(out);
        return NULL;
    }
    ps->p++;
    out[len] = '\0';
    return out;
}

static Json *parse_value(Parser *ps);

static Json *parse_array(Parser *ps)
{
    ps->p++; /* [ */
    Json *arr = json_new_arr();
    skip_ws(ps);
    if (*ps->p == ']') {
        ps->p++;
        return arr;
    }
    for (;;) {
        Json *v = parse_value(ps);
        if (!v) {
            json_free(arr);
            return NULL;
        }
        json_arr_push(arr, v);
        skip_ws(ps);
        if (*ps->p == ',') {
            ps->p++;
            continue;
        }
        if (*ps->p == ']') {
            ps->p++;
            return arr;
        }
        json_free(arr);
        return NULL;
    }
}

static Json *parse_object(Parser *ps)
{
    ps->p++; /* { */
    Json *obj = json_new_obj();
    skip_ws(ps);
    if (*ps->p == '}') {
        ps->p++;
        return obj;
    }
    for (;;) {
        skip_ws(ps);
        char *key = parse_string_raw(ps);
        if (!key) {
            json_free(obj);
            return NULL;
        }
        skip_ws(ps);
        if (*ps->p != ':') {
            free(key);
            json_free(obj);
            return NULL;
        }
        ps->p++;
        Json *v = parse_value(ps);
        if (!v) {
            free(key);
            json_free(obj);
            return NULL;
        }
        json_obj_set(obj, key, v);
        free(key);
        skip_ws(ps);
        if (*ps->p == ',') {
            ps->p++;
            continue;
        }
        if (*ps->p == '}') {
            ps->p++;
            return obj;
        }
        json_free(obj);
        return NULL;
    }
}

static Json *parse_value(Parser *ps)
{
    if (++ps->depth > 64)
        return NULL;
    skip_ws(ps);
    Json *result = NULL;
    char c = *ps->p;
    if (c == '{')
        result = parse_object(ps);
    else if (c == '[')
        result = parse_array(ps);
    else if (c == '"') {
        char *s = parse_string_raw(ps);
        if (s) {
            result = json_new_str(s);
            free(s);
        }
    } else if (consume(ps, "true"))
        result = json_new_bool(true);
    else if (consume(ps, "false"))
        result = json_new_bool(false);
    else if (consume(ps, "null"))
        result = json_new_null();
    else if (c == '-' || isdigit((unsigned char)c)) {
        char *end = NULL;
        double v = strtod(ps->p, &end);
        if (end != ps->p && isfinite(v)) {
            ps->p = end;
            result = json_new_num(v);
        }
    }
    ps->depth--;
    return result;
}

Json *json_parse(const char *text)
{
    if (!text)
        return NULL;
    Parser ps = { text, 0 };
    Json *v = parse_value(&ps);
    if (!v)
        return NULL;
    skip_ws(&ps);
    if (*ps.p != '\0') {
        json_free(v);
        return NULL;
    }
    return v;
}

/* --- serializer --------------------------------------------------- */

typedef struct {
    char *buf;
    size_t len, cap;
    bool oom;
} StrBuf;

static void sb_put(StrBuf *sb, const char *s, size_t n)
{
    if (sb->oom)
        return;
    if (sb->len + n + 1 > sb->cap) {
        size_t cap = sb->cap ? sb->cap : 128;
        while (cap < sb->len + n + 1)
            cap *= 2;
        char *grown = realloc(sb->buf, cap);
        if (!grown) {
            sb->oom = true;
            return;
        }
        sb->buf = grown;
        sb->cap = cap;
    }
    memcpy(sb->buf + sb->len, s, n);
    sb->len += n;
    sb->buf[sb->len] = '\0';
}

static void sb_puts(StrBuf *sb, const char *s) { sb_put(sb, s, strlen(s)); }

static void write_string(StrBuf *sb, const char *s)
{
    sb_puts(sb, "\"");
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        char esc[8];
        switch (*p) {
        case '"': sb_puts(sb, "\\\""); break;
        case '\\': sb_puts(sb, "\\\\"); break;
        case '\b': sb_puts(sb, "\\b"); break;
        case '\f': sb_puts(sb, "\\f"); break;
        case '\n': sb_puts(sb, "\\n"); break;
        case '\r': sb_puts(sb, "\\r"); break;
        case '\t': sb_puts(sb, "\\t"); break;
        default:
            if (*p < 0x20) {
                snprintf(esc, sizeof(esc), "\\u%04x", *p);
                sb_puts(sb, esc);
            } else {
                sb_put(sb, (const char *)p, 1);
            }
        }
    }
    sb_puts(sb, "\"");
}

static void write_value(StrBuf *sb, const Json *j)
{
    char num[40];
    switch (j->type) {
    case JSON_NULL: sb_puts(sb, "null"); break;
    case JSON_BOOL: sb_puts(sb, j->boolean ? "true" : "false"); break;
    case JSON_NUM:
        if (!isfinite(j->num))
            sb_puts(sb, "null");
        else if (j->num == floor(j->num) && fabs(j->num) < 9e15)
            snprintf(num, sizeof(num), "%.0f", j->num), sb_puts(sb, num);
        else
            snprintf(num, sizeof(num), "%.10g", j->num), sb_puts(sb, num);
        break;
    case JSON_STR: write_string(sb, j->str ? j->str : ""); break;
    case JSON_ARR:
        sb_puts(sb, "[");
        for (size_t i = 0; i < j->len; i++) {
            if (i)
                sb_puts(sb, ",");
            write_value(sb, j->items[i]);
        }
        sb_puts(sb, "]");
        break;
    case JSON_OBJ:
        sb_puts(sb, "{");
        for (size_t i = 0; i < j->len; i++) {
            if (i)
                sb_puts(sb, ",");
            write_string(sb, j->keys[i]);
            sb_puts(sb, ":");
            write_value(sb, j->items[i]);
        }
        sb_puts(sb, "}");
        break;
    }
}

char *json_stringify(const Json *j)
{
    StrBuf sb = { 0 };
    if (j)
        write_value(&sb, j);
    else
        sb_puts(&sb, "null");
    if (sb.oom) {
        free(sb.buf);
        return strdup("null");
    }
    return sb.buf ? sb.buf : strdup("null");
}
