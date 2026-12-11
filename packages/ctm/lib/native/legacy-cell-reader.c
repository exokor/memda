/* Read-only, host-engine incremental access. 64KiB bounds the returned window,
 * not SQLite's overflow-page address index or total native memory use. */
#include "sqlite3ext.h"
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>

static _Atomic(const sqlite3_api_routines *) engine_api;
typedef struct { const char *table; const char *const *columns; size_t count; } Table;
static const char *const upload_columns[] = {"request_id","content_hash","result_json","created_at"};
static const char *const draft_columns[] = {"attachment_id","session_id","owner_host_instance_id","provider","mode","working_path","current_filename","current_hash","mime_type","state","client_request_id","delivery_attempt_id","state_reason","delivery_confirmed_at","submitted_input_id","created_at","updated_at","frozen_at"};
static const char *const revision_columns[] = {"attachment_id","filename","content_hash","mime_type","created_at"};
static const char *const image_columns[] = {"filename","mime_type","file_path","annotations","created_at"};
#define TABLE(n,c) {n,c,sizeof(c)/sizeof(c[0])}
static const Table tables[] = {TABLE("media_upload_requests",upload_columns), TABLE("terminal_draft_images",draft_columns), TABLE("terminal_draft_image_revisions",revision_columns), TABLE("images",image_columns)};

static int exact_text(const sqlite3_api_routines *api, sqlite3_value *value, const char *name) {
  if (api->value_type(value) != SQLITE_TEXT) return 0;
  const unsigned char *text = api->value_text(value);
  int bytes = api->value_bytes(value);
  size_t size = strlen(name);
  return text && bytes >= 0 && (size_t)bytes == size && memcmp(text,name,size) == 0;
}
static int exact_integer(const sqlite3_api_routines *api, sqlite3_value *value, sqlite3_int64 *out) {
  int type = api->value_type(value);
  if (type == SQLITE_INTEGER) { *out = api->value_int64(value); return 1; }
  if (type != SQLITE_FLOAT) return 0;
  double number = api->value_double(value);
  /* Ordered comparisons reject NaN and infinities before the conversion. */
  if (!(number >= -9007199254740991.0 && number <= 9007199254740991.0)) return 0;
  sqlite3_int64 integer = (sqlite3_int64)number;
  if ((double)integer != number) return 0;
  *out = integer; return 1;
}
static void error_result(const sqlite3_api_routines *api, sqlite3_context *context, int code, const char *phase, int close_code) {
  char message[160];
  if (close_code != SQLITE_OK) snprintf(message,sizeof(message),"legacy cell %s failed (%d); close failed (%d)",phase,code,close_code);
  else snprintf(message,sizeof(message),"legacy cell %s failed (%d)",phase,code);
  api->result_error(context,message,-1); api->result_error_code(context,code);
}
static void legacy_cell(sqlite3_context *context, int argc, sqlite3_value **argv) {
  const sqlite3_api_routines *api = atomic_load_explicit(&engine_api,memory_order_acquire);
  if (argc != 3 && argc != 5) { api->result_error(context,"legacy cell expects three or five arguments",-1); return; }
  const Table *table = NULL; const char *column = NULL;
  for (size_t i=0; i<sizeof(tables)/sizeof(tables[0]); i++) if (exact_text(api,argv[0],tables[i].table)) { table=&tables[i]; break; }
  if (table) for (size_t i=0; i<table->count; i++) if (exact_text(api,argv[1],table->columns[i])) { column=table->columns[i]; break; }
  sqlite3_int64 rowid, offset=0, count=0;
  if (!table || !column || !exact_integer(api,argv[2],&rowid) ||
      (argc == 5 && (!exact_integer(api,argv[3],&offset) || !exact_integer(api,argv[4],&count) || offset < 0 || count < 0))) {
    api->result_error(context,"legacy cell invalid selector or integer argument",-1); return;
  }
  sqlite3_blob *blob = NULL;
  int code = api->blob_open(api->context_db_handle(context),"main",table->table,column,rowid,0,&blob);
  if (code != SQLITE_OK) {
    int close_code = blob ? api->blob_close(blob) : SQLITE_OK;
    error_result(api,context,code,"open",close_code); return;
  }
  int length = api->blob_bytes(blob);
  if (argc == 3) {
    code = api->blob_close(blob);
    if (code != SQLITE_OK) error_result(api,context,code,"close",SQLITE_OK);
    else api->result_int64(context,length);
    return;
  }
  if (offset > length) {
    int close_code = api->blob_close(blob);
    error_result(api,context,SQLITE_RANGE,"offset",close_code); return;
  }
  int remaining = length - (int)offset;
  int size = remaining > 65536 ? 65536 : remaining;
  if (count < size) size = (int)count;
  void *buffer = size ? api->malloc(size) : NULL;
  if (size && !buffer) {
    int close_code = api->blob_close(blob);
    if (close_code != SQLITE_OK) error_result(api,context,SQLITE_NOMEM,"allocation",close_code);
    else api->result_error_nomem(context);
    return;
  }
  code = size ? api->blob_read(blob,buffer,size,(int)offset) : SQLITE_OK;
  int close_code = api->blob_close(blob);
  if (code != SQLITE_OK || close_code != SQLITE_OK) {
    api->free(buffer);
    if (code != SQLITE_OK) error_result(api,context,code,"read",close_code);
    else error_result(api,context,close_code,"close",SQLITE_OK);
    return;
  }
  static const unsigned char empty = 0;
  api->result_blob(context,size ? buffer : &empty,size,size ? api->free : SQLITE_STATIC);
}

__attribute__((visibility("default")))
int sqlite3_ctmlegacycell_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  if (!api) return SQLITE_ERROR;
  if (!api->libversion_number || api->libversion_number() < 3031000) {
    if (error && api->mprintf) *error=api->mprintf("legacy cell requires SQLite 3.31 or newer");
    return SQLITE_ERROR;
  }
  if (!api->create_function_v2 || !api->value_type || !api->value_text || !api->value_bytes || !api->value_int64 || !api->value_double || !api->context_db_handle || !api->blob_open || !api->blob_bytes || !api->blob_read || !api->blob_close || !api->malloc || !api->free || !api->result_error || !api->result_error_code || !api->result_error_nomem || !api->result_int64 || !api->result_blob) {
    if (error && api->mprintf) *error=api->mprintf("legacy cell requires the complete host blob API");
    return SQLITE_ERROR;
  }
  const sqlite3_api_routines *expected = NULL;
  if (!atomic_compare_exchange_strong_explicit(&engine_api,&expected,api,memory_order_acq_rel,memory_order_acquire) && expected != api) {
    if (error && api->mprintf) *error=api->mprintf("legacy cell cannot share different SQLite engines");
    return SQLITE_ERROR;
  }
  return api->create_function_v2(db,"ctm_legacy_cell",-1,SQLITE_UTF8|SQLITE_DIRECTONLY,NULL,legacy_cell,NULL,NULL,NULL);
}
