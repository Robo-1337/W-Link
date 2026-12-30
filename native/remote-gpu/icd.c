/*
 * W-Link Remote GPU driver (wlink_vk.dll): a Vulkan installable client driver (ICD), loaded by the official Vulkan
 * loader like any GPU driver. It adds one GPU, "W-Link Remote GPU: <the node's GPU>", and forwards the app's Vulkan
 * calls over W-Link's encrypted port forward (127.0.0.1:<port>) to wlink-gpu-server.exe on the node, which replays them
 * on the node's real GPU. The app itself keeps running on this PC. No DLL injection, no kernel driver.
 *
 * Where the forward is: WLINK_GPU_PORT, else "port" in remote-gpu.json in WLINK_DATA_DIR or %APPDATA%\W-Link.
 * If the server can't be reached, vkCreateInstance says VK_ERROR_INCOMPATIBLE_DRIVER and the loader skips this
 * driver, so local GPUs keep working. WLINK_GPU_LOG=<file|1> logs what happens (1 = stderr).
 */
#define WIN32_LEAN_AND_MEAN
#define VK_USE_PLATFORM_WIN32_KHR
#define VK_NO_PROTOTYPES
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <stdarg.h>
#include <stdio.h>
#include <vulkan/vulkan.h>
#include <vulkan/vk_icd.h>
#include "protocol.h"

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

#define API static VKAPI_ATTR
#define ID(h) ((uint64_t)(uintptr_t)(h))

/* ---------------- Log ---------------- */

static FILE *log_file;
static int log_on = -1;
static void wlog(const char *fmt, ...) {
  if (log_on < 0) {
    const char *v = getenv("WLINK_GPU_LOG");
    log_on = v && *v && strcmp(v, "0") != 0;
    if (log_on) log_file = (!strcmp(v, "1") || !strcmp(v, "stderr")) ? stderr : fopen(v, "a");
    if (!log_file) log_on = 0;
  }
  if (!log_on) return;
  va_list a;
  va_start(a, fmt);
  fprintf(log_file, "[wlink_vk %lu] ", GetCurrentProcessId());
  vfprintf(log_file, fmt, a);
  fputc('\n', log_file);
  fflush(log_file);
  va_end(a);
}

/* ---------------- Objects ---------------- */

/* Every handle is also its ID on the wire: a pointer to our struct, or a number from new_id() (above any pointer). */
static volatile LONG64 id_counter = 1LL << 56;
static uint64_t new_id(void) { return (uint64_t)InterlockedIncrement64(&id_counter); }

typedef struct w_phys w_phys;
typedef struct w_device w_device;

typedef struct {
  VK_LOADER_DATA ld;
  uint32_t npd;
  w_phys *pd[16];
} w_instance;

struct w_phys {
  VK_LOADER_DATA ld;
  VkPhysicalDeviceProperties props;
  VkPhysicalDeviceFeatures features;
  VkPhysicalDeviceMemoryProperties memory;
  uint32_t nfam;
  VkQueueFamilyProperties fam[32];
  VkFormatProperties fmt[256];
  uint8_t fmt_known[256];
  uint32_t swapchain_spec; /* 0 when the node's GPU can't present */
};

typedef struct {
  VK_LOADER_DATA ld;
  w_device *dev;
  uint32_t family, index;
} w_queue;

typedef struct w_mem {
  w_device *dev;
  VkDeviceSize size;
  int host, coherent, mapped;
  uint8_t *shadow; /* this PC's copy of the memory, what the app reads and writes */
  uint8_t *snap;   /* what the server and this PC last agreed on: differences travel */
  struct w_mem *next;
} w_mem;

struct w_device {
  VK_LOADER_DATA ld;
  w_phys *pd;
  w_queue *queues[64];
  int nqueues;
  uint32_t family0;
  w_mem *mems;
};

typedef struct w_cmdbuf w_cmdbuf;
typedef struct {
  w_device *dev;
  w_cmdbuf *bufs;
} w_pool;

struct w_cmdbuf {
  VK_LOADER_DATA ld;
  w_pool *pool;
  wbuf rec;
  uint32_t flags, has_inherit, subpass;
  uint64_t rp, fb;
  w_cmdbuf *next;
};

typedef struct {
  w_device *dev;
  HWND hwnd;
  uint32_t count, next, w, h;
  uint64_t img[8];
  uint64_t frames;
  double since, bytes;
} w_swapchain;

/* ---------------- Connection ---------------- */

static CRITICAL_SECTION lock; /* one connection per process; every message goes through it in order */
static SOCKET sock = INVALID_SOCKET;
static int dead = 1, instances;
static wbuf out;
static size_t msg_at;
static uint8_t *rep;
static size_t rep_cap;
static uint64_t round_trips, bytes_sent, bytes_got;
static int trace = -1; /* WLINK_GPU_TRACE: log every wait with its time and bytes */
static double now_ms(void) {
  static LARGE_INTEGER f;
  LARGE_INTEGER t;
  if (!f.QuadPart) QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&t);
  return (double)t.QuadPart * 1000.0 / (double)f.QuadPart;
}

BOOL WINAPI DllMain(HINSTANCE h, DWORD why, LPVOID r) {
  (void)h; (void)r;
  if (why == DLL_PROCESS_ATTACH) InitializeCriticalSection(&lock);
  return TRUE;
}

static int send_all(const void *buf, size_t len) {
  const char *p = (const char *)buf;
  while (len) {
    int n = send(sock, p, (int)(len > (1u << 30) ? (1u << 30) : len), 0);
    if (n <= 0) return 0;
    p += n;
    len -= (size_t)n;
  }
  return 1;
}
static int recv_all(void *buf, size_t len) {
  char *p = (char *)buf;
  while (len) {
    int n = recv(sock, p, (int)(len > (1u << 30) ? (1u << 30) : len), 0);
    if (n <= 0) return 0;
    p += n;
    len -= (size_t)n;
  }
  return 1;
}

/* begin() starts a message (and takes the lock); post() queues it without waiting; call() sends everything queued and
 * waits for this message's answer, which stays readable until done(). Never start a message inside another. */
static wbuf *begin(uint32_t op) {
  EnterCriticalSection(&lock);
  if (trace < 0) trace = getenv("WLINK_GPU_TRACE") != 0;
  if (trace > 0 && getenv("WLINK_GPU_TRACE")[0] == '2') wlog("-> message %u", op);
  msg_at = out.n;
  wb_u32(&out, 0);
  wb_u32(&out, op);
  wb_u32(&out, 0);
  return &out;
}
static void seal(uint32_t flags) {
  uint32_t len = (uint32_t)(out.n - msg_at - 4);
  memcpy(out.p + msg_at, &len, 4);
  memcpy(out.p + msg_at + 8, &flags, 4);
}
static void flush_out(void) {
  if (out.n && !dead && !send_all(out.p, out.n)) { dead = 1; wlog("connection lost while sending"); }
  bytes_sent += out.n;
  out.n = 0;
}
static void post(void) {
  seal(0);
  if (out.n >= (1u << 20)) flush_out();
  LeaveCriticalSection(&lock);
}
static int recv_reply(rbuf *r) {
  uint32_t len = 0;
  if (!dead && recv_all(&len, 4)) {
    if (len > rep_cap) {
      uint8_t *bigger = len <= 0x80000000u ? (uint8_t *)realloc(rep, len) : 0;
      if (bigger) { rep = bigger; rep_cap = len; }
      else dead = 1;
    }
    if (!dead && !recv_all(rep, len)) dead = 1;
    bytes_got += len + 4;
  }
  else dead = 1;
  if (dead) wlog("connection lost waiting for an answer");
  r->p = rep;
  r->n = dead ? 0 : len;
  r->at = 0;
  r->bad = dead;
  return !dead;
}
static int call(rbuf *r) {
  seal(FLAG_REPLY);
  flush_out();
  round_trips++;
  return recv_reply(r);
}
static void done(void) { LeaveCriticalSection(&lock); }
static void sync_flush(void) { EnterCriticalSection(&lock); flush_out(); LeaveCriticalSection(&lock); }

static int read_port(void) {
  const char *env = getenv("WLINK_GPU_PORT");
  if (env && atoi(env) > 0) return atoi(env);
  char path[MAX_PATH];
  const char *dir = getenv("WLINK_DATA_DIR");
  if (dir && *dir) snprintf(path, sizeof path, "%s\\remote-gpu.json", dir);
  else {
    const char *appdata = getenv("APPDATA");
    if (!appdata) return 0;
    snprintf(path, sizeof path, "%s\\W-Link\\remote-gpu.json", appdata);
  }
  FILE *f = fopen(path, "rb");
  if (!f) return 0;
  char text[4096] = { 0 };
  fread(text, 1, sizeof text - 1, f);
  fclose(f);
  if (strstr(text, "\"enabled\": false") || strstr(text, "\"enabled\":false")) return 0;
  const char *p = strstr(text, "\"port\"");
  if (!p || !(p = strchr(p, ':'))) return 0;
  return atoi(p + 1);
}

static void disconnect(void) {
  if (sock != INVALID_SOCKET) {
    flush_out();
    closesocket(sock);
    sock = INVALID_SOCKET;
  }
  dead = 1;
  out.n = 0;
}

/* Under the lock. */
static int connect_server(void) {
  if (!dead) return 1;
  disconnect();
  int port = read_port();
  if (port <= 0 || port > 65535) { wlog("no W-Link Remote GPU configured"); return 0; }
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
  sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (sock == INVALID_SOCKET) return 0;
  struct sockaddr_in addr = { 0 };
  addr.sin_family = AF_INET;
  addr.sin_port = htons((u_short)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  if (connect(sock, (struct sockaddr *)&addr, sizeof addr)) {
    wlog("nothing at 127.0.0.1:%d (is the W-Link forward up?)", port);
    closesocket(sock);
    sock = INVALID_SOCKET;
    return 0;
  }
  int one = 1, big = 8 << 20;
  setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof one);
  if (!getenv("WLINK_GPU_SMALL_BUFFERS")) {
    setsockopt(sock, SOL_SOCKET, SO_RCVBUF, (const char *)&big, sizeof big);
    setsockopt(sock, SOL_SOCKET, SO_SNDBUF, (const char *)&big, sizeof big);
  }
  DWORD wait = 8000; /* the forward may accept and then find no server behind it */
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, (const char *)&wait, sizeof wait);
  dead = 0;
  begin(OP_HELLO);
  rbuf r;
  uint32_t version = call(&r) ? rb_u32(&r) : 0;
  done();
  wait = 0;
  setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, (const char *)&wait, sizeof wait);
  if (version != WLGPU_VERSION) {
    wlog("the server at 127.0.0.1:%d didn't answer (version %u)", port, version);
    disconnect();
    return 0;
  }
  wlog("connected to the W-Link Remote GPU server through 127.0.0.1:%d", port);
  return 1;
}

static VkResult fill(const void *src, uint32_t n, size_t size, uint32_t *count, void *dst) {
  if (!dst) { *count = n; return VK_SUCCESS; }
  uint32_t k = *count < n ? *count : n;
  memcpy(dst, src, k * size);
  *count = k;
  return k < n ? VK_INCOMPLETE : VK_SUCCESS;
}

/* ---------------- Mapped memory ---------------- */

/* Sends what the app changed since the last agreement, as runs of changed bytes. Under the lock, outside a message. */
static void push_mem(w_mem *m) {
  if (!m->shadow) return;
  wbuf *b = 0;
  size_t count_at = 0;
  uint32_t count = 0;
  for (size_t page = 0; page < m->size; page += WLGPU_PAGE) {
    size_t len = (size_t)(m->size - page < WLGPU_PAGE ? m->size - page : WLGPU_PAGE);
    uint8_t *sh = m->shadow + page, *sn = m->snap + page;
    if (!memcmp(sh, sn, len)) continue;
    size_t i = 0;
    while (i < len) {
      while (i < len && sh[i] == sn[i]) i++;
      if (i >= len) break;
      size_t s = i, e = i + 1;
      for (i = s + 1; i < len; i++) {
        if (sh[i] != sn[i]) e = i + 1;
        else if (i - e >= 32) break;
      }
      if (!b) {
        b = begin(OP_WRITE_PAGES);
        wb_u64(b, ID(m));
        count_at = b->n;
        wb_u32(b, 0);
      }
      wb_u64(b, page + s);
      wb_blob(b, sh + s, e - s);
      memcpy(sn + s, sh + s, e - s);
      count++;
      i = e;
    }
  }
  if (b) {
    memcpy(b->p + count_at, &count, 4);
    post();
  }
}

/* Fetches what the GPU changed. Bytes the app changed meanwhile stay the app's. Under the lock, outside a message. */
static void read_request(w_mem **list, uint32_t n) {
  wbuf *b = begin(OP_READ_PAGES);
  wb_u32(b, n);
  for (uint32_t i = 0; i < n; i++) {
    wb_u64(b, ID(list[i]));
    wb_u64(b, 0);
    wb_u64(b, VK_WHOLE_SIZE);
  }
}
static void apply_pages(rbuf *rp, w_mem **list, uint32_t n) {
  rbuf r = *rp;
  uint32_t k = rb_u32(&r);
  for (uint32_t i = 0; i < k && i < n && !r.bad; i++) {
    w_mem *m = list[i];
    rb_u64(&r);
    uint32_t count = rb_u32(&r);
    for (uint32_t j = 0; j < count && !r.bad; j++) {
      uint64_t at = rb_u64(&r);
      uint32_t len;
      const uint8_t *data = (const uint8_t *)rb_blob(&r, &len);
      if (!data || !m->shadow || !m->snap || at > m->size || len > m->size - at) continue;
      uint8_t *sh = m->shadow + at, *sn = m->snap + at;
      if (!memcmp(sh, sn, len)) { memcpy(sh, data, len); memcpy(sn, data, len); }
      else for (uint32_t x = 0; x < len; x++) { if (sh[x] == sn[x]) sh[x] = data[x]; sn[x] = data[x]; }
    }
  }
}
static void pull_mems(w_mem **list, uint32_t n) {
  if (!n) return;
  read_request(list, n);
  rbuf r;
  if (call(&r)) apply_pages(&r, list, n);
  done();
}

static void push_device(w_device *d) { for (w_mem *m = d->mems; m; m = m->next) if (m->mapped) push_mem(m); }

/* Sends the wait message begin() started together with a read of all mapped memory, so a wait plus the GPU's
 * results cost one round trip. (A read during a wait that timed out is harmless: later reads bring the rest.) */
static VkResult wait_call(w_device *d) {
  seal(FLAG_REPLY);
  uint32_t n = 0;
  for (w_mem *m = d->mems; m; m = m->next) if (m->mapped) n++;
  w_mem **list = n ? (w_mem **)malloc(n * sizeof *list) : 0;
  n = 0;
  for (w_mem *m = d->mems; m; m = m->next) if (m->mapped) list[n++] = m;
  if (n) { read_request(list, n); seal(FLAG_REPLY); }
  if (trace < 0) trace = getenv("WLINK_GPU_TRACE") != 0;
  double t0 = trace ? now_ms() : 0, sent0 = (double)bytes_sent, got0 = (double)bytes_got, t1 = 0;
  flush_out();
  if (trace) t1 = now_ms();
  round_trips++;
  rbuf r;
  VkResult res = recv_reply(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  double t2 = trace ? now_ms() : 0, t3 = t2;
  if (n) {
    if (recv_reply(&r)) {
      if (trace) t3 = now_ms();
      apply_pages(&r, list, n);
    }
    LeaveCriticalSection(&lock);
  }
  if (trace) wlog("wait: answer after %.1f ms, %.2f MB of pages after %.1f ms more, applied in %.1f ms", t2 - t1, ((double)bytes_got - got0) / 1e6, t3 - t2, now_ms() - t3);
  free(list);
  return res;
}

/* ---------------- Instance and physical devices ---------------- */

API VkResult VKAPI_CALL wEnumerateInstanceExtensionProperties(const char *layer, uint32_t *count, VkExtensionProperties *props) {
  static const VkExtensionProperties exts[] = {
    { VK_KHR_SURFACE_EXTENSION_NAME, VK_KHR_SURFACE_SPEC_VERSION },
    { VK_KHR_WIN32_SURFACE_EXTENSION_NAME, VK_KHR_WIN32_SURFACE_SPEC_VERSION },
    { VK_KHR_GET_PHYSICAL_DEVICE_PROPERTIES_2_EXTENSION_NAME, VK_KHR_GET_PHYSICAL_DEVICE_PROPERTIES_2_SPEC_VERSION },
  };
  if (layer) return VK_ERROR_LAYER_NOT_PRESENT;
  return fill(exts, 3, sizeof exts[0], count, props);
}

static void read_phys(w_phys *pd) {
  wbuf *b = begin(OP_PHYSICAL_INFO);
  wb_u64(b, ID(pd));
  rbuf r;
  if (call(&r)) {
    rb_into(&r, &pd->props, sizeof pd->props);
    rb_into(&r, &pd->features, sizeof pd->features);
    rb_into(&r, &pd->memory, sizeof pd->memory);
    /* From the other PC: texts end, and counts fit their arrays. */
    pd->props.deviceName[sizeof pd->props.deviceName - 1] = 0;
    if (pd->memory.memoryTypeCount > VK_MAX_MEMORY_TYPES) pd->memory.memoryTypeCount = VK_MAX_MEMORY_TYPES;
    if (pd->memory.memoryHeapCount > VK_MAX_MEMORY_HEAPS) pd->memory.memoryHeapCount = VK_MAX_MEMORY_HEAPS;
    uint32_t len;
    const void *fam = rb_blob(&r, &len);
    pd->nfam = len / sizeof(VkQueueFamilyProperties);
    if (pd->nfam > 32) pd->nfam = 32;
    if (fam) memcpy(pd->fam, fam, pd->nfam * sizeof(VkQueueFamilyProperties));
  }
  done();
  char name[VK_MAX_PHYSICAL_DEVICE_NAME_SIZE];
  snprintf(name, sizeof name, "W-Link Remote GPU: %s", pd->props.deviceName);
  memcpy(pd->props.deviceName, name, sizeof name);
  /* Vulkan 1.0 for now: newer core features would need their structs forwarded. */
  pd->props.apiVersion = VK_MAKE_API_VERSION(0, 1, 0, VK_API_VERSION_PATCH(pd->props.apiVersion));
  b = begin(OP_DEVICE_EXTENSIONS);
  wb_u64(b, ID(pd));
  if (call(&r)) {
    uint32_t len;
    const VkExtensionProperties *e = (const VkExtensionProperties *)rb_blob(&r, &len);
    for (uint32_t i = 0; e && i < len / sizeof *e; i++)
      if (!strncmp(e[i].extensionName, VK_KHR_SWAPCHAIN_EXTENSION_NAME, sizeof e[i].extensionName)) pd->swapchain_spec = e[i].specVersion;
  }
  done();
}

API VkResult VKAPI_CALL wCreateInstance(const VkInstanceCreateInfo *ci, const VkAllocationCallbacks *a, VkInstance *pInstance) {
  (void)ci; (void)a;
  EnterCriticalSection(&lock);
  if (!connect_server()) { LeaveCriticalSection(&lock); return VK_ERROR_INCOMPATIBLE_DRIVER; }
  w_instance *inst = (w_instance *)calloc(1, sizeof *inst);
  inst->ld.loaderMagic = ICD_LOADER_MAGIC;
  wbuf *b = begin(OP_CREATE_INSTANCE);
  wb_u64(b, ID(inst));
  wb_u32(b, VK_API_VERSION_1_1);
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_INCOMPATIBLE_DRIVER;
  done();
  if (res == VK_SUCCESS) {
    w_phys *pds[16];
    for (int i = 0; i < 16; i++) { pds[i] = (w_phys *)calloc(1, sizeof(w_phys)); pds[i]->ld.loaderMagic = ICD_LOADER_MAGIC; }
    b = begin(OP_ENUM_PHYSICAL);
    wb_u64(b, ID(inst));
    for (int i = 0; i < 16; i++) wb_u64(b, ID(pds[i]));
    uint32_t n = call(&r) ? rb_u32(&r) : 0;
    done();
    if (n > 16) n = 16;
    for (uint32_t i = 0; i < 16; i++) {
      if (i < n) { read_phys(pds[i]); inst->pd[inst->npd++] = pds[i]; wlog("GPU %u: %s", i, pds[i]->props.deviceName); }
      else free(pds[i]);
    }
    if (!inst->npd) res = VK_ERROR_INCOMPATIBLE_DRIVER;
    if (res != VK_SUCCESS) { b = begin(OP_DESTROY_INSTANCE); wb_u64(b, ID(inst)); post(); }
  }
  if (res != VK_SUCCESS || dead) {
    if (!instances) disconnect();
    LeaveCriticalSection(&lock);
    free(inst);
    return VK_ERROR_INCOMPATIBLE_DRIVER;
  }
  instances++;
  LeaveCriticalSection(&lock);
  *pInstance = (VkInstance)inst;
  return VK_SUCCESS;
}

API void VKAPI_CALL wDestroyInstance(VkInstance instance, const VkAllocationCallbacks *a) {
  (void)a;
  w_instance *inst = (w_instance *)instance;
  if (!inst) return;
  EnterCriticalSection(&lock);
  wbuf *b = begin(OP_DESTROY_INSTANCE);
  wb_u64(b, ID(inst));
  post();
  if (--instances <= 0) { instances = 0; wlog("%llu round trips in all", (unsigned long long)round_trips); disconnect(); }
  LeaveCriticalSection(&lock);
  for (uint32_t i = 0; i < inst->npd; i++) free(inst->pd[i]);
  free(inst);
}

API VkResult VKAPI_CALL wEnumeratePhysicalDevices(VkInstance instance, uint32_t *count, VkPhysicalDevice *out_) {
  w_instance *inst = (w_instance *)instance;
  return fill(inst->pd, inst->npd, sizeof(VkPhysicalDevice), count, out_);
}

#define PD ((w_phys *)physicalDevice)

API void VKAPI_CALL wGetPhysicalDeviceProperties(VkPhysicalDevice physicalDevice, VkPhysicalDeviceProperties *p) { *p = PD->props; }
API void VKAPI_CALL wGetPhysicalDeviceFeatures(VkPhysicalDevice physicalDevice, VkPhysicalDeviceFeatures *p) { *p = PD->features; }
API void VKAPI_CALL wGetPhysicalDeviceMemoryProperties(VkPhysicalDevice physicalDevice, VkPhysicalDeviceMemoryProperties *p) { *p = PD->memory; }
API void VKAPI_CALL wGetPhysicalDeviceQueueFamilyProperties(VkPhysicalDevice physicalDevice, uint32_t *count, VkQueueFamilyProperties *p) {
  fill(PD->fam, PD->nfam, sizeof(VkQueueFamilyProperties), count, p);
}
API void VKAPI_CALL wGetPhysicalDeviceFormatProperties(VkPhysicalDevice physicalDevice, VkFormat format, VkFormatProperties *p) {
  w_phys *pd = PD;
  if ((uint32_t)format < 256 && pd->fmt_known[format]) { *p = pd->fmt[format]; return; }
  wbuf *b = begin(OP_FORMAT_PROPS);
  wb_u64(b, ID(pd));
  wb_u32(b, (uint32_t)format);
  rbuf r;
  memset(p, 0, sizeof *p);
  if (call(&r)) rb_into(&r, p, sizeof *p);
  done();
  if ((uint32_t)format < 256) { pd->fmt[format] = *p; pd->fmt_known[format] = 1; }
}
API VkResult VKAPI_CALL wGetPhysicalDeviceImageFormatProperties(VkPhysicalDevice physicalDevice, VkFormat f, VkImageType t, VkImageTiling tl,
                                                               VkImageUsageFlags u, VkImageCreateFlags fl, VkImageFormatProperties *p) {
  wbuf *b = begin(OP_IMAGE_FORMAT_PROPS);
  wb_u64(b, ID(physicalDevice));
  wb_u32(b, f);
  wb_u32(b, t);
  wb_u32(b, tl);
  wb_u32(b, u);
  wb_u32(b, fl);
  rbuf r;
  VkResult res = VK_ERROR_FORMAT_NOT_SUPPORTED;
  memset(p, 0, sizeof *p);
  if (call(&r)) { res = (VkResult)rb_u32(&r); rb_into(&r, p, sizeof *p); }
  done();
  return res;
}
API void VKAPI_CALL wGetPhysicalDeviceSparseImageFormatProperties(VkPhysicalDevice physicalDevice, VkFormat f, VkImageType t, VkSampleCountFlagBits s,
                                                                  VkImageUsageFlags u, VkImageTiling tl, uint32_t *count, VkSparseImageFormatProperties *p) {
  (void)physicalDevice; (void)f; (void)t; (void)s; (void)u; (void)tl; (void)p;
  *count = 0;
}
API void VKAPI_CALL wGetPhysicalDeviceFeatures2(VkPhysicalDevice physicalDevice, VkPhysicalDeviceFeatures2 *p) { p->features = PD->features; }
API void VKAPI_CALL wGetPhysicalDeviceProperties2(VkPhysicalDevice physicalDevice, VkPhysicalDeviceProperties2 *p) { p->properties = PD->props; }
API void VKAPI_CALL wGetPhysicalDeviceMemoryProperties2(VkPhysicalDevice physicalDevice, VkPhysicalDeviceMemoryProperties2 *p) { p->memoryProperties = PD->memory; }
API void VKAPI_CALL wGetPhysicalDeviceFormatProperties2(VkPhysicalDevice physicalDevice, VkFormat format, VkFormatProperties2 *p) {
  wGetPhysicalDeviceFormatProperties(physicalDevice, format, &p->formatProperties);
}
API void VKAPI_CALL wGetPhysicalDeviceQueueFamilyProperties2(VkPhysicalDevice physicalDevice, uint32_t *count, VkQueueFamilyProperties2 *p) {
  if (!p) { *count = PD->nfam; return; }
  uint32_t n = *count < PD->nfam ? *count : PD->nfam;
  for (uint32_t i = 0; i < n; i++) p[i].queueFamilyProperties = PD->fam[i];
  *count = n;
}
API VkResult VKAPI_CALL wGetPhysicalDeviceImageFormatProperties2(VkPhysicalDevice physicalDevice, const VkPhysicalDeviceImageFormatInfo2 *i, VkImageFormatProperties2 *p) {
  return wGetPhysicalDeviceImageFormatProperties(physicalDevice, i->format, i->type, i->tiling, i->usage, i->flags, &p->imageFormatProperties);
}
API void VKAPI_CALL wGetPhysicalDeviceSparseImageFormatProperties2(VkPhysicalDevice physicalDevice, const VkPhysicalDeviceSparseImageFormatInfo2 *i,
                                                                   uint32_t *count, VkSparseImageFormatProperties2 *p) {
  (void)physicalDevice; (void)i; (void)p;
  *count = 0;
}
API VkResult VKAPI_CALL wEnumerateDeviceExtensionProperties(VkPhysicalDevice physicalDevice, const char *layer, uint32_t *count, VkExtensionProperties *p) {
  if (layer) return VK_ERROR_LAYER_NOT_PRESENT;
  VkExtensionProperties e = { VK_KHR_SWAPCHAIN_EXTENSION_NAME, PD->swapchain_spec };
  return fill(&e, PD->swapchain_spec ? 1 : 0, sizeof e, count, p);
}
API VkResult VKAPI_CALL wEnumerateDeviceLayerProperties(VkPhysicalDevice physicalDevice, uint32_t *count, VkLayerProperties *p) {
  (void)physicalDevice; (void)p;
  *count = 0;
  return VK_SUCCESS;
}

/* ---------------- Surfaces (the loader makes them; they are windows on this PC) ---------------- */

static HWND hwnd_of(VkSurfaceKHR surface) {
  VkIcdSurfaceWin32 *s = (VkIcdSurfaceWin32 *)(uintptr_t)surface;
  return s && s->base.platform == VK_ICD_WSI_PLATFORM_WIN32 ? s->hwnd : 0;
}
/* Newer loaders ask each driver to make its own surface for a window: ours is the same record the loader keeps. */
API VkResult VKAPI_CALL wCreateWin32SurfaceKHR(VkInstance instance, const VkWin32SurfaceCreateInfoKHR *ci, const VkAllocationCallbacks *a, VkSurfaceKHR *p) {
  (void)instance; (void)a;
  VkIcdSurfaceWin32 *s = (VkIcdSurfaceWin32 *)calloc(1, sizeof *s);
  if (!s) return VK_ERROR_OUT_OF_HOST_MEMORY;
  s->base.platform = VK_ICD_WSI_PLATFORM_WIN32;
  s->hinstance = ci->hinstance;
  s->hwnd = ci->hwnd;
  *p = (VkSurfaceKHR)(uintptr_t)s;
  return VK_SUCCESS;
}
API void VKAPI_CALL wDestroySurfaceKHR(VkInstance instance, VkSurfaceKHR surface, const VkAllocationCallbacks *a) {
  (void)instance; (void)a;
  free((void *)(uintptr_t)surface);
}
API VkResult VKAPI_CALL wGetPhysicalDeviceSurfaceSupportKHR(VkPhysicalDevice physicalDevice, uint32_t family, VkSurfaceKHR surface, VkBool32 *ok) {
  *ok = hwnd_of(surface) && family < PD->nfam && (PD->fam[family].queueFlags & VK_QUEUE_GRAPHICS_BIT) && PD->swapchain_spec;
  return VK_SUCCESS;
}
API VkBool32 VKAPI_CALL wGetPhysicalDeviceWin32PresentationSupportKHR(VkPhysicalDevice physicalDevice, uint32_t family) {
  return family < PD->nfam && (PD->fam[family].queueFlags & VK_QUEUE_GRAPHICS_BIT) && PD->swapchain_spec;
}
API VkResult VKAPI_CALL wGetPhysicalDeviceSurfaceCapabilitiesKHR(VkPhysicalDevice physicalDevice, VkSurfaceKHR surface, VkSurfaceCapabilitiesKHR *c) {
  (void)physicalDevice;
  HWND hwnd = hwnd_of(surface);
  if (!hwnd) return VK_ERROR_SURFACE_LOST_KHR;
  RECT rc;
  GetClientRect(hwnd, &rc);
  memset(c, 0, sizeof *c);
  c->minImageCount = 2;
  c->maxImageCount = 8;
  c->currentExtent.width = (uint32_t)(rc.right - rc.left);
  c->currentExtent.height = (uint32_t)(rc.bottom - rc.top);
  c->minImageExtent.width = c->minImageExtent.height = 1;
  c->maxImageExtent.width = c->maxImageExtent.height = 16384;
  c->maxImageArrayLayers = 1;
  c->supportedTransforms = c->currentTransform = VK_SURFACE_TRANSFORM_IDENTITY_BIT_KHR;
  c->supportedCompositeAlpha = VK_COMPOSITE_ALPHA_OPAQUE_BIT_KHR;
  c->supportedUsageFlags = VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT | VK_IMAGE_USAGE_TRANSFER_DST_BIT |
                           VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_STORAGE_BIT;
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wGetPhysicalDeviceSurfaceFormatsKHR(VkPhysicalDevice physicalDevice, VkSurfaceKHR surface, uint32_t *count, VkSurfaceFormatKHR *p) {
  (void)physicalDevice; (void)surface;
  static const VkSurfaceFormatKHR formats[] = {
    { VK_FORMAT_B8G8R8A8_UNORM, VK_COLOR_SPACE_SRGB_NONLINEAR_KHR },
    { VK_FORMAT_B8G8R8A8_SRGB, VK_COLOR_SPACE_SRGB_NONLINEAR_KHR },
  };
  return fill(formats, 2, sizeof formats[0], count, p);
}
API VkResult VKAPI_CALL wGetPhysicalDeviceSurfacePresentModesKHR(VkPhysicalDevice physicalDevice, VkSurfaceKHR surface, uint32_t *count, VkPresentModeKHR *p) {
  (void)physicalDevice; (void)surface;
  static const VkPresentModeKHR modes[] = { VK_PRESENT_MODE_FIFO_KHR, VK_PRESENT_MODE_IMMEDIATE_KHR };
  return fill(modes, 2, sizeof modes[0], count, p);
}

/* ---------------- Device and queues ---------------- */

#define DEV ((w_device *)device)

API VkResult VKAPI_CALL wCreateDevice(VkPhysicalDevice physicalDevice, const VkDeviceCreateInfo *ci, const VkAllocationCallbacks *a, VkDevice *pDevice) {
  (void)a;
  w_phys *pd = PD;
  for (uint32_t i = 0; i < ci->enabledExtensionCount; i++)
    if (strcmp(ci->ppEnabledExtensionNames[i], VK_KHR_SWAPCHAIN_EXTENSION_NAME) || !pd->swapchain_spec) {
      wlog("vkCreateDevice: %s isn't offered", ci->ppEnabledExtensionNames[i]);
      return VK_ERROR_EXTENSION_NOT_PRESENT;
    }
  const VkPhysicalDeviceFeatures *features = ci->pEnabledFeatures;
  for (const VkBaseInStructure *s = (const VkBaseInStructure *)ci->pNext; s; s = s->pNext)
    if (s->sType == VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2) features = &((const VkPhysicalDeviceFeatures2 *)s)->features;
  w_device *d = (w_device *)calloc(1, sizeof *d);
  d->ld.loaderMagic = ICD_LOADER_MAGIC;
  d->pd = pd;
  d->family0 = ci->queueCreateInfoCount ? ci->pQueueCreateInfos[0].queueFamilyIndex : 0;
  for (uint32_t i = 0; i < ci->queueCreateInfoCount; i++) {
    uint32_t f = ci->pQueueCreateInfos[i].queueFamilyIndex;
    if (f < pd->nfam && (pd->fam[f].queueFlags & VK_QUEUE_GRAPHICS_BIT)) { d->family0 = f; break; }
  }
  wbuf *b = begin(OP_CREATE_DEVICE);
  wb_u64(b, ID(pd));
  wb_u64(b, ID(d));
  wb_u32(b, ci->queueCreateInfoCount);
  for (uint32_t i = 0; i < ci->queueCreateInfoCount; i++) {
    const VkDeviceQueueCreateInfo *q = &ci->pQueueCreateInfos[i];
    wb_u32(b, q->flags);
    wb_u32(b, q->queueFamilyIndex);
    wb_blob(b, q->pQueuePriorities, q->queueCount * sizeof(float));
  }
  wb_u32(b, ci->enabledExtensionCount);
  for (uint32_t i = 0; i < ci->enabledExtensionCount; i++) wb_str(b, ci->ppEnabledExtensionNames[i]);
  wb_u32(b, features ? 1 : 0);
  if (features) wb_raw(b, features, sizeof *features);
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  done();
  if (res != VK_SUCCESS) { free(d); return res; }
  *pDevice = (VkDevice)d;
  return VK_SUCCESS;
}

API void VKAPI_CALL wDestroyDevice(VkDevice device, const VkAllocationCallbacks *a) {
  (void)a;
  w_device *d = DEV;
  if (!d) return;
  wbuf *b = begin(OP_DESTROY_DEVICE);
  wb_u64(b, ID(d));
  post();
  sync_flush();
  for (int i = 0; i < d->nqueues; i++) free(d->queues[i]);
  for (w_mem *m = d->mems, *next; m; m = next) { next = m->next; free(m->shadow); free(m->snap); free(m); }
  free(d);
}

static w_queue *get_queue(w_device *d, uint32_t family, uint32_t index) {
  EnterCriticalSection(&lock);
  w_queue *q = 0;
  for (int i = 0; i < d->nqueues; i++) if (d->queues[i]->family == family && d->queues[i]->index == index) q = d->queues[i];
  if (!q && d->nqueues < 64) {
    q = (w_queue *)calloc(1, sizeof *q);
    q->ld.loaderMagic = ICD_LOADER_MAGIC;
    q->dev = d;
    q->family = family;
    q->index = index;
    d->queues[d->nqueues++] = q;
    wbuf *b = begin(OP_GET_QUEUE);
    wb_u64(b, ID(d));
    wb_u32(b, family);
    wb_u32(b, index);
    wb_u64(b, ID(q));
    post();
  }
  LeaveCriticalSection(&lock);
  return q;
}
API void VKAPI_CALL wGetDeviceQueue(VkDevice device, uint32_t family, uint32_t index, VkQueue *pQueue) { *pQueue = (VkQueue)get_queue(DEV, family, index); }

API VkResult VKAPI_CALL wQueueSubmit(VkQueue queue, uint32_t n, const VkSubmitInfo *s, VkFence fence) {
  w_queue *q = (w_queue *)queue;
  EnterCriticalSection(&lock);
  if (trace < 0) trace = getenv("WLINK_GPU_TRACE") != 0;
  double t0 = trace ? now_ms() : 0, sent0 = (double)bytes_sent;
  push_device(q->dev);
  wbuf *b = begin(OP_QUEUE_SUBMIT);
  wb_u64(b, ID(q));
  wb_u64(b, ID(fence));
  wb_u32(b, n);
  for (uint32_t i = 0; i < n; i++) {
    wb_blob(b, s[i].pWaitSemaphores, s[i].waitSemaphoreCount * 8);
    wb_blob(b, s[i].pWaitDstStageMask, s[i].waitSemaphoreCount * 4);
    wb_blob(b, s[i].pCommandBuffers, s[i].commandBufferCount * 8);
    wb_blob(b, s[i].pSignalSemaphores, s[i].signalSemaphoreCount * 8);
  }
  post();
  flush_out(); /* start the GPU now, no answer needed */
  if (trace) {
    /* How long until the server has all of it: costs one more round trip, so only when tracing. */
    begin(OP_HELLO);
    rbuf r;
    call(&r);
    done();
    wlog("submit: %.2f MB at the server after %.1f ms", ((double)bytes_sent - sent0) / 1e6, now_ms() - t0);
  }
  LeaveCriticalSection(&lock);
  return dead ? VK_ERROR_DEVICE_LOST : VK_SUCCESS;
}

static VkResult wait_and_pull(w_device *d, uint32_t op, uint64_t id) {
  wbuf *b = begin(op);
  wb_u64(b, id);
  VkResult res = wait_call(d);
  done();
  return res;
}
API VkResult VKAPI_CALL wQueueWaitIdle(VkQueue queue) { w_queue *q = (w_queue *)queue; return wait_and_pull(q->dev, OP_QUEUE_WAIT_IDLE, ID(q)); }
API VkResult VKAPI_CALL wDeviceWaitIdle(VkDevice device) { return wait_and_pull(DEV, OP_DEVICE_WAIT_IDLE, ID(device)); }

/* ---------------- Memory ---------------- */

API VkResult VKAPI_CALL wAllocateMemory(VkDevice device, const VkMemoryAllocateInfo *ai, const VkAllocationCallbacks *a, VkDeviceMemory *pMem) {
  (void)a;
  w_device *d = DEV;
  if (ai->memoryTypeIndex >= d->pd->memory.memoryTypeCount) return VK_ERROR_OUT_OF_DEVICE_MEMORY;
  VkMemoryPropertyFlags flags = d->pd->memory.memoryTypes[ai->memoryTypeIndex].propertyFlags;
  w_mem *m = (w_mem *)calloc(1, sizeof *m);
  m->dev = d;
  m->size = ai->allocationSize;
  m->host = (flags & VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT) != 0;
  m->coherent = (flags & VK_MEMORY_PROPERTY_HOST_COHERENT_BIT) != 0;
  wbuf *b = begin(OP_ALLOC_MEMORY);
  wb_u64(b, ID(d));
  wb_u64(b, ID(m));
  wb_u64(b, ai->allocationSize);
  wb_u32(b, ai->memoryTypeIndex);
  wb_u32(b, m->host);
  wb_u32(b, m->coherent);
  wb_u64(b, d->pd->props.limits.nonCoherentAtomSize);
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  if (res == VK_SUCCESS) { m->next = d->mems; d->mems = m; }
  done();
  if (res != VK_SUCCESS) { free(m); return res; }
  *pMem = (VkDeviceMemory)m;
  return VK_SUCCESS;
}

API void VKAPI_CALL wFreeMemory(VkDevice device, VkDeviceMemory memory, const VkAllocationCallbacks *a) {
  (void)a;
  w_mem *m = (w_mem *)memory;
  if (!m) return;
  wbuf *b = begin(OP_FREE_MEMORY);
  wb_u64(b, ID(device));
  wb_u64(b, ID(m));
  for (w_mem **p = &DEV->mems; *p; p = &(*p)->next) if (*p == m) { *p = m->next; break; }
  post();
  free(m->shadow);
  free(m->snap);
  free(m);
}

API VkResult VKAPI_CALL wMapMemory(VkDevice device, VkDeviceMemory memory, VkDeviceSize offset, VkDeviceSize size, VkMemoryMapFlags flags, void **pp) {
  (void)device; (void)size; (void)flags;
  w_mem *m = (w_mem *)memory;
  if (!m->host) return VK_ERROR_MEMORY_MAP_FAILED;
  EnterCriticalSection(&lock);
  if (!m->shadow) {
    m->shadow = (uint8_t *)calloc(1, (size_t)m->size);
    m->snap = (uint8_t *)calloc(1, (size_t)m->size);
    if (!m->shadow || !m->snap) {
      free(m->shadow);
      free(m->snap);
      m->shadow = m->snap = 0;
      LeaveCriticalSection(&lock);
      return VK_ERROR_OUT_OF_HOST_MEMORY;
    }
  }
  pull_mems(&m, 1);
  m->mapped = 1;
  LeaveCriticalSection(&lock);
  *pp = m->shadow + offset;
  return VK_SUCCESS;
}
API void VKAPI_CALL wUnmapMemory(VkDevice device, VkDeviceMemory memory) {
  (void)device;
  w_mem *m = (w_mem *)memory;
  EnterCriticalSection(&lock);
  push_mem(m);
  m->mapped = 0;
  LeaveCriticalSection(&lock);
}
API VkResult VKAPI_CALL wFlushMappedMemoryRanges(VkDevice device, uint32_t n, const VkMappedMemoryRange *r) {
  (void)device;
  EnterCriticalSection(&lock);
  for (uint32_t i = 0; i < n; i++) push_mem((w_mem *)r[i].memory);
  LeaveCriticalSection(&lock);
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wInvalidateMappedMemoryRanges(VkDevice device, uint32_t n, const VkMappedMemoryRange *r) {
  (void)device;
  EnterCriticalSection(&lock);
  for (uint32_t i = 0; i < n; i++) { w_mem *m = (w_mem *)r[i].memory; if (m->shadow) pull_mems(&m, 1); }
  LeaveCriticalSection(&lock);
  return VK_SUCCESS;
}
API void VKAPI_CALL wGetDeviceMemoryCommitment(VkDevice device, VkDeviceMemory memory, VkDeviceSize *bytes) { (void)device; (void)memory; *bytes = 0; }

/* ---------------- Simple objects ---------------- */

/* A create whose info is a plain struct: device, new ID, the struct (with its handles as IDs). */
#define DESTROY(Name, Type, Op)                                                                     \
  API void VKAPI_CALL wDestroy##Name(VkDevice device, Type h, const VkAllocationCallbacks *a) {     \
    (void)a;                                                                                         \
    if (!h) return;                                                                                  \
    wbuf *b = begin(Op);                                                                             \
    wb_u64(b, ID(device));                                                                           \
    wb_u64(b, ID(h));                                                                                \
    post();                                                                                          \
  }

API VkResult VKAPI_CALL wCreateBuffer(VkDevice device, const VkBufferCreateInfo *ci, const VkAllocationCallbacks *a, VkBuffer *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_BUFFER);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_raw(b, ci, sizeof *ci);
  wb_blob(b, ci->sharingMode == VK_SHARING_MODE_CONCURRENT ? ci->pQueueFamilyIndices : 0,
          ci->sharingMode == VK_SHARING_MODE_CONCURRENT ? ci->queueFamilyIndexCount * 4 : 0);
  post();
  *p = (VkBuffer)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(Buffer, VkBuffer, OP_DESTROY_BUFFER)

static void reqs(uint32_t op, VkDevice device, uint64_t h, VkMemoryRequirements *req) {
  wbuf *b = begin(op);
  wb_u64(b, ID(device));
  wb_u64(b, h);
  rbuf r;
  memset(req, 0, sizeof *req);
  if (call(&r)) rb_into(&r, req, sizeof *req);
  done();
}
API void VKAPI_CALL wGetBufferMemoryRequirements(VkDevice device, VkBuffer buffer, VkMemoryRequirements *req) { reqs(OP_BUFFER_REQS, device, ID(buffer), req); }
API void VKAPI_CALL wGetImageMemoryRequirements(VkDevice device, VkImage image, VkMemoryRequirements *req) { reqs(OP_IMAGE_REQS, device, ID(image), req); }
API void VKAPI_CALL wGetImageSparseMemoryRequirements(VkDevice device, VkImage image, uint32_t *count, VkSparseImageMemoryRequirements *p) {
  (void)device; (void)image; (void)p;
  *count = 0;
}

static VkResult bind_mem(uint32_t op, VkDevice device, uint64_t h, VkDeviceMemory memory, VkDeviceSize offset) {
  wbuf *b = begin(op);
  wb_u64(b, ID(device));
  wb_u64(b, h);
  wb_u64(b, ID(memory));
  wb_u64(b, offset);
  post();
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wBindBufferMemory(VkDevice device, VkBuffer buffer, VkDeviceMemory memory, VkDeviceSize offset) { return bind_mem(OP_BIND_BUFFER, device, ID(buffer), memory, offset); }
API VkResult VKAPI_CALL wBindImageMemory(VkDevice device, VkImage image, VkDeviceMemory memory, VkDeviceSize offset) { return bind_mem(OP_BIND_IMAGE, device, ID(image), memory, offset); }

API VkResult VKAPI_CALL wCreateImage(VkDevice device, const VkImageCreateInfo *ci, const VkAllocationCallbacks *a, VkImage *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_IMAGE);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_raw(b, ci, sizeof *ci);
  wb_blob(b, ci->sharingMode == VK_SHARING_MODE_CONCURRENT ? ci->pQueueFamilyIndices : 0,
          ci->sharingMode == VK_SHARING_MODE_CONCURRENT ? ci->queueFamilyIndexCount * 4 : 0);
  post();
  *p = (VkImage)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(Image, VkImage, OP_DESTROY_IMAGE)
API void VKAPI_CALL wGetImageSubresourceLayout(VkDevice device, VkImage image, const VkImageSubresource *sub, VkSubresourceLayout *layout) {
  wbuf *b = begin(OP_IMAGE_LAYOUT);
  wb_u64(b, ID(device));
  wb_u64(b, ID(image));
  wb_raw(b, sub, sizeof *sub);
  rbuf r;
  memset(layout, 0, sizeof *layout);
  if (call(&r)) rb_into(&r, layout, sizeof *layout);
  done();
}

/* Creates from a raw struct of the given type. */
#define CREATE_RAW(Name, Type, Info, Op)                                                                  \
  API VkResult VKAPI_CALL wCreate##Name(VkDevice device, const Info *ci, const VkAllocationCallbacks *a, Type *p) { \
    (void)a;                                                                                               \
    uint64_t id = new_id();                                                                                \
    wbuf *b = begin(Op);                                                                                   \
    wb_u64(b, ID(device));                                                                                 \
    wb_u64(b, id);                                                                                         \
    wb_raw(b, ci, sizeof *ci);                                                                             \
    post();                                                                                                \
    *p = (Type)(uintptr_t)id;                                                                              \
    return VK_SUCCESS;                                                                                     \
  }
CREATE_RAW(ImageView, VkImageView, VkImageViewCreateInfo, OP_CREATE_IMAGE_VIEW)
DESTROY(ImageView, VkImageView, OP_DESTROY_IMAGE_VIEW)
CREATE_RAW(BufferView, VkBufferView, VkBufferViewCreateInfo, OP_CREATE_BUFFER_VIEW)
DESTROY(BufferView, VkBufferView, OP_DESTROY_BUFFER_VIEW)
CREATE_RAW(Sampler, VkSampler, VkSamplerCreateInfo, OP_CREATE_SAMPLER)
DESTROY(Sampler, VkSampler, OP_DESTROY_SAMPLER)

API VkResult VKAPI_CALL wCreateShaderModule(VkDevice device, const VkShaderModuleCreateInfo *ci, const VkAllocationCallbacks *a, VkShaderModule *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_SHADER);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_blob(b, ci->pCode, ci->codeSize);
  post();
  *p = (VkShaderModule)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(ShaderModule, VkShaderModule, OP_DESTROY_SHADER)

API VkResult VKAPI_CALL wCreateDescriptorSetLayout(VkDevice device, const VkDescriptorSetLayoutCreateInfo *ci, const VkAllocationCallbacks *a, VkDescriptorSetLayout *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_DSL);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_u32(b, ci->flags);
  wb_blob(b, ci->pBindings, ci->bindingCount * sizeof(VkDescriptorSetLayoutBinding));
  for (uint32_t i = 0; i < ci->bindingCount; i++) {
    const VkDescriptorSetLayoutBinding *x = &ci->pBindings[i];
    int samplers = (x->descriptorType == VK_DESCRIPTOR_TYPE_SAMPLER || x->descriptorType == VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER) && x->pImmutableSamplers;
    wb_blob(b, samplers ? x->pImmutableSamplers : 0, samplers ? x->descriptorCount * 8 : 0);
  }
  post();
  *p = (VkDescriptorSetLayout)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(DescriptorSetLayout, VkDescriptorSetLayout, OP_DESTROY_DSL)

API VkResult VKAPI_CALL wCreatePipelineLayout(VkDevice device, const VkPipelineLayoutCreateInfo *ci, const VkAllocationCallbacks *a, VkPipelineLayout *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_PIPELINE_LAYOUT);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_u32(b, ci->flags);
  wb_blob(b, ci->pSetLayouts, ci->setLayoutCount * 8);
  wb_blob(b, ci->pPushConstantRanges, ci->pushConstantRangeCount * sizeof(VkPushConstantRange));
  post();
  *p = (VkPipelineLayout)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(PipelineLayout, VkPipelineLayout, OP_DESTROY_PIPELINE_LAYOUT)

API VkResult VKAPI_CALL wCreatePipelineCache(VkDevice device, const VkPipelineCacheCreateInfo *ci, const VkAllocationCallbacks *a, VkPipelineCache *p) {
  (void)a; (void)ci;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_PIPELINE_CACHE);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  post();
  *p = (VkPipelineCache)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(PipelineCache, VkPipelineCache, OP_DESTROY_PIPELINE_CACHE)
API VkResult VKAPI_CALL wGetPipelineCacheData(VkDevice device, VkPipelineCache cache, size_t *size, void *data) {
  (void)device; (void)cache; (void)data;
  *size = 0;
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wMergePipelineCaches(VkDevice device, VkPipelineCache dst, uint32_t n, const VkPipelineCache *src) {
  (void)device; (void)dst; (void)n; (void)src;
  return VK_SUCCESS;
}

static void put_stage(wbuf *b, const VkPipelineShaderStageCreateInfo *s) {
  wb_u32(b, s->flags);
  wb_u32(b, s->stage);
  wb_u64(b, ID(s->module));
  wb_str(b, s->pName);
  const VkSpecializationInfo *sp = s->pSpecializationInfo;
  wb_blob(b, sp ? sp->pMapEntries : 0, sp ? sp->mapEntryCount * sizeof(VkSpecializationMapEntry) : 0);
  wb_blob(b, sp ? sp->pData : 0, sp ? sp->dataSize : 0);
}

API VkResult VKAPI_CALL wCreateComputePipelines(VkDevice device, VkPipelineCache cache, uint32_t n, const VkComputePipelineCreateInfo *ci,
                                                const VkAllocationCallbacks *a, VkPipeline *p) {
  (void)a;
  wbuf *b = begin(OP_CREATE_COMPUTE_PIPELINES);
  wb_u64(b, ID(device));
  wb_u64(b, ID(cache));
  wb_u32(b, n);
  for (uint32_t i = 0; i < n; i++) {
    p[i] = (VkPipeline)(uintptr_t)new_id();
    wb_u64(b, ID(p[i]));
    wb_u32(b, ci[i].flags);
    put_stage(b, &ci[i].stage);
    wb_u64(b, ID(ci[i].layout));
  }
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  done();
  return res;
}

API VkResult VKAPI_CALL wCreateGraphicsPipelines(VkDevice device, VkPipelineCache cache, uint32_t n, const VkGraphicsPipelineCreateInfo *ci,
                                                 const VkAllocationCallbacks *a, VkPipeline *p) {
  (void)a;
  wbuf *b = begin(OP_CREATE_GRAPHICS_PIPELINES);
  wb_u64(b, ID(device));
  wb_u64(b, ID(cache));
  wb_u32(b, n);
  for (uint32_t i = 0; i < n; i++) {
    const VkGraphicsPipelineCreateInfo *g = &ci[i];
    p[i] = (VkPipeline)(uintptr_t)new_id();
    wb_u64(b, ID(p[i]));
    wb_u32(b, g->flags);
    wb_u32(b, g->stageCount);
    for (uint32_t s = 0; s < g->stageCount; s++) put_stage(b, &g->pStages[s]);
    int dyn_viewport = 0, dyn_scissor = 0;
    if (g->pDynamicState)
      for (uint32_t s = 0; s < g->pDynamicState->dynamicStateCount; s++) {
        if (g->pDynamicState->pDynamicStates[s] == VK_DYNAMIC_STATE_VIEWPORT) dyn_viewport = 1;
        if (g->pDynamicState->pDynamicStates[s] == VK_DYNAMIC_STATE_SCISSOR) dyn_scissor = 1;
      }
    int raster = !(g->pRasterizationState && g->pRasterizationState->rasterizerDiscardEnable);
    const VkPipelineVertexInputStateCreateInfo *vi = g->pVertexInputState;
    wb_u32(b, vi != 0);
    if (vi) {
      wb_blob(b, vi->pVertexBindingDescriptions, vi->vertexBindingDescriptionCount * sizeof(VkVertexInputBindingDescription));
      wb_blob(b, vi->pVertexAttributeDescriptions, vi->vertexAttributeDescriptionCount * sizeof(VkVertexInputAttributeDescription));
    }
    wb_u32(b, g->pInputAssemblyState != 0);
    if (g->pInputAssemblyState) wb_raw(b, g->pInputAssemblyState, sizeof *g->pInputAssemblyState);
    wb_u32(b, g->pTessellationState != 0);
    if (g->pTessellationState) wb_raw(b, g->pTessellationState, sizeof *g->pTessellationState);
    const VkPipelineViewportStateCreateInfo *vp = raster ? g->pViewportState : 0;
    wb_u32(b, vp != 0);
    if (vp) {
      wb_u32(b, vp->viewportCount);
      wb_blob(b, dyn_viewport ? 0 : vp->pViewports, dyn_viewport || !vp->pViewports ? 0 : vp->viewportCount * sizeof(VkViewport));
      wb_u32(b, vp->scissorCount);
      wb_blob(b, dyn_scissor ? 0 : vp->pScissors, dyn_scissor || !vp->pScissors ? 0 : vp->scissorCount * sizeof(VkRect2D));
    }
    wb_u32(b, g->pRasterizationState != 0);
    if (g->pRasterizationState) wb_raw(b, g->pRasterizationState, sizeof *g->pRasterizationState);
    const VkPipelineMultisampleStateCreateInfo *ms = raster ? g->pMultisampleState : 0;
    wb_u32(b, ms != 0);
    if (ms) {
      wb_raw(b, ms, sizeof *ms);
      wb_blob(b, ms->pSampleMask, ms->pSampleMask ? ((ms->rasterizationSamples + 31) / 32) * 4 : 0);
    }
    const VkPipelineDepthStencilStateCreateInfo *ds = raster ? g->pDepthStencilState : 0;
    wb_u32(b, ds != 0);
    if (ds) wb_raw(b, ds, sizeof *ds);
    const VkPipelineColorBlendStateCreateInfo *cb = raster ? g->pColorBlendState : 0;
    wb_u32(b, cb != 0);
    if (cb) {
      wb_u32(b, cb->flags);
      wb_u32(b, cb->logicOpEnable);
      wb_u32(b, cb->logicOp);
      wb_raw(b, cb->blendConstants, sizeof cb->blendConstants);
      wb_blob(b, cb->pAttachments, cb->attachmentCount * sizeof(VkPipelineColorBlendAttachmentState));
    }
    wb_u32(b, g->pDynamicState != 0);
    if (g->pDynamicState) wb_blob(b, g->pDynamicState->pDynamicStates, g->pDynamicState->dynamicStateCount * sizeof(VkDynamicState));
    wb_u64(b, ID(g->layout));
    wb_u64(b, ID(g->renderPass));
    wb_u32(b, g->subpass);
  }
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  done();
  return res;
}
DESTROY(Pipeline, VkPipeline, OP_DESTROY_PIPELINE)

API VkResult VKAPI_CALL wCreateRenderPass(VkDevice device, const VkRenderPassCreateInfo *ci, const VkAllocationCallbacks *a, VkRenderPass *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_RENDER_PASS);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_u32(b, ci->flags);
  wb_blob(b, ci->pAttachments, ci->attachmentCount * sizeof(VkAttachmentDescription));
  wb_u32(b, ci->subpassCount);
  for (uint32_t i = 0; i < ci->subpassCount; i++) {
    const VkSubpassDescription *s = &ci->pSubpasses[i];
    wb_u32(b, s->flags);
    wb_u32(b, s->pipelineBindPoint);
    wb_blob(b, s->pInputAttachments, s->inputAttachmentCount * sizeof(VkAttachmentReference));
    wb_blob(b, s->pColorAttachments, s->colorAttachmentCount * sizeof(VkAttachmentReference));
    wb_blob(b, s->pResolveAttachments, s->pResolveAttachments ? s->colorAttachmentCount * sizeof(VkAttachmentReference) : 0);
    wb_u32(b, s->pDepthStencilAttachment != 0);
    if (s->pDepthStencilAttachment) wb_raw(b, s->pDepthStencilAttachment, sizeof(VkAttachmentReference));
    wb_blob(b, s->pPreserveAttachments, s->preserveAttachmentCount * 4);
  }
  wb_blob(b, ci->pDependencies, ci->dependencyCount * sizeof(VkSubpassDependency));
  post();
  *p = (VkRenderPass)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(RenderPass, VkRenderPass, OP_DESTROY_RENDER_PASS)
API void VKAPI_CALL wGetRenderAreaGranularity(VkDevice device, VkRenderPass rp, VkExtent2D *g) { (void)device; (void)rp; g->width = g->height = 1; }

API VkResult VKAPI_CALL wCreateFramebuffer(VkDevice device, const VkFramebufferCreateInfo *ci, const VkAllocationCallbacks *a, VkFramebuffer *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_FRAMEBUFFER);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_u32(b, ci->flags);
  wb_u64(b, ID(ci->renderPass));
  wb_blob(b, ci->pAttachments, ci->attachmentCount * 8);
  wb_u32(b, ci->width);
  wb_u32(b, ci->height);
  wb_u32(b, ci->layers);
  post();
  *p = (VkFramebuffer)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(Framebuffer, VkFramebuffer, OP_DESTROY_FRAMEBUFFER)

/* ---------------- Descriptors ---------------- */

API VkResult VKAPI_CALL wCreateDescriptorPool(VkDevice device, const VkDescriptorPoolCreateInfo *ci, const VkAllocationCallbacks *a, VkDescriptorPool *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_DESCRIPTOR_POOL);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_u32(b, ci->flags);
  wb_u32(b, ci->maxSets);
  wb_blob(b, ci->pPoolSizes, ci->poolSizeCount * sizeof(VkDescriptorPoolSize));
  post();
  *p = (VkDescriptorPool)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(DescriptorPool, VkDescriptorPool, OP_DESTROY_DESCRIPTOR_POOL)
API VkResult VKAPI_CALL wResetDescriptorPool(VkDevice device, VkDescriptorPool pool, VkDescriptorPoolResetFlags flags) {
  (void)flags;
  wbuf *b = begin(OP_RESET_DESCRIPTOR_POOL);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  post();
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wAllocateDescriptorSets(VkDevice device, const VkDescriptorSetAllocateInfo *ai, VkDescriptorSet *sets) {
  for (uint32_t i = 0; i < ai->descriptorSetCount; i++) sets[i] = (VkDescriptorSet)(uintptr_t)new_id();
  wbuf *b = begin(OP_ALLOC_DESCRIPTOR_SETS);
  wb_u64(b, ID(device));
  wb_u64(b, ID(ai->descriptorPool));
  wb_blob(b, ai->pSetLayouts, ai->descriptorSetCount * 8);
  wb_blob(b, sets, ai->descriptorSetCount * 8);
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  done();
  if (res != VK_SUCCESS) memset(sets, 0, ai->descriptorSetCount * sizeof *sets);
  return res;
}
API VkResult VKAPI_CALL wFreeDescriptorSets(VkDevice device, VkDescriptorPool pool, uint32_t n, const VkDescriptorSet *sets) {
  wbuf *b = begin(OP_FREE_DESCRIPTOR_SETS);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  wb_blob(b, sets, n * 8);
  post();
  return VK_SUCCESS;
}
API void VKAPI_CALL wUpdateDescriptorSets(VkDevice device, uint32_t nw, const VkWriteDescriptorSet *w, uint32_t nc, const VkCopyDescriptorSet *c) {
  wbuf *b = begin(OP_UPDATE_DESCRIPTOR_SETS);
  wb_u64(b, ID(device));
  wb_u32(b, nw);
  for (uint32_t i = 0; i < nw; i++) {
    const VkWriteDescriptorSet *x = &w[i];
    wb_u64(b, ID(x->dstSet));
    wb_u32(b, x->dstBinding);
    wb_u32(b, x->dstArrayElement);
    wb_u32(b, x->descriptorCount);
    wb_u32(b, x->descriptorType);
    switch (x->descriptorType) {
      case VK_DESCRIPTOR_TYPE_SAMPLER: case VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER: case VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE:
      case VK_DESCRIPTOR_TYPE_STORAGE_IMAGE: case VK_DESCRIPTOR_TYPE_INPUT_ATTACHMENT:
        wb_u32(b, 1);
        for (uint32_t j = 0; j < x->descriptorCount; j++) {
          int sampler = x->descriptorType == VK_DESCRIPTOR_TYPE_SAMPLER || x->descriptorType == VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
          wb_u64(b, sampler ? ID(x->pImageInfo[j].sampler) : 0);
          wb_u64(b, x->descriptorType == VK_DESCRIPTOR_TYPE_SAMPLER ? 0 : ID(x->pImageInfo[j].imageView));
          wb_u32(b, x->pImageInfo[j].imageLayout);
        }
        break;
      case VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER: case VK_DESCRIPTOR_TYPE_STORAGE_BUFFER:
      case VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER_DYNAMIC: case VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC:
        wb_u32(b, 2);
        for (uint32_t j = 0; j < x->descriptorCount; j++) {
          wb_u64(b, ID(x->pBufferInfo[j].buffer));
          wb_u64(b, x->pBufferInfo[j].offset);
          wb_u64(b, x->pBufferInfo[j].range);
        }
        break;
      case VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER: case VK_DESCRIPTOR_TYPE_STORAGE_TEXEL_BUFFER:
        wb_u32(b, 3);
        for (uint32_t j = 0; j < x->descriptorCount; j++) wb_u64(b, ID(x->pTexelBufferView[j]));
        break;
      default:
        wlog("vkUpdateDescriptorSets: descriptor type %d isn't supported", x->descriptorType);
        wb_u32(b, 0);
        break;
    }
  }
  wb_u32(b, nc);
  for (uint32_t i = 0; i < nc; i++) {
    wb_u64(b, ID(c[i].srcSet));
    wb_u32(b, c[i].srcBinding);
    wb_u32(b, c[i].srcArrayElement);
    wb_u64(b, ID(c[i].dstSet));
    wb_u32(b, c[i].dstBinding);
    wb_u32(b, c[i].dstArrayElement);
    wb_u32(b, c[i].descriptorCount);
  }
  post();
}

/* ---------------- Sync objects ---------------- */

API VkResult VKAPI_CALL wCreateFence(VkDevice device, const VkFenceCreateInfo *ci, const VkAllocationCallbacks *a, VkFence *p) {
  (void)a;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_FENCE);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  wb_u32(b, ci->flags);
  post();
  *p = (VkFence)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(Fence, VkFence, OP_DESTROY_FENCE)
API VkResult VKAPI_CALL wResetFences(VkDevice device, uint32_t n, const VkFence *f) {
  wbuf *b = begin(OP_RESET_FENCES);
  wb_u64(b, ID(device));
  wb_blob(b, f, n * 8);
  post();
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wWaitForFences(VkDevice device, uint32_t n, const VkFence *f, VkBool32 all, uint64_t timeout) {
  wbuf *b = begin(OP_WAIT_FENCES);
  wb_u64(b, ID(device));
  wb_blob(b, f, n * 8);
  wb_u32(b, all);
  wb_u64(b, timeout);
  VkResult res = wait_call(DEV);
  done();
  return res;
}
API VkResult VKAPI_CALL wGetFenceStatus(VkDevice device, VkFence fence) {
  wbuf *b = begin(OP_FENCE_STATUS);
  wb_u64(b, ID(device));
  wb_u64(b, ID(fence));
  VkResult res = wait_call(DEV);
  done();
  return res;
}
API VkResult VKAPI_CALL wCreateSemaphore(VkDevice device, const VkSemaphoreCreateInfo *ci, const VkAllocationCallbacks *a, VkSemaphore *p) {
  (void)a; (void)ci;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_SEMAPHORE);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  post();
  *p = (VkSemaphore)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(Semaphore, VkSemaphore, OP_DESTROY_SEMAPHORE)
API VkResult VKAPI_CALL wCreateEvent(VkDevice device, const VkEventCreateInfo *ci, const VkAllocationCallbacks *a, VkEvent *p) {
  (void)a; (void)ci;
  uint64_t id = new_id();
  wbuf *b = begin(OP_CREATE_EVENT);
  wb_u64(b, ID(device));
  wb_u64(b, id);
  post();
  *p = (VkEvent)(uintptr_t)id;
  return VK_SUCCESS;
}
DESTROY(Event, VkEvent, OP_DESTROY_EVENT)
/* Host-side event signals aren't forwarded yet. */
API VkResult VKAPI_CALL wGetEventStatus(VkDevice device, VkEvent e) { (void)device; (void)e; return VK_EVENT_RESET; }
API VkResult VKAPI_CALL wSetEvent(VkDevice device, VkEvent e) { (void)device; (void)e; wlog("vkSetEvent isn't supported"); return VK_SUCCESS; }
API VkResult VKAPI_CALL wResetEvent(VkDevice device, VkEvent e) { (void)device; (void)e; return VK_SUCCESS; }

/* Query pools aren't forwarded yet: they exist, and their results are never ready. */
API VkResult VKAPI_CALL wCreateQueryPool(VkDevice device, const VkQueryPoolCreateInfo *ci, const VkAllocationCallbacks *a, VkQueryPool *p) {
  (void)device; (void)ci; (void)a;
  wlog("query pools aren't supported");
  *p = (VkQueryPool)(uintptr_t)new_id();
  return VK_SUCCESS;
}
API void VKAPI_CALL wDestroyQueryPool(VkDevice device, VkQueryPool q, const VkAllocationCallbacks *a) { (void)device; (void)q; (void)a; }
API VkResult VKAPI_CALL wGetQueryPoolResults(VkDevice device, VkQueryPool q, uint32_t first, uint32_t n, size_t size, void *data, VkDeviceSize stride, VkQueryResultFlags flags) {
  (void)device; (void)q; (void)first; (void)n; (void)stride; (void)flags;
  memset(data, 0, size);
  return VK_NOT_READY;
}
API VkResult VKAPI_CALL wQueueBindSparse(VkQueue queue, uint32_t n, const VkBindSparseInfo *info, VkFence fence) {
  (void)queue; (void)n; (void)info; (void)fence;
  return VK_ERROR_FEATURE_NOT_PRESENT;
}

/* ---------------- Command pools and buffers ---------------- */

API VkResult VKAPI_CALL wCreateCommandPool(VkDevice device, const VkCommandPoolCreateInfo *ci, const VkAllocationCallbacks *a, VkCommandPool *p) {
  (void)a;
  w_pool *pool = (w_pool *)calloc(1, sizeof *pool);
  pool->dev = DEV;
  wbuf *b = begin(OP_CREATE_COMMAND_POOL);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  wb_u32(b, ci->flags);
  wb_u32(b, ci->queueFamilyIndex);
  post();
  *p = (VkCommandPool)pool;
  return VK_SUCCESS;
}
API void VKAPI_CALL wDestroyCommandPool(VkDevice device, VkCommandPool commandPool, const VkAllocationCallbacks *a) {
  (void)a;
  w_pool *pool = (w_pool *)commandPool;
  if (!pool) return;
  wbuf *b = begin(OP_DESTROY_COMMAND_POOL);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  post();
  for (w_cmdbuf *c = pool->bufs, *next; c; c = next) { next = c->next; wb_free(&c->rec); free(c); }
  free(pool);
}
API VkResult VKAPI_CALL wResetCommandPool(VkDevice device, VkCommandPool commandPool, VkCommandPoolResetFlags flags) {
  w_pool *pool = (w_pool *)commandPool;
  wbuf *b = begin(OP_RESET_COMMAND_POOL);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  wb_u32(b, flags);
  post();
  for (w_cmdbuf *c = pool->bufs; c; c = c->next) wb_reset(&c->rec);
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wAllocateCommandBuffers(VkDevice device, const VkCommandBufferAllocateInfo *ai, VkCommandBuffer *cbs) {
  w_pool *pool = (w_pool *)ai->commandPool;
  for (uint32_t i = 0; i < ai->commandBufferCount; i++) {
    w_cmdbuf *c = (w_cmdbuf *)calloc(1, sizeof *c);
    c->ld.loaderMagic = ICD_LOADER_MAGIC;
    c->pool = pool;
    c->next = pool->bufs;
    pool->bufs = c;
    cbs[i] = (VkCommandBuffer)c;
  }
  wbuf *b = begin(OP_ALLOC_COMMAND_BUFFERS);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  wb_u32(b, ai->level);
  wb_blob(b, cbs, ai->commandBufferCount * 8);
  post();
  return VK_SUCCESS;
}
API void VKAPI_CALL wFreeCommandBuffers(VkDevice device, VkCommandPool commandPool, uint32_t n, const VkCommandBuffer *cbs) {
  w_pool *pool = (w_pool *)commandPool;
  wbuf *b = begin(OP_FREE_COMMAND_BUFFERS);
  wb_u64(b, ID(device));
  wb_u64(b, ID(pool));
  wb_blob(b, cbs, n * 8);
  post();
  for (uint32_t i = 0; i < n; i++) {
    w_cmdbuf *c = (w_cmdbuf *)cbs[i];
    if (!c) continue;
    for (w_cmdbuf **p = &pool->bufs; *p; p = &(*p)->next) if (*p == c) { *p = c->next; break; }
    wb_free(&c->rec);
    free(c);
  }
}

#define CB ((w_cmdbuf *)commandBuffer)

API VkResult VKAPI_CALL wBeginCommandBuffer(VkCommandBuffer commandBuffer, const VkCommandBufferBeginInfo *bi) {
  w_cmdbuf *c = CB;
  wb_reset(&c->rec);
  c->flags = bi->flags;
  c->has_inherit = 0;
  if (bi->pInheritanceInfo && (bi->flags & VK_COMMAND_BUFFER_USAGE_RENDER_PASS_CONTINUE_BIT)) {
    c->has_inherit = 1;
    c->rp = ID(bi->pInheritanceInfo->renderPass);
    c->subpass = bi->pInheritanceInfo->subpass;
    c->fb = ID(bi->pInheritanceInfo->framebuffer);
  }
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wEndCommandBuffer(VkCommandBuffer commandBuffer) {
  w_cmdbuf *c = CB;
  wbuf *b = begin(OP_RECORD);
  wb_u64(b, ID(c));
  wb_u32(b, c->flags);
  wb_u32(b, c->has_inherit);
  if (c->has_inherit) {
    wb_u64(b, c->rp);
    wb_u32(b, c->subpass);
    wb_u64(b, c->fb);
  }
  wb_blob(b, c->rec.p, c->rec.n);
  post();
  return VK_SUCCESS;
}
API VkResult VKAPI_CALL wResetCommandBuffer(VkCommandBuffer commandBuffer, VkCommandBufferResetFlags flags) {
  (void)flags;
  wb_reset(&CB->rec);
  return VK_SUCCESS;
}

/* Commands are recorded here and replayed by the server when the buffer ends. */
static wbuf *rec(VkCommandBuffer commandBuffer, uint32_t op) { wbuf *b = &CB->rec; wb_u32(b, op); return b; }

static void put_barriers(wbuf *b, uint32_t nm, const VkMemoryBarrier *m, uint32_t nb, const VkBufferMemoryBarrier *bb, uint32_t ni,
                         const VkImageMemoryBarrier *ib) {
  wb_u32(b, nm * sizeof(VkMemoryBarrier));
  for (uint32_t i = 0; i < nm; i++) { VkMemoryBarrier x = m[i]; x.pNext = 0; wb_raw(b, &x, sizeof x); }
  wb_u32(b, nb);
  for (uint32_t i = 0; i < nb; i++) { VkBufferMemoryBarrier x = bb[i]; x.pNext = 0; wb_raw(b, &x, sizeof x); }
  wb_u32(b, ni);
  for (uint32_t i = 0; i < ni; i++) { VkImageMemoryBarrier x = ib[i]; x.pNext = 0; wb_raw(b, &x, sizeof x); }
}

API void VKAPI_CALL wCmdBindPipeline(VkCommandBuffer commandBuffer, VkPipelineBindPoint bp, VkPipeline p) {
  wbuf *b = rec(commandBuffer, CMD_BIND_PIPELINE);
  wb_u32(b, bp);
  wb_u64(b, ID(p));
}
API void VKAPI_CALL wCmdBindDescriptorSets(VkCommandBuffer commandBuffer, VkPipelineBindPoint bp, VkPipelineLayout layout, uint32_t first, uint32_t n,
                                           const VkDescriptorSet *sets, uint32_t ndyn, const uint32_t *dyn) {
  wbuf *b = rec(commandBuffer, CMD_BIND_DESCRIPTOR_SETS);
  wb_u32(b, bp);
  wb_u64(b, ID(layout));
  wb_u32(b, first);
  wb_blob(b, sets, n * 8);
  wb_blob(b, dyn, ndyn * 4);
}
API void VKAPI_CALL wCmdDispatch(VkCommandBuffer commandBuffer, uint32_t x, uint32_t y, uint32_t z) {
  wbuf *b = rec(commandBuffer, CMD_DISPATCH);
  wb_u32(b, x);
  wb_u32(b, y);
  wb_u32(b, z);
}
API void VKAPI_CALL wCmdDispatchIndirect(VkCommandBuffer commandBuffer, VkBuffer buf, VkDeviceSize off) {
  wbuf *b = rec(commandBuffer, CMD_DISPATCH_INDIRECT);
  wb_u64(b, ID(buf));
  wb_u64(b, off);
}
API void VKAPI_CALL wCmdPipelineBarrier(VkCommandBuffer commandBuffer, VkPipelineStageFlags src, VkPipelineStageFlags dst, VkDependencyFlags deps,
                                        uint32_t nm, const VkMemoryBarrier *m, uint32_t nb, const VkBufferMemoryBarrier *bb, uint32_t ni,
                                        const VkImageMemoryBarrier *ib) {
  wbuf *b = rec(commandBuffer, CMD_PIPELINE_BARRIER);
  wb_u32(b, src);
  wb_u32(b, dst);
  wb_u32(b, deps);
  put_barriers(b, nm, m, nb, bb, ni, ib);
}
API void VKAPI_CALL wCmdCopyBuffer(VkCommandBuffer commandBuffer, VkBuffer src, VkBuffer dst, uint32_t n, const VkBufferCopy *r) {
  wbuf *b = rec(commandBuffer, CMD_COPY_BUFFER);
  wb_u64(b, ID(src));
  wb_u64(b, ID(dst));
  wb_blob(b, r, n * sizeof *r);
}
API void VKAPI_CALL wCmdFillBuffer(VkCommandBuffer commandBuffer, VkBuffer buf, VkDeviceSize off, VkDeviceSize size, uint32_t data) {
  wbuf *b = rec(commandBuffer, CMD_FILL_BUFFER);
  wb_u64(b, ID(buf));
  wb_u64(b, off);
  wb_u64(b, size);
  wb_u32(b, data);
}
API void VKAPI_CALL wCmdUpdateBuffer(VkCommandBuffer commandBuffer, VkBuffer buf, VkDeviceSize off, VkDeviceSize size, const void *data) {
  wbuf *b = rec(commandBuffer, CMD_UPDATE_BUFFER);
  wb_u64(b, ID(buf));
  wb_u64(b, off);
  wb_blob(b, data, (size_t)size);
}
API void VKAPI_CALL wCmdPushConstants(VkCommandBuffer commandBuffer, VkPipelineLayout layout, VkShaderStageFlags stages, uint32_t off, uint32_t size, const void *data) {
  wbuf *b = rec(commandBuffer, CMD_PUSH_CONSTANTS);
  wb_u64(b, ID(layout));
  wb_u32(b, stages);
  wb_u32(b, off);
  wb_blob(b, data, size);
}
API void VKAPI_CALL wCmdBeginRenderPass(VkCommandBuffer commandBuffer, const VkRenderPassBeginInfo *info, VkSubpassContents contents) {
  wbuf *b = rec(commandBuffer, CMD_BEGIN_RENDER_PASS);
  wb_u64(b, ID(info->renderPass));
  wb_u64(b, ID(info->framebuffer));
  wb_raw(b, &info->renderArea, sizeof info->renderArea);
  wb_blob(b, info->pClearValues, info->clearValueCount * sizeof(VkClearValue));
  wb_u32(b, contents);
}
API void VKAPI_CALL wCmdEndRenderPass(VkCommandBuffer commandBuffer) { rec(commandBuffer, CMD_END_RENDER_PASS); }
API void VKAPI_CALL wCmdNextSubpass(VkCommandBuffer commandBuffer, VkSubpassContents contents) { wb_u32(rec(commandBuffer, CMD_NEXT_SUBPASS), contents); }
API void VKAPI_CALL wCmdSetViewport(VkCommandBuffer commandBuffer, uint32_t first, uint32_t n, const VkViewport *v) {
  wbuf *b = rec(commandBuffer, CMD_SET_VIEWPORT);
  wb_u32(b, first);
  wb_blob(b, v, n * sizeof *v);
}
API void VKAPI_CALL wCmdSetScissor(VkCommandBuffer commandBuffer, uint32_t first, uint32_t n, const VkRect2D *v) {
  wbuf *b = rec(commandBuffer, CMD_SET_SCISSOR);
  wb_u32(b, first);
  wb_blob(b, v, n * sizeof *v);
}
API void VKAPI_CALL wCmdDraw(VkCommandBuffer commandBuffer, uint32_t nv, uint32_t ni, uint32_t fv, uint32_t fi) {
  wbuf *b = rec(commandBuffer, CMD_DRAW);
  wb_u32(b, nv);
  wb_u32(b, ni);
  wb_u32(b, fv);
  wb_u32(b, fi);
}
API void VKAPI_CALL wCmdDrawIndexed(VkCommandBuffer commandBuffer, uint32_t nidx, uint32_t ni, uint32_t fidx, int32_t vo, uint32_t fi) {
  wbuf *b = rec(commandBuffer, CMD_DRAW_INDEXED);
  wb_u32(b, nidx);
  wb_u32(b, ni);
  wb_u32(b, fidx);
  wb_u32(b, (uint32_t)vo);
  wb_u32(b, fi);
}
static void indirect(VkCommandBuffer commandBuffer, uint32_t op, VkBuffer buf, VkDeviceSize off, uint32_t n, uint32_t stride) {
  wbuf *b = rec(commandBuffer, op);
  wb_u64(b, ID(buf));
  wb_u64(b, off);
  wb_u32(b, n);
  wb_u32(b, stride);
}
API void VKAPI_CALL wCmdDrawIndirect(VkCommandBuffer commandBuffer, VkBuffer buf, VkDeviceSize off, uint32_t n, uint32_t stride) { indirect(commandBuffer, CMD_DRAW_INDIRECT, buf, off, n, stride); }
API void VKAPI_CALL wCmdDrawIndexedIndirect(VkCommandBuffer commandBuffer, VkBuffer buf, VkDeviceSize off, uint32_t n, uint32_t stride) { indirect(commandBuffer, CMD_DRAW_INDEXED_INDIRECT, buf, off, n, stride); }
API void VKAPI_CALL wCmdBindVertexBuffers(VkCommandBuffer commandBuffer, uint32_t first, uint32_t n, const VkBuffer *bufs, const VkDeviceSize *offs) {
  wbuf *b = rec(commandBuffer, CMD_BIND_VERTEX_BUFFERS);
  wb_u32(b, first);
  wb_blob(b, bufs, n * 8);
  wb_blob(b, offs, n * 8);
}
API void VKAPI_CALL wCmdBindIndexBuffer(VkCommandBuffer commandBuffer, VkBuffer buf, VkDeviceSize off, VkIndexType type) {
  wbuf *b = rec(commandBuffer, CMD_BIND_INDEX_BUFFER);
  wb_u64(b, ID(buf));
  wb_u64(b, off);
  wb_u32(b, type);
}
API void VKAPI_CALL wCmdCopyBufferToImage(VkCommandBuffer commandBuffer, VkBuffer buf, VkImage img, VkImageLayout layout, uint32_t n, const VkBufferImageCopy *r) {
  wbuf *b = rec(commandBuffer, CMD_COPY_BUFFER_TO_IMAGE);
  wb_u64(b, ID(buf));
  wb_u64(b, ID(img));
  wb_u32(b, layout);
  wb_blob(b, r, n * sizeof *r);
}
API void VKAPI_CALL wCmdCopyImageToBuffer(VkCommandBuffer commandBuffer, VkImage img, VkImageLayout layout, VkBuffer buf, uint32_t n, const VkBufferImageCopy *r) {
  wbuf *b = rec(commandBuffer, CMD_COPY_IMAGE_TO_BUFFER);
  wb_u64(b, ID(img));
  wb_u32(b, layout);
  wb_u64(b, ID(buf));
  wb_blob(b, r, n * sizeof *r);
}
static void image_pair(VkCommandBuffer commandBuffer, uint32_t op, VkImage src, VkImageLayout sl, VkImage dst, VkImageLayout dl, const void *r, size_t size) {
  wbuf *b = rec(commandBuffer, op);
  wb_u64(b, ID(src));
  wb_u32(b, sl);
  wb_u64(b, ID(dst));
  wb_u32(b, dl);
  wb_blob(b, r, size);
}
API void VKAPI_CALL wCmdCopyImage(VkCommandBuffer commandBuffer, VkImage src, VkImageLayout sl, VkImage dst, VkImageLayout dl, uint32_t n, const VkImageCopy *r) {
  image_pair(commandBuffer, CMD_COPY_IMAGE, src, sl, dst, dl, r, n * sizeof *r);
}
API void VKAPI_CALL wCmdResolveImage(VkCommandBuffer commandBuffer, VkImage src, VkImageLayout sl, VkImage dst, VkImageLayout dl, uint32_t n, const VkImageResolve *r) {
  image_pair(commandBuffer, CMD_RESOLVE_IMAGE, src, sl, dst, dl, r, n * sizeof *r);
}
API void VKAPI_CALL wCmdBlitImage(VkCommandBuffer commandBuffer, VkImage src, VkImageLayout sl, VkImage dst, VkImageLayout dl, uint32_t n, const VkImageBlit *r, VkFilter filter) {
  image_pair(commandBuffer, CMD_BLIT_IMAGE, src, sl, dst, dl, r, n * sizeof *r);
  wb_u32(&CB->rec, filter);
}
API void VKAPI_CALL wCmdClearColorImage(VkCommandBuffer commandBuffer, VkImage img, VkImageLayout layout, const VkClearColorValue *color, uint32_t n,
                                        const VkImageSubresourceRange *r) {
  wbuf *b = rec(commandBuffer, CMD_CLEAR_COLOR_IMAGE);
  wb_u64(b, ID(img));
  wb_u32(b, layout);
  VkClearValue v;
  memset(&v, 0, sizeof v);
  v.color = *color;
  wb_raw(b, &v, sizeof v);
  wb_blob(b, r, n * sizeof *r);
}
API void VKAPI_CALL wCmdClearDepthStencilImage(VkCommandBuffer commandBuffer, VkImage img, VkImageLayout layout, const VkClearDepthStencilValue *ds,
                                               uint32_t n, const VkImageSubresourceRange *r) {
  wbuf *b = rec(commandBuffer, CMD_CLEAR_DEPTH_STENCIL_IMAGE);
  wb_u64(b, ID(img));
  wb_u32(b, layout);
  VkClearValue v;
  memset(&v, 0, sizeof v);
  v.depthStencil = *ds;
  wb_raw(b, &v, sizeof v);
  wb_blob(b, r, n * sizeof *r);
}
API void VKAPI_CALL wCmdClearAttachments(VkCommandBuffer commandBuffer, uint32_t na, const VkClearAttachment *a, uint32_t nr, const VkClearRect *r) {
  wbuf *b = rec(commandBuffer, CMD_CLEAR_ATTACHMENTS);
  wb_blob(b, a, na * sizeof *a);
  wb_blob(b, r, nr * sizeof *r);
}
API void VKAPI_CALL wCmdSetLineWidth(VkCommandBuffer commandBuffer, float w) { wb_f32(rec(commandBuffer, CMD_SET_LINE_WIDTH), w); }
API void VKAPI_CALL wCmdSetDepthBias(VkCommandBuffer commandBuffer, float c, float clamp, float slope) {
  wbuf *b = rec(commandBuffer, CMD_SET_DEPTH_BIAS);
  wb_f32(b, c);
  wb_f32(b, clamp);
  wb_f32(b, slope);
}
API void VKAPI_CALL wCmdSetBlendConstants(VkCommandBuffer commandBuffer, const float k[4]) { wb_raw(rec(commandBuffer, CMD_SET_BLEND_CONSTANTS), k, 16); }
API void VKAPI_CALL wCmdSetDepthBounds(VkCommandBuffer commandBuffer, float lo, float hi) {
  wbuf *b = rec(commandBuffer, CMD_SET_DEPTH_BOUNDS);
  wb_f32(b, lo);
  wb_f32(b, hi);
}
static void stencil(VkCommandBuffer commandBuffer, uint32_t kind, VkStencilFaceFlags face, uint32_t v) {
  wbuf *b = rec(commandBuffer, CMD_SET_STENCIL);
  wb_u32(b, kind);
  wb_u32(b, face);
  wb_u32(b, v);
}
API void VKAPI_CALL wCmdSetStencilCompareMask(VkCommandBuffer commandBuffer, VkStencilFaceFlags face, uint32_t v) { stencil(commandBuffer, 0, face, v); }
API void VKAPI_CALL wCmdSetStencilWriteMask(VkCommandBuffer commandBuffer, VkStencilFaceFlags face, uint32_t v) { stencil(commandBuffer, 1, face, v); }
API void VKAPI_CALL wCmdSetStencilReference(VkCommandBuffer commandBuffer, VkStencilFaceFlags face, uint32_t v) { stencil(commandBuffer, 2, face, v); }
API void VKAPI_CALL wCmdExecuteCommands(VkCommandBuffer commandBuffer, uint32_t n, const VkCommandBuffer *cbs) { wb_blob(rec(commandBuffer, CMD_EXECUTE_COMMANDS), cbs, n * 8); }
API void VKAPI_CALL wCmdSetEvent(VkCommandBuffer commandBuffer, VkEvent e, VkPipelineStageFlags st) {
  wbuf *b = rec(commandBuffer, CMD_SET_EVENT);
  wb_u64(b, ID(e));
  wb_u32(b, st);
}
API void VKAPI_CALL wCmdResetEvent(VkCommandBuffer commandBuffer, VkEvent e, VkPipelineStageFlags st) {
  wbuf *b = rec(commandBuffer, CMD_RESET_EVENT);
  wb_u64(b, ID(e));
  wb_u32(b, st);
}
API void VKAPI_CALL wCmdWaitEvents(VkCommandBuffer commandBuffer, uint32_t ne, const VkEvent *e, VkPipelineStageFlags src, VkPipelineStageFlags dst,
                                   uint32_t nm, const VkMemoryBarrier *m, uint32_t nb, const VkBufferMemoryBarrier *bb, uint32_t ni, const VkImageMemoryBarrier *ib) {
  wbuf *b = rec(commandBuffer, CMD_WAIT_EVENTS);
  wb_blob(b, e, ne * 8);
  wb_u32(b, src);
  wb_u32(b, dst);
  put_barriers(b, nm, m, nb, bb, ni, ib);
}
/* Queries aren't forwarded yet (see wCreateQueryPool). */
API void VKAPI_CALL wCmdBeginQuery(VkCommandBuffer commandBuffer, VkQueryPool q, uint32_t i, VkQueryControlFlags f) { (void)commandBuffer; (void)q; (void)i; (void)f; }
API void VKAPI_CALL wCmdEndQuery(VkCommandBuffer commandBuffer, VkQueryPool q, uint32_t i) { (void)commandBuffer; (void)q; (void)i; }
API void VKAPI_CALL wCmdResetQueryPool(VkCommandBuffer commandBuffer, VkQueryPool q, uint32_t first, uint32_t n) { (void)commandBuffer; (void)q; (void)first; (void)n; }
API void VKAPI_CALL wCmdWriteTimestamp(VkCommandBuffer commandBuffer, VkPipelineStageFlagBits st, VkQueryPool q, uint32_t i) { (void)commandBuffer; (void)st; (void)q; (void)i; }
API void VKAPI_CALL wCmdCopyQueryPoolResults(VkCommandBuffer commandBuffer, VkQueryPool q, uint32_t first, uint32_t n, VkBuffer dst, VkDeviceSize off,
                                             VkDeviceSize stride, VkQueryResultFlags flags) {
  (void)commandBuffer; (void)q; (void)first; (void)n; (void)dst; (void)off; (void)stride; (void)flags;
}

/* ---------------- Swapchains: the pictures are made on the node and shown in the window here ---------------- */

API VkResult VKAPI_CALL wCreateSwapchainKHR(VkDevice device, const VkSwapchainCreateInfoKHR *ci, const VkAllocationCallbacks *a, VkSwapchainKHR *p) {
  (void)a;
  w_device *d = DEV;
  w_swapchain *s = (w_swapchain *)calloc(1, sizeof *s);
  s->dev = d;
  s->hwnd = hwnd_of(ci->surface);
  if (!s->hwnd) { free(s); return VK_ERROR_SURFACE_LOST_KHR; }
  s->count = ci->minImageCount < 2 ? 2 : ci->minImageCount > 8 ? 8 : ci->minImageCount;
  s->w = ci->imageExtent.width;
  s->h = ci->imageExtent.height;
  get_queue(d, d->family0, 0); /* the server presents on this queue: make sure it knows it */
  wbuf *b = begin(OP_CREATE_SWAPCHAIN);
  wb_u64(b, ID(d));
  wb_u64(b, ID(s));
  wb_u32(b, s->count);
  for (uint32_t i = 0; i < s->count; i++) { s->img[i] = new_id(); wb_u64(b, s->img[i]); }
  wb_u32(b, ci->imageFormat);
  wb_u32(b, s->w);
  wb_u32(b, s->h);
  wb_u32(b, ci->imageUsage);
  wb_u32(b, d->family0);
  rbuf r;
  VkResult res = call(&r) ? (VkResult)rb_u32(&r) : VK_ERROR_DEVICE_LOST;
  done();
  if (res != VK_SUCCESS) { free(s); return res; }
  s->since = (double)GetTickCount64();
  wlog("swapchain %ux%u, %u images", s->w, s->h, s->count);
  *p = (VkSwapchainKHR)s;
  return VK_SUCCESS;
}
API void VKAPI_CALL wDestroySwapchainKHR(VkDevice device, VkSwapchainKHR swapchain, const VkAllocationCallbacks *a) {
  (void)device; (void)a;
  w_swapchain *s = (w_swapchain *)swapchain;
  if (!s) return;
  wbuf *b = begin(OP_DESTROY_SWAPCHAIN);
  wb_u64(b, ID(s));
  post();
  free(s);
}
API VkResult VKAPI_CALL wGetSwapchainImagesKHR(VkDevice device, VkSwapchainKHR swapchain, uint32_t *count, VkImage *images) {
  (void)device;
  w_swapchain *s = (w_swapchain *)swapchain;
  return fill(s->img, s->count, 8, count, images);
}
API VkResult VKAPI_CALL wAcquireNextImageKHR(VkDevice device, VkSwapchainKHR swapchain, uint64_t timeout, VkSemaphore sem, VkFence fence, uint32_t *index) {
  (void)timeout;
  w_swapchain *s = (w_swapchain *)swapchain;
  /* Presenting copies the picture out before it returns, so every image is free: take them in turn. */
  *index = s->next;
  s->next = (s->next + 1) % s->count;
  w_queue *q = get_queue(DEV, DEV->family0, 0);
  wbuf *b = begin(OP_SIGNAL);
  wb_u64(b, ID(q));
  wb_u64(b, ID(sem));
  wb_u64(b, ID(fence));
  post();
  RECT rc;
  if (GetClientRect(s->hwnd, &rc) && rc.right > 0 && rc.bottom > 0 && ((uint32_t)rc.right != s->w || (uint32_t)rc.bottom != s->h)) return VK_SUBOPTIMAL_KHR;
  return dead ? VK_ERROR_DEVICE_LOST : VK_SUCCESS;
}

static void show(HWND hwnd, const void *pixels, uint32_t w, uint32_t h) {
  HDC dc = GetDC(hwnd);
  if (!dc) return;
  RECT rc;
  GetClientRect(hwnd, &rc);
  BITMAPINFO bi;
  memset(&bi, 0, sizeof bi);
  bi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  bi.bmiHeader.biWidth = (LONG)w;
  bi.bmiHeader.biHeight = -(LONG)h; /* top-down rows */
  bi.bmiHeader.biPlanes = 1;
  bi.bmiHeader.biBitCount = 32;
  bi.bmiHeader.biCompression = BI_RGB;
  if ((uint32_t)rc.right == w && (uint32_t)rc.bottom == h) SetDIBitsToDevice(dc, 0, 0, w, h, 0, 0, 0, h, pixels, &bi, DIB_RGB_COLORS);
  else {
    SetStretchBltMode(dc, COLORONCOLOR);
    StretchDIBits(dc, 0, 0, rc.right, rc.bottom, 0, 0, w, h, pixels, &bi, DIB_RGB_COLORS, SRCCOPY);
  }
  ReleaseDC(hwnd, dc);
}

API VkResult VKAPI_CALL wQueuePresentKHR(VkQueue queue, const VkPresentInfoKHR *pi) {
  (void)queue;
  VkResult worst = VK_SUCCESS;
  for (uint32_t i = 0; i < pi->swapchainCount; i++) {
    w_swapchain *s = (w_swapchain *)pi->pSwapchains[i];
    wbuf *b = begin(OP_PRESENT);
    wb_u64(b, ID(s));
    wb_u32(b, pi->pImageIndices[i]);
    wb_blob(b, i == 0 ? pi->pWaitSemaphores : 0, i == 0 ? pi->waitSemaphoreCount * 8 : 0);
    rbuf r;
    VkResult res = VK_ERROR_DEVICE_LOST;
    if (call(&r)) {
      res = (VkResult)rb_u32(&r);
      uint32_t w = rb_u32(&r), h = rb_u32(&r), len;
      const void *pixels = rb_blob(&r, &len);
      if (res == VK_SUCCESS && pixels && len == (size_t)w * h * 4) show(s->hwnd, pixels, w, h);
      s->bytes += len;
    }
    done();
    if (++s->frames % 120 == 0) {
      double now = (double)GetTickCount64(), secs = (now - s->since) / 1000.0;
      wlog("presented %llu frames: %.1f fps, %.1f MB/s of pictures", (unsigned long long)s->frames, 120 / secs, s->bytes / secs / 1e6);
      s->since = now;
      s->bytes = 0;
    }
    if (pi->pResults) pi->pResults[i] = res;
    if (res < 0 && worst >= 0) worst = res;
  }
  return worst;
}

/* ---------------- Entry points ---------------- */

API PFN_vkVoidFunction VKAPI_CALL wGetDeviceProcAddr(VkDevice device, const char *name);
API PFN_vkVoidFunction VKAPI_CALL wGetInstanceProcAddr(VkInstance instance, const char *name);

#define FN(n) { "vk" #n, (PFN_vkVoidFunction)w##n }
#define ALIAS(n, f) { n, (PFN_vkVoidFunction)w##f }
static const struct { const char *name; PFN_vkVoidFunction fn; } table[] = {
  FN(GetInstanceProcAddr), FN(GetDeviceProcAddr), FN(CreateInstance), FN(DestroyInstance), FN(EnumerateInstanceExtensionProperties),
  FN(EnumeratePhysicalDevices), FN(GetPhysicalDeviceProperties), FN(GetPhysicalDeviceFeatures), FN(GetPhysicalDeviceMemoryProperties),
  FN(GetPhysicalDeviceQueueFamilyProperties), FN(GetPhysicalDeviceFormatProperties), FN(GetPhysicalDeviceImageFormatProperties),
  FN(GetPhysicalDeviceSparseImageFormatProperties), FN(GetPhysicalDeviceFeatures2), FN(GetPhysicalDeviceProperties2),
  FN(GetPhysicalDeviceMemoryProperties2), FN(GetPhysicalDeviceFormatProperties2), FN(GetPhysicalDeviceQueueFamilyProperties2),
  FN(GetPhysicalDeviceImageFormatProperties2), FN(GetPhysicalDeviceSparseImageFormatProperties2),
  ALIAS("vkGetPhysicalDeviceFeatures2KHR", GetPhysicalDeviceFeatures2), ALIAS("vkGetPhysicalDeviceProperties2KHR", GetPhysicalDeviceProperties2),
  ALIAS("vkGetPhysicalDeviceMemoryProperties2KHR", GetPhysicalDeviceMemoryProperties2),
  ALIAS("vkGetPhysicalDeviceFormatProperties2KHR", GetPhysicalDeviceFormatProperties2),
  ALIAS("vkGetPhysicalDeviceQueueFamilyProperties2KHR", GetPhysicalDeviceQueueFamilyProperties2),
  ALIAS("vkGetPhysicalDeviceImageFormatProperties2KHR", GetPhysicalDeviceImageFormatProperties2),
  ALIAS("vkGetPhysicalDeviceSparseImageFormatProperties2KHR", GetPhysicalDeviceSparseImageFormatProperties2),
  FN(EnumerateDeviceExtensionProperties), FN(EnumerateDeviceLayerProperties),
  FN(CreateWin32SurfaceKHR), FN(DestroySurfaceKHR), FN(GetPhysicalDeviceSurfaceSupportKHR), FN(GetPhysicalDeviceWin32PresentationSupportKHR),
  FN(GetPhysicalDeviceSurfaceCapabilitiesKHR), FN(GetPhysicalDeviceSurfaceFormatsKHR), FN(GetPhysicalDeviceSurfacePresentModesKHR),
  FN(CreateDevice), FN(DestroyDevice), FN(GetDeviceQueue), FN(QueueSubmit), FN(QueueWaitIdle), FN(DeviceWaitIdle), FN(QueueBindSparse),
  FN(AllocateMemory), FN(FreeMemory), FN(MapMemory), FN(UnmapMemory), FN(FlushMappedMemoryRanges), FN(InvalidateMappedMemoryRanges),
  FN(GetDeviceMemoryCommitment), FN(CreateBuffer), FN(DestroyBuffer), FN(GetBufferMemoryRequirements), FN(BindBufferMemory),
  FN(CreateImage), FN(DestroyImage), FN(GetImageMemoryRequirements), FN(GetImageSparseMemoryRequirements), FN(BindImageMemory),
  FN(GetImageSubresourceLayout), FN(CreateImageView), FN(DestroyImageView), FN(CreateBufferView), FN(DestroyBufferView),
  FN(CreateSampler), FN(DestroySampler), FN(CreateShaderModule), FN(DestroyShaderModule), FN(CreateDescriptorSetLayout),
  FN(DestroyDescriptorSetLayout), FN(CreatePipelineLayout), FN(DestroyPipelineLayout), FN(CreatePipelineCache), FN(DestroyPipelineCache),
  FN(GetPipelineCacheData), FN(MergePipelineCaches), FN(CreateComputePipelines), FN(CreateGraphicsPipelines), FN(DestroyPipeline),
  FN(CreateRenderPass), FN(DestroyRenderPass), FN(GetRenderAreaGranularity), FN(CreateFramebuffer), FN(DestroyFramebuffer),
  FN(CreateDescriptorPool), FN(DestroyDescriptorPool), FN(ResetDescriptorPool), FN(AllocateDescriptorSets), FN(FreeDescriptorSets),
  FN(UpdateDescriptorSets), FN(CreateFence), FN(DestroyFence), FN(ResetFences), FN(WaitForFences), FN(GetFenceStatus),
  FN(CreateSemaphore), FN(DestroySemaphore), FN(CreateEvent), FN(DestroyEvent), FN(GetEventStatus), FN(SetEvent), FN(ResetEvent),
  FN(CreateQueryPool), FN(DestroyQueryPool), FN(GetQueryPoolResults),
  FN(CreateCommandPool), FN(DestroyCommandPool), FN(ResetCommandPool), FN(AllocateCommandBuffers), FN(FreeCommandBuffers),
  FN(BeginCommandBuffer), FN(EndCommandBuffer), FN(ResetCommandBuffer),
  FN(CmdBindPipeline), FN(CmdBindDescriptorSets), FN(CmdDispatch), FN(CmdDispatchIndirect), FN(CmdPipelineBarrier), FN(CmdCopyBuffer),
  FN(CmdFillBuffer), FN(CmdUpdateBuffer), FN(CmdPushConstants), FN(CmdBeginRenderPass), FN(CmdEndRenderPass), FN(CmdNextSubpass),
  FN(CmdSetViewport), FN(CmdSetScissor), FN(CmdDraw), FN(CmdDrawIndexed), FN(CmdDrawIndirect), FN(CmdDrawIndexedIndirect),
  FN(CmdBindVertexBuffers), FN(CmdBindIndexBuffer), FN(CmdCopyBufferToImage), FN(CmdCopyImageToBuffer), FN(CmdCopyImage),
  FN(CmdResolveImage), FN(CmdBlitImage), FN(CmdClearColorImage), FN(CmdClearDepthStencilImage), FN(CmdClearAttachments),
  FN(CmdSetLineWidth), FN(CmdSetDepthBias), FN(CmdSetBlendConstants), FN(CmdSetDepthBounds), FN(CmdSetStencilCompareMask),
  FN(CmdSetStencilWriteMask), FN(CmdSetStencilReference), FN(CmdExecuteCommands), FN(CmdSetEvent), FN(CmdResetEvent), FN(CmdWaitEvents),
  FN(CmdBeginQuery), FN(CmdEndQuery), FN(CmdResetQueryPool), FN(CmdWriteTimestamp), FN(CmdCopyQueryPoolResults),
  FN(CreateSwapchainKHR), FN(DestroySwapchainKHR), FN(GetSwapchainImagesKHR), FN(AcquireNextImageKHR), FN(QueuePresentKHR),
};

static PFN_vkVoidFunction lookup(const char *name, const char *who) {
  if (!name) return 0;
  const char *lookups = getenv("WLINK_GPU_LOG_LOOKUPS");
  if (lookups && lookups[0] == '2') wlog("%s(%s)", who, name);
  for (size_t i = 0; i < sizeof table / sizeof table[0]; i++) if (!strcmp(table[i].name, name)) return table[i].fn;
  if (getenv("WLINK_GPU_LOG_LOOKUPS")) wlog("%s: %s isn't offered", who, name);
  return 0;
}
API PFN_vkVoidFunction VKAPI_CALL wGetInstanceProcAddr(VkInstance instance, const char *name) { (void)instance; return lookup(name, "vkGetInstanceProcAddr"); }
API PFN_vkVoidFunction VKAPI_CALL wGetDeviceProcAddr(VkDevice device, const char *name) { (void)device; return lookup(name, "vkGetDeviceProcAddr"); }

/* The three exports the loader looks for (see wlink_vk.def). */
VKAPI_ATTR VkResult VKAPI_CALL vk_icdNegotiateLoaderICDInterfaceVersion(uint32_t *version) {
  if (*version > 5) *version = 5;
  return VK_SUCCESS;
}
VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vk_icdGetInstanceProcAddr(VkInstance instance, const char *name) { return wGetInstanceProcAddr(instance, name); }
VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vk_icdGetPhysicalDeviceProcAddr(VkInstance instance, const char *name) {
  (void)instance;
  const char *lookups = getenv("WLINK_GPU_LOG_LOOKUPS");
  if (lookups && lookups[0] == '2') wlog("vk_icdGetPhysicalDeviceProcAddr(%s)", name);
  for (size_t i = 0; i < sizeof table / sizeof table[0]; i++) if (!strcmp(table[i].name, name)) return table[i].fn;
  return 0;
}
