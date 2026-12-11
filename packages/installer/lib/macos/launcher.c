/*
 * memda-launcher — the small signed Mach-O shell that launchd runs for Memda.
 *
 * Design rule: spawn, never exec — the launcher must stay the responsible process. macOS keys every
 * TCC (privacy) grant to the *responsible process*. Under the old `exec node` chain that was a bare
 * node path, which changes on every Node upgrade or home move, so grants were lost. By posix_spawn-ing
 * node as a CHILD and staying its parent, every descendant (CTM server, Memda daemon, screencapture,
 * osascript, helpers) inherits one stable identity: this launcher inside Memda.app. There is therefore
 * deliberately no exec-family call and no spawn-disclaim attribute here: either would hand the
 * responsible-process identity away.
 *
 * Reads `<HOME>/Library/Application Support/Memda/launch.json` (or `--config <path>`):
 *   {"node":"<abs>","entry":"<abs>","cwd":"<abs>","env":{"K":"V",...}}
 * The config lives OUTSIDE the bundle on purpose: writing into Contents/ would break the
 * code-signature seal and the Designated Requirement TCC stores the grant against.
 */

#include <errno.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define EX_CONFIG_EXIT 78 /* sysexits.h EX_CONFIG: the launch config is wrong */
#define EX_OSERR_EXIT 71  /* sysexits.h EX_OSERR:  an OS-level failure */
#define CONFIG_PREFIX "memda-launcher: config: "

/* --- a minimal JSON parser for exactly the launch.json shape: string values only, escapes `\"`,
 * `\\`, `\n`, `\/` (and the other short escapes) plus `\uXXXX`. No third-party code. --- */

typedef enum { J_NULL, J_BOOL, J_NUM, J_STR, J_OBJ } JsonType;
typedef struct JsonValue JsonValue;
typedef struct { char *key; JsonValue *val; } JsonMember;
struct JsonValue { JsonType type; char *str; int boolean; JsonMember *members; size_t nmembers; };
typedef struct { const char *s; size_t pos; int ok; } Parser;

static JsonValue *jnew(JsonType t) { JsonValue *v = calloc(1, sizeof(*v)); if (v) v->type = t; return v; }
static int jpeek(Parser *p) { return (unsigned char)p->s[p->pos]; }
static void jskip(Parser *p) { int c; while ((c = jpeek(p)) == ' ' || c == '\t' || c == '\n' || c == '\r') p->pos++; }
static int jpush(char **b, size_t *cap, size_t *len, unsigned char x) {
  if (*len + 1 >= *cap) { char *n = realloc(*b, *cap * 2); if (!n) return 0; *b = n; *cap *= 2; }
  (*b)[(*len)++] = (char)x;
  return 1;
}
static int jutf8(unsigned cp, char **b, size_t *cap, size_t *len) {
  if (cp < 0x80) return jpush(b, cap, len, (unsigned char)cp);
  if (cp < 0x800) return jpush(b, cap, len, 0xC0 | (cp >> 6)) && jpush(b, cap, len, 0x80 | (cp & 0x3F));
  if (cp < 0x10000) return jpush(b, cap, len, 0xE0 | (cp >> 12)) && jpush(b, cap, len, 0x80 | ((cp >> 6) & 0x3F)) && jpush(b, cap, len, 0x80 | (cp & 0x3F));
  return jpush(b, cap, len, 0xF0 | (cp >> 18)) && jpush(b, cap, len, 0x80 | ((cp >> 12) & 0x3F)) && jpush(b, cap, len, 0x80 | ((cp >> 6) & 0x3F)) && jpush(b, cap, len, 0x80 | (cp & 0x3F));
}
static int jhex(int c) { if (c >= '0' && c <= '9') return c - '0'; if (c >= 'a' && c <= 'f') return c - 'a' + 10; if (c >= 'A' && c <= 'F') return c - 'A' + 10; return -1; }
static long jhex4(Parser *p) { long v = 0; for (int i = 0; i < 4; i++) { int h = jhex(jpeek(p)); if (h < 0) return -1; v = (v << 4) | h; p->pos++; } return v; }

static char *jstring(Parser *p) {
  if (jpeek(p) != '"') { p->ok = 0; return NULL; }
  p->pos++;
  size_t cap = 16, len = 0;
  char *out = malloc(cap);
  if (!out) { p->ok = 0; return NULL; }
  while (p->ok) {
    int c = jpeek(p);
    p->pos++;
    if (c == '"') { out[len] = '\0'; return out; }
    if (c == 0) { p->ok = 0; break; }
    if (c != '\\') { if (!jpush(&out, &cap, &len, (unsigned char)c)) p->ok = 0; continue; }
    int e = jpeek(p);
    p->pos++;
    switch (e) {
      case '"': c = '"'; break; case '\\': c = '\\'; break; case '/': c = '/'; break;
      case 'n': c = '\n'; break; case 't': c = '\t'; break; case 'r': c = '\r'; break;
      case 'b': c = '\b'; break; case 'f': c = '\f'; break;
      case 'u': {
        long cp = jhex4(p);
        if (cp <= 0) { p->ok = 0; break; } /* \u0000 would end the C string early */
        if (cp >= 0xD800 && cp <= 0xDBFF && jpeek(p) == '\\' && p->s[p->pos + 1] == 'u') {
          p->pos += 2;
          long lo = jhex4(p);
          if (lo < 0xDC00 || lo > 0xDFFF) { p->ok = 0; break; }
          cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
        }
        if (!jutf8((unsigned)cp, &out, &cap, &len)) p->ok = 0;
        continue; /* the code point is already pushed */
      }
      default: p->ok = 0; break;
    }
    if (!p->ok) break;
    if (!jpush(&out, &cap, &len, (unsigned char)c)) { p->ok = 0; break; }
  }
  free(out);
  return NULL;
}

static JsonValue *jvalue(Parser *p);
static int jliteral(Parser *p, const char *w) { size_t n = strlen(w); if (strncmp(p->s + p->pos, w, n) != 0) { p->ok = 0; return 0; } p->pos += n; return 1; }
static JsonValue *jobject(Parser *p) {
  JsonValue *v = jnew(J_OBJ);
  if (!v) { p->ok = 0; return NULL; }
  p->pos++;
  jskip(p);
  if (jpeek(p) == '}') { p->pos++; return v; }
  while (p->ok) {
    jskip(p);
    char *k = jstring(p);
    if (!p->ok) return v;
    jskip(p);
    if (jpeek(p) != ':') { p->ok = 0; free(k); return v; }
    p->pos++;
    JsonValue *val = jvalue(p);
    if (!p->ok) { free(k); return v; }
    JsonMember *m = realloc(v->members, (v->nmembers + 1) * sizeof(*m));
    if (!m) { p->ok = 0; free(k); return v; }
    v->members = m;
    m[v->nmembers].key = k;
    m[v->nmembers].val = val;
    v->nmembers++;
    jskip(p);
    int d = jpeek(p);
    if (d == ',') { p->pos++; continue; }
    if (d == '}') { p->pos++; return v; }
    p->ok = 0;
    return v;
  }
  return v;
}
static JsonValue *jvalue(Parser *p) {
  jskip(p);
  int c = jpeek(p);
  if (c == '{') return jobject(p);
  if (c == '"') { JsonValue *v = jnew(J_STR); if (!v) { p->ok = 0; return NULL; } v->str = jstring(p); return v; }
  if (c == 't' || c == 'f') { JsonValue *v = jnew(J_BOOL); if (!v) { p->ok = 0; return NULL; } v->boolean = (c == 't'); jliteral(p, c == 't' ? "true" : "false"); return v; }
  if (c == 'n') { JsonValue *v = jnew(J_NULL); if (!v) { p->ok = 0; return NULL; } jliteral(p, "null"); return v; }
  if (c == '-' || (c >= '0' && c <= '9')) {
    JsonValue *v = jnew(J_NUM);
    if (!v) { p->ok = 0; return NULL; }
    int d;
    while ((d = jpeek(p)) == '-' || d == '+' || d == '.' || d == 'e' || d == 'E' || (d >= '0' && d <= '9')) p->pos++;
    return v;
  }
  p->ok = 0;
  return NULL;
}
static JsonValue *json_parse(const char *text) {
  Parser p = { text, 0, 1 };
  JsonValue *root = jvalue(&p);
  if (!p.ok) return NULL;
  jskip(&p);
  if (p.s[p.pos] != '\0') return NULL;
  return root;
}
static JsonValue *json_get(JsonValue *obj, const char *key) {
  if (!obj || obj->type != J_OBJ) return NULL;
  for (size_t i = 0; i < obj->nmembers; i++) if (strcmp(obj->members[i].key, key) == 0) return obj->members[i].val;
  return NULL;
}

/* --- config reading and process identity --- */

static int config_error(const char *reason) {
  fprintf(stderr, "%s%s\n", CONFIG_PREFIX, reason);
  return EX_CONFIG_EXIT;
}
static char *read_file(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  size_t cap = 4096, len = 0;
  char *buf = malloc(cap);
  if (!buf) { fclose(f); return NULL; }
  for (;;) {
    if (len + 1024 > cap) {
      char *n = realloc(buf, cap * 2);
      if (!n) { free(buf); fclose(f); return NULL; }
      buf = n; cap *= 2;
    }
    size_t got = fread(buf + len, 1, 1024, f);
    len += got;
    if (got < 1024) break;
  }
  fclose(f);
  buf[len] = '\0';
  return buf;
}
/* The `.app` enclosing this executable, or NULL when it is not inside one: `_NSGetExecutablePath`
 * + `realpath`, then strip `/Contents/MacOS/<name>`. */
static char *bundle_path(void) {
  uint32_t size = 0;
  _NSGetExecutablePath(NULL, &size);
  if (size == 0) return NULL;
  char *buf = malloc(size);
  if (!buf) return NULL;
  if (_NSGetExecutablePath(buf, &size) != 0) { free(buf); return NULL; }
  char resolved[PATH_MAX];
  if (!realpath(buf, resolved)) { free(buf); return NULL; }
  free(buf);
  char *marker = strstr(resolved, "/Contents/MacOS/");
  if (!marker) return NULL;
  *marker = '\0';
  size_t len = strlen(resolved);
  if (len < 4 || strcmp(resolved + len - 4, ".app") != 0) return NULL;
  return strdup(resolved);
}
static volatile sig_atomic_t g_child_pid = 0;
static void forward_signal(int sig) { if (g_child_pid > 0) kill((pid_t)g_child_pid, sig); }
static int is_regular_file(const char *path) { struct stat sb; return stat(path, &sb) == 0 && S_ISREG(sb.st_mode); }
static int is_directory(const char *path) { struct stat sb; return stat(path, &sb) == 0 && S_ISDIR(sb.st_mode); }
static const char *str_or_null(JsonValue *v) { return (v && v->type == J_STR) ? v->str : NULL; }

int main(int argc, char **argv) {
  int pass_start = 1;
  const char *config_path;
  char default_path[PATH_MAX];
  if (argc >= 2 && strcmp(argv[1], "--config") == 0) {
    if (argc < 3) return config_error("--config needs a path argument");
    config_path = argv[2];
    pass_start = 3;
  } else {
    const char *home = getenv("HOME");
    if (!home || home[0] == '\0') return config_error("HOME is not set");
    if (snprintf(default_path, sizeof(default_path), "%s/Library/Application Support/Memda/launch.json", home) >= (int)sizeof(default_path)) return config_error("home directory path is too long");
    config_path = default_path;
  }
  char *text = read_file(config_path);
  if (!text) return config_error("cannot read the launch config");
  JsonValue *root = json_parse(text);
  if (!root || root->type != J_OBJ) return config_error("the launch config is not a valid JSON object");
  const char *node = str_or_null(json_get(root, "node"));
  const char *entry = str_or_null(json_get(root, "entry"));
  const char *cwd = str_or_null(json_get(root, "cwd"));
  JsonValue *env = json_get(root, "env");
  if (!node || node[0] != '/' || !is_regular_file(node)) return config_error("node is not an existing absolute file");
  if (!entry || entry[0] != '/' || !is_regular_file(entry)) return config_error("entry is not an existing absolute file");
  if (!cwd || cwd[0] != '/' || !is_directory(cwd)) return config_error("cwd is not a directory");

  /* Environment: the config's own pairs, then the launcher's identity, then the bundle path. */
  if (env && env->type == J_OBJ) for (size_t i = 0; i < env->nmembers; i++) {
    const char *k = env->members[i].key, *v = str_or_null(env->members[i].val);
    if (k && v && setenv(k, v, 1) != 0) return config_error("could not set the launch environment");
  }
  char pid_buf[32];
  snprintf(pid_buf, sizeof(pid_buf), "%ld", (long)getpid());
  if (setenv("MEMDA_LAUNCHER_PID", pid_buf, 1) != 0) return config_error("could not set MEMDA_LAUNCHER_PID");
  char *bundle = bundle_path();
  if (bundle) { if (setenv("MEMDA_APP_BUNDLE", bundle, 1) != 0) return config_error("could not set MEMDA_APP_BUNDLE"); }
  else unsetenv("MEMDA_APP_BUNDLE");
  if (chdir(cwd) != 0) return config_error("could not enter the configured working directory");

  int pass_count = argc - pass_start;
  char **child_argv = calloc((size_t)pass_count + 3, sizeof(*child_argv));
  if (!child_argv) return config_error("out of memory");
  child_argv[0] = (char *)node;
  child_argv[1] = (char *)entry;
  for (int i = 0; i < pass_count; i++) child_argv[2 + i] = argv[pass_start + i];
  child_argv[2 + pass_count] = NULL;

  /* POSIX_SPAWN_SETSIGMASK/SETSIGDEF: the child starts with default dispositions and an empty signal
   * mask, so it does not inherit the launcher's own handlers. No SETEXEC, no disclaim attribute. */
  posix_spawnattr_t attr;
  if (posix_spawnattr_init(&attr) != 0) return config_error("could not initialise spawn attributes");
  sigset_t empty_mask, default_set;
  sigemptyset(&empty_mask);
  sigemptyset(&default_set);
  sigaddset(&default_set, SIGTERM); sigaddset(&default_set, SIGINT); sigaddset(&default_set, SIGHUP); sigaddset(&default_set, SIGPIPE);
  posix_spawnattr_setsigmask(&attr, &empty_mask);
  posix_spawnattr_setsigdefault(&attr, &default_set);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);

  pid_t pid = 0;
  int rc = posix_spawn(&pid, node, NULL, &attr, child_argv, environ);
  posix_spawnattr_destroy(&attr);
  if (rc != 0) { fprintf(stderr, "memda-launcher: spawn: %s\n", strerror(rc)); return EX_OSERR_EXIT; }
  g_child_pid = pid;

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_signal;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = 0;
  sigaction(SIGTERM, &sa, NULL); sigaction(SIGINT, &sa, NULL); sigaction(SIGHUP, &sa, NULL);

  int status = 0;
  pid_t waited;
  while ((waited = waitpid(pid, &status, 0)) == -1 && errno == EINTR) {
    /* the signal handler forwarded to the child; keep waiting for it */
  }
  if (waited == -1) { fprintf(stderr, "memda-launcher: waitpid: %s\n", strerror(errno)); return EX_OSERR_EXIT; }
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return EX_OSERR_EXIT;
}
