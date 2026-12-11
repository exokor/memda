#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "../../lib/native/legacy-cell-reader.c"

typedef struct { int type; sqlite3_int64 integer; double real; const char *text; int size; } Value;
static void (*callback)(sqlite3_context *, int, sqlite3_value **);
static int opens, closes, reads, allocations, outstanding, error_code, result_size, registrations;
static int fail_open, fail_read, fail_close, fail_alloc, length_value = 100000, last_offset, last_count;
static unsigned char output[65536];
static char diagnostic[200];
static int vt(sqlite3_value *v) { return ((Value *)v)->type; }
static sqlite3_int64 vi(sqlite3_value *v) { return ((Value *)v)->integer; }
static double vd(sqlite3_value *v) { return ((Value *)v)->real; }
static const unsigned char *vs(sqlite3_value *v) { return (const unsigned char *)((Value *)v)->text; }
static int vb(sqlite3_value *v) { return ((Value *)v)->size; }
static sqlite3 *context_db(sqlite3_context *c) { return (sqlite3 *)c; }
static int open_blob(sqlite3 *d, const char *schema, const char *table, const char *column, sqlite3_int64 row, int flags, sqlite3_blob **b) {
  (void)d; (void)table; (void)column; (void)row;
  assert(!strcmp(schema, "main")); assert(flags == 0); opens++;
  *b = fail_open == 1 ? NULL : (sqlite3_blob *)output;
  return fail_open ? SQLITE_ERROR : SQLITE_OK;
}
static int blob_bytes(sqlite3_blob *b) { assert(b); return length_value; }
static int read_blob(sqlite3_blob *b, void *dest, int count, int offset) {
  assert(b); assert(count <= 65536); assert(offset >= 0); assert(count <= length_value - offset);
  reads++; last_count = count; last_offset = offset;
  memset(dest, 42, (size_t)count); return fail_read ? SQLITE_IOERR : SQLITE_OK;
}
static int close_blob(sqlite3_blob *b) { assert(b); closes++; return fail_close ? SQLITE_BUSY : SQLITE_OK; }
static void *allocate(int n) { assert(n <= 65536); allocations++; if (fail_alloc) return NULL; outstanding++; return malloc((size_t)n); }
static void release(void *p) { if (p) { outstanding--; free(p); } }
static void result_blob(sqlite3_context *c, const void *p, int n, void (*destroy)(void *)) {
  (void)c; assert(p); assert(opens == closes); assert(n <= 65536); result_size = n;
  for (int i=0; i<n; i++) assert(((const unsigned char *)p)[i] == 42);
  if (n) memcpy(output, p, (size_t)n);
  if (destroy && destroy != SQLITE_TRANSIENT) destroy((void *)p);
}
static void result_int(sqlite3_context *c, sqlite3_int64 n) { (void)c; assert(opens == closes); assert(n == length_value); result_size = (int)n; }
static void result_error(sqlite3_context *c, const char *s, int n) { (void)c; (void)n; assert(s); snprintf(diagnostic,sizeof(diagnostic),"%s",s); error_code = SQLITE_ERROR; }
static void result_code(sqlite3_context *c, int code) { (void)c; error_code = code; }
static void result_nomem(sqlite3_context *c) { (void)c; error_code = SQLITE_NOMEM; }
static int version(void) { return 3053002; }
static int old_version(void) { return 3030000; }
static char *format(const char *fmt, ...) { char *s=allocate((int)strlen(fmt)+1); if (s) strcpy(s,fmt); return s; }
static int register_function(sqlite3 *d, const char *name, int nargs, int flags, void *ud, void (*fn)(sqlite3_context *,int,sqlite3_value **), void (*step)(sqlite3_context *,int,sqlite3_value **), void (*final)(sqlite3_context *), void (*destroy)(void *)) {
  (void)d; assert(!strcmp(name, "ctm_legacy_cell")); assert(nargs == -1);
  assert(flags == (SQLITE_UTF8 | SQLITE_DIRECTONLY)); assert(!ud && !step && !final && !destroy);
  registrations++; callback = fn; return SQLITE_OK;
}
static void call(int nargs, Value *values) {
  sqlite3_value *args[5]; for (int i = 0; i < 5; i++) args[i] = (sqlite3_value *)&values[i];
  opens = closes = reads = allocations = outstanding = error_code = 0; result_size = -1;
  callback((sqlite3_context *)output, nargs, args);
  assert(outstanding == 0); assert(opens == closes + (fail_open == 1));
}
int main(void) {
  sqlite3_api_routines api = {0};
  api.libversion_number=version; api.mprintf=format; api.create_function_v2=register_function;
  api.value_type=vt; api.value_int64=vi; api.value_double=vd; api.value_text=vs; api.value_bytes=vb;
  api.context_db_handle=context_db; api.blob_open=open_blob; api.blob_bytes=blob_bytes; api.blob_read=read_blob; api.blob_close=close_blob;
  api.malloc=allocate; api.free=release; api.result_blob=result_blob; api.result_int64=result_int;
  api.result_error=result_error; api.result_error_code=result_code; api.result_error_nomem=result_nomem;
  assert(sqlite3_ctmlegacycell_init(NULL,NULL,NULL) == SQLITE_ERROR);
  char *init_error=NULL;
  sqlite3_api_routines old=api; old.libversion_number=old_version;
  assert(sqlite3_ctmlegacycell_init((sqlite3 *)output,&init_error,&old) == SQLITE_ERROR);
  assert(init_error && registrations == 0); release(init_error); init_error=NULL;
  sqlite3_api_routines incomplete=api; incomplete.blob_read=NULL;
  assert(sqlite3_ctmlegacycell_init((sqlite3 *)output,&init_error,&incomplete) == SQLITE_ERROR);
  assert(init_error && registrations == 0); release(init_error); init_error=NULL;
  assert(sqlite3_ctmlegacycell_init((sqlite3 *)output,NULL,&api) == SQLITE_OK);
  assert(sqlite3_ctmlegacycell_init((sqlite3 *)output,NULL,&api) == SQLITE_OK); assert(registrations == 2);
  sqlite3_api_routines other = api;
  assert(sqlite3_ctmlegacycell_init((sqlite3 *)output,&init_error,&other) == SQLITE_ERROR); assert(registrations == 2);
  assert(init_error); release(init_error);
  Value values[5] = {{SQLITE_TEXT,0,0,"images",6},{SQLITE_TEXT,0,0,"filename",8},{SQLITE_INTEGER,1,0,NULL,0},{SQLITE_INTEGER,2,0,NULL,0},{SQLITE_INTEGER,INT64_MAX,0,NULL,0}};
  call(3,values); assert(!error_code && reads == 0 && allocations == 0 && result_size == length_value);
  call(5,values); assert(!error_code && result_size == 65536 && last_count == 65536 && last_offset == 2);
  values[3].integer=length_value; call(5,values); assert(!error_code && result_size == 0 && !allocations && !reads);
  values[3].integer=0; values[4].integer=0; call(5,values); assert(!error_code && result_size == 0);
  length_value=0; call(3,values); assert(!error_code && !reads); call(5,values); assert(!error_code && result_size == 0); length_value=100000;
  values[4].integer=10;
  fail_open=1; call(5,values); assert(error_code && !reads && !allocations); fail_open=0;
  fail_open=2; call(5,values); assert(error_code && closes == 1 && !reads && !allocations); fail_open=0;
  fail_open=2; fail_close=1; call(5,values); assert(error_code == SQLITE_ERROR && strstr(diagnostic,"close failed")); fail_open=fail_close=0;
  fail_read=1; call(5,values); assert(error_code == SQLITE_IOERR); fail_close=1; call(5,values); assert(error_code == SQLITE_IOERR && strstr(diagnostic,"close failed")); fail_read=0;
  call(5,values); assert(error_code == SQLITE_BUSY && result_size == -1); fail_close=0;
  fail_close=1; call(3,values); assert(error_code == SQLITE_BUSY && result_size == -1);
  values[4].integer=0; call(5,values); assert(error_code == SQLITE_BUSY && result_size == -1); values[4].integer=10; fail_close=0;
  fail_alloc=1; call(5,values); assert(error_code == SQLITE_NOMEM && !reads); fail_alloc=0;
  fail_alloc=fail_close=1; call(5,values); assert(error_code == SQLITE_NOMEM && strstr(diagnostic,"close failed")); fail_alloc=fail_close=0;
  call(4,values); assert(error_code && !opens);
  values[3].integer=-1; call(5,values); assert(error_code && !opens); values[3].integer=100001; call(5,values); assert(error_code && !reads); values[3].integer=0;
  values[4].integer=-1; call(5,values); assert(error_code && !opens); values[4].integer=10;
  values[2].type=SQLITE_FLOAT; values[2].real=1.5; call(3,values); assert(error_code && !opens);
  values[2].real=9007199254740992.0; call(3,values); assert(error_code && !opens);
  values[2].real=INFINITY; call(3,values); assert(error_code && !opens);
  values[2].real=NAN; call(3,values); assert(error_code && !opens);
  values[2].real=1.0; call(3,values); assert(!error_code); values[2].type=SQLITE_INTEGER;
  values[2].integer=INT64_MAX; call(3,values); assert(!error_code);
  values[0].text="images\0bad"; values[0].size=10; call(3,values); assert(error_code && !opens);
  values[0].text="images"; values[0].size=6;
  values[0].text="prompts"; values[0].size=7; values[1].text="content"; values[1].size=7;
  call(3,values); assert(error_code && !opens);
  values[0].text="images"; values[0].size=6; values[1].text="filename"; values[1].size=8;
  for (int i=0; i<5; i++) { int saved=values[i].type; values[i].type=SQLITE_NULL; call(i < 3 ? 3 : 5,values); assert(error_code && !opens); values[i].type=saved; }
  for (size_t i=0; i<sizeof(tables)/sizeof(tables[0]); i++) {
    values[0].text=tables[i].table; values[0].size=(int)strlen(values[0].text);
    for (size_t j=0; j<tables[i].count; j++) {
      values[1].text=tables[i].columns[j]; values[1].size=(int)strlen(values[1].text);
      call(3,values); assert(!error_code && opens == 1 && closes == 1 && !reads && !allocations);
      call(5,values); assert(!error_code && result_size == 10 && last_offset == 0);
    }
  }
  puts("mechanism PASS: readonly open/close, bounded alloc/read, errors, arity, types, engine identity");
  return 0;
}
