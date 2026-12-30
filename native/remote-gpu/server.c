/*
 * W-Link Remote GPU server (wlink-gpu-server.exe): runs on the node, listens on 127.0.0.1 only (the client reaches it
 * through W-Link's pinned, encrypted port forward), and replays the Vulkan calls of the client's driver on this PC's
 * real GPU. One thread per connection; everything a connection made goes away when it closes.
 *
 *   wlink-gpu-server.exe [port] [--verbose]       (default 47950; --verbose: log messages that take 2 ms or more)
 */
#define WIN32_LEAN_AND_MEAN
#define VK_USE_PLATFORM_WIN32_KHR
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <stdarg.h>
#include <stdio.h>
#include <vulkan/vulkan.h>
#include "protocol.h"

#pragma comment(lib, "ws2_32.lib")

/* ---------------- ID map: client IDs to real handles ---------------- */

typedef struct { uint64_t key, val; } slot;
typedef struct { slot *s; size_t cap, n; } idmap;

static size_t hash64(uint64_t k) { k ^= k >> 33; k *= 0xff51afd7ed558ccdULL; k ^= k >> 33; return (size_t)k; }

static void idmap_put(idmap *m, uint64_t key, uint64_t val) {
  if (!key) return;
  if ((m->n + 1) * 2 > m->cap) {
    idmap old = *m;
    m->cap = old.cap ? old.cap * 2 : 1024;
    m->s = (slot *)calloc(m->cap, sizeof(slot));
    m->n = 0;
    for (size_t i = 0; i < old.cap; i++) if (old.s[i].key && old.s[i].key != ~0ULL) idmap_put(m, old.s[i].key, old.s[i].val);
    free(old.s);
  }
  size_t i = hash64(key) & (m->cap - 1);
  while (m->s[i].key && m->s[i].key != ~0ULL && m->s[i].key != key) i = (i + 1) & (m->cap - 1);
  if (m->s[i].key != key) m->n++;
  m->s[i].key = key;
  m->s[i].val = val;
}
static uint64_t idmap_get(idmap *m, uint64_t key) {
  if (!key || !m->cap) return 0;
  size_t i = hash64(key) & (m->cap - 1);
  while (m->s[i].key) {
    if (m->s[i].key == key) return m->s[i].val;
    i = (i + 1) & (m->cap - 1);
  }
  return 0;
}
static void idmap_del(idmap *m, uint64_t key) {
  if (!key || !m->cap) return;
  size_t i = hash64(key) & (m->cap - 1);
  while (m->s[i].key) {
    if (m->s[i].key == key) { m->s[i].key = ~0ULL; return; }
    i = (i + 1) & (m->cap - 1);
  }
}

/* ---------------- Connection state ---------------- */

typedef struct mem {
  uint64_t id;
  VkDevice dev;
  VkDeviceMemory m;
  VkDeviceSize size, atom;
  uint8_t *map;   /* the whole allocation, mapped once (host-visible memory only) */
  uint8_t *snap;  /* what the client last saw: only changed pages travel */
  int coherent, host;
  uint32_t type, cached; /* the type asked for; a host-cached type to use instead (UINT32_MAX: none) */
  struct mem *next;
} mem;

typedef struct swapchain {
  uint64_t id;
  VkDevice dev;
  uint32_t count, w, h;
  VkImage img[8];
  VkDeviceMemory imem[8];
  VkBuffer rb;
  VkDeviceMemory rbm;
  uint8_t *rbmap;
  VkCommandPool pool;
  VkCommandBuffer cb;
  VkFence fence;
  VkQueue queue;
  struct swapchain *next;
} swapchain;

typedef struct {
  SOCKET s;
  idmap ids;
  mem *mems;
  swapchain *swaps;
  VkInstance instances[16];
  int ninstances;
  VkDevice devices[16];
  VkPhysicalDevice device_phys[16];
  int ndevices;
  wbuf out;
  int verbose;
} conn;

#define R(T, id) ((T)(uintptr_t)idmap_get(&c->ids, (id)))
#define PUT(id, h) idmap_put(&c->ids, (id), (uint64_t)(uintptr_t)(h))

static int verbose;
static void logf_(const char *fmt, ...) {
  va_list a;
  va_start(a, fmt);
  vfprintf(stderr, fmt, a);
  va_end(a);
  fputc('\n', stderr);
  fflush(stderr);
}
#define CHECK(call) do { VkResult r__ = (call); if (r__ != VK_SUCCESS) logf_("%s failed: %d", #call, r__); } while (0)

static mem *find_mem(conn *c, uint64_t id) { for (mem *m = c->mems; m; m = m->next) if (m->id == id) return m; return 0; }

static uint32_t find_type(VkPhysicalDevice pd, uint32_t bits, VkMemoryPropertyFlags want) {
  VkPhysicalDeviceMemoryProperties mp;
  vkGetPhysicalDeviceMemoryProperties(pd, &mp);
  for (uint32_t i = 0; i < mp.memoryTypeCount; i++)
    if ((bits & (1u << i)) && (mp.memoryTypes[i].propertyFlags & want) == want) return i;
  return UINT32_MAX;
}

/* The physical device of each device, for memory type lookups. */
static VkPhysicalDevice phys_of(conn *c, VkDevice d) {
  for (int i = 0; i < c->ndevices; i++) if (c->devices[i] == d) return c->device_phys[i];
  return VK_NULL_HANDLE;
}

/* Host-visible memory is made when first bound (or touched), so it can live in a host-cached type when the resource
 * allows: finding what the GPU changed means reading it, and reading write-combined memory is ~100x slower. */
static VkResult ensure_alloc(conn *c, mem *m, uint32_t bits) {
  if (m->m) return VK_SUCCESS;
  uint32_t type = m->cached != UINT32_MAX && (bits & (1u << m->cached)) ? m->cached : m->type;
  VkMemoryAllocateInfo info = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, 0, m->size, type };
  VkResult r = vkAllocateMemory(m->dev, &info, 0, &m->m);
  if (r != VK_SUCCESS) { logf_("vkAllocateMemory(%llu bytes) failed: %d", (unsigned long long)m->size, r); m->m = VK_NULL_HANDLE; return r; }
  if (type == m->cached) m->coherent = 1;
  PUT(m->id, m->m);
  if (m->host) {
    if (vkMapMemory(m->dev, m->m, 0, VK_WHOLE_SIZE, 0, (void **)&m->map) == VK_SUCCESS)
      m->snap = (uint8_t *)calloc(1, (size_t)m->size); /* zeros, like the client's fresh copy */
    else m->map = 0;
  }
  return VK_SUCCESS;
}

/* ---------------- Socket helpers ---------------- */

static int recv_all(SOCKET s, void *buf, size_t len) {
  uint8_t *p = (uint8_t *)buf;
  while (len) {
    int n = recv(s, (char *)p, (int)(len > (1 << 30) ? (1 << 30) : len), 0);
    if (n <= 0) return 0;
    p += n;
    len -= (size_t)n;
  }
  return 1;
}
static int send_all(SOCKET s, const void *buf, size_t len) {
  const uint8_t *p = (const uint8_t *)buf;
  while (len) {
    int n = send(s, (const char *)p, (int)(len > (1 << 30) ? (1 << 30) : len), 0);
    if (n <= 0) return 0;
    p += n;
    len -= (size_t)n;
  }
  return 1;
}

/* ---------------- Shader stages and other shared readers ---------------- */

typedef struct {
  VkPipelineShaderStageCreateInfo stage;
  VkSpecializationInfo spec;
} stage_in;

static void read_stage(conn *c, rbuf *b, stage_in *out) {
  memset(out, 0, sizeof *out);
  out->stage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
  out->stage.flags = rb_u32(b);
  out->stage.stage = (VkShaderStageFlagBits)rb_u32(b);
  out->stage.module = R(VkShaderModule, rb_u64(b));
  out->stage.pName = rb_str(b);
  uint32_t entries_len, data_len;
  const void *entries = rb_blob(b, &entries_len);
  const void *data = rb_blob(b, &data_len);
  if (entries_len || data_len) {
    out->spec.mapEntryCount = entries_len / sizeof(VkSpecializationMapEntry);
    out->spec.pMapEntries = (const VkSpecializationMapEntry *)entries;
    out->spec.dataSize = data_len;
    out->spec.pData = data;
    out->stage.pSpecializationInfo = &out->spec;
  }
}

/* A memory/buffer/image barrier set (also used by vkCmdWaitEvents). */
typedef struct {
  uint32_t nm, nb, ni;
  const VkMemoryBarrier *m;
  VkBufferMemoryBarrier *bb;
  VkImageMemoryBarrier *ib;
} barriers;

static void read_barriers(conn *c, rbuf *b, barriers *out) {
  uint32_t len;
  out->m = (const VkMemoryBarrier *)rb_blob(b, &len);
  out->nm = len / sizeof(VkMemoryBarrier);
  out->nb = rb_count(b, sizeof(VkBufferMemoryBarrier), 1u << 20);
  out->bb = (VkBufferMemoryBarrier *)malloc(sizeof(VkBufferMemoryBarrier) * (out->nb + 1));
  for (uint32_t i = 0; i < out->nb; i++) {
    rb_into(b, &out->bb[i], sizeof(VkBufferMemoryBarrier));
    out->bb[i].pNext = 0;
    out->bb[i].buffer = R(VkBuffer, (uint64_t)(uintptr_t)out->bb[i].buffer);
  }
  out->ni = rb_count(b, sizeof(VkImageMemoryBarrier), 1u << 20);
  out->ib = (VkImageMemoryBarrier *)malloc(sizeof(VkImageMemoryBarrier) * (out->ni + 1));
  for (uint32_t i = 0; i < out->ni; i++) {
    rb_into(b, &out->ib[i], sizeof(VkImageMemoryBarrier));
    out->ib[i].pNext = 0;
    out->ib[i].image = R(VkImage, (uint64_t)(uintptr_t)out->ib[i].image);
  }
}
static void free_barriers(barriers *x) { free(x->bb); free(x->ib); }

/* Reads a blob of IDs and returns them as real handles (caller frees). */
static uint64_t *read_handles(conn *c, rbuf *b, uint32_t *count) {
  uint32_t len;
  const uint64_t *ids = (const uint64_t *)rb_blob(b, &len);
  uint32_t n = len / 8;
  uint64_t *out = (uint64_t *)malloc(8 * (n + 1));
  for (uint32_t i = 0; i < n; i++) out[i] = idmap_get(&c->ids, ids[i]);
  if (count) *count = n;
  return out;
}

/* ---------------- Command replay ---------------- */

static void replay(conn *c, VkCommandBuffer cb, rbuf *b) {
  while (b->at < b->n && !b->bad) {
    uint32_t op = rb_u32(b);
    uint32_t len;
    switch (op) {
      case CMD_BIND_PIPELINE: {
        VkPipelineBindPoint bp = (VkPipelineBindPoint)rb_u32(b);
        vkCmdBindPipeline(cb, bp, R(VkPipeline, rb_u64(b)));
        break;
      }
      case CMD_BIND_DESCRIPTOR_SETS: {
        VkPipelineBindPoint bp = (VkPipelineBindPoint)rb_u32(b);
        VkPipelineLayout layout = R(VkPipelineLayout, rb_u64(b));
        uint32_t first = rb_u32(b), n;
        uint64_t *sets = read_handles(c, b, &n);
        const uint32_t *dyn = (const uint32_t *)rb_blob(b, &len);
        if (b->bad) { free(sets); break; }
        vkCmdBindDescriptorSets(cb, bp, layout, first, n, (VkDescriptorSet *)sets, len / 4, dyn);
        free(sets);
        break;
      }
      case CMD_DISPATCH: { uint32_t x = rb_u32(b), y = rb_u32(b), z = rb_u32(b); vkCmdDispatch(cb, x, y, z); break; }
      case CMD_DISPATCH_BASE: {
        uint32_t bx = rb_u32(b), by = rb_u32(b), bz = rb_u32(b), x = rb_u32(b), y = rb_u32(b), z = rb_u32(b);
        vkCmdDispatchBase(cb, bx, by, bz, x, y, z);
        break;
      }
      case CMD_DISPATCH_INDIRECT: { VkBuffer buf = R(VkBuffer, rb_u64(b)); vkCmdDispatchIndirect(cb, buf, rb_u64(b)); break; }
      case CMD_PIPELINE_BARRIER: {
        VkPipelineStageFlags src = rb_u32(b), dst = rb_u32(b);
        VkDependencyFlags deps = rb_u32(b);
        barriers x;
        read_barriers(c, b, &x);
        vkCmdPipelineBarrier(cb, src, dst, deps, x.nm, x.m, x.nb, x.bb, x.ni, x.ib);
        free_barriers(&x);
        break;
      }
      case CMD_COPY_BUFFER: {
        VkBuffer src = R(VkBuffer, rb_u64(b)), dst = R(VkBuffer, rb_u64(b));
        const VkBufferCopy *r = (const VkBufferCopy *)rb_blob(b, &len);
        vkCmdCopyBuffer(cb, src, dst, len / sizeof(VkBufferCopy), r);
        break;
      }
      case CMD_FILL_BUFFER: {
        VkBuffer buf = R(VkBuffer, rb_u64(b));
        VkDeviceSize off = rb_u64(b), size = rb_u64(b);
        vkCmdFillBuffer(cb, buf, off, size, rb_u32(b));
        break;
      }
      case CMD_UPDATE_BUFFER: {
        VkBuffer buf = R(VkBuffer, rb_u64(b));
        VkDeviceSize off = rb_u64(b);
        const void *data = rb_blob(b, &len);
        vkCmdUpdateBuffer(cb, buf, off, len, data);
        break;
      }
      case CMD_PUSH_CONSTANTS: {
        VkPipelineLayout layout = R(VkPipelineLayout, rb_u64(b));
        VkShaderStageFlags stages = rb_u32(b);
        uint32_t off = rb_u32(b);
        const void *data = rb_blob(b, &len);
        vkCmdPushConstants(cb, layout, stages, off, len, data);
        break;
      }
      case CMD_BEGIN_RENDER_PASS: {
        VkRenderPassBeginInfo info = { VK_STRUCTURE_TYPE_RENDER_PASS_BEGIN_INFO };
        info.renderPass = R(VkRenderPass, rb_u64(b));
        info.framebuffer = R(VkFramebuffer, rb_u64(b));
        rb_into(b, &info.renderArea, sizeof info.renderArea);
        info.pClearValues = (const VkClearValue *)rb_blob(b, &len);
        info.clearValueCount = len / sizeof(VkClearValue);
        vkCmdBeginRenderPass(cb, &info, (VkSubpassContents)rb_u32(b));
        break;
      }
      case CMD_END_RENDER_PASS: vkCmdEndRenderPass(cb); break;
      case CMD_NEXT_SUBPASS: vkCmdNextSubpass(cb, (VkSubpassContents)rb_u32(b)); break;
      case CMD_SET_VIEWPORT: {
        uint32_t first = rb_u32(b);
        const VkViewport *v = (const VkViewport *)rb_blob(b, &len);
        vkCmdSetViewport(cb, first, len / sizeof(VkViewport), v);
        break;
      }
      case CMD_SET_SCISSOR: {
        uint32_t first = rb_u32(b);
        const VkRect2D *v = (const VkRect2D *)rb_blob(b, &len);
        vkCmdSetScissor(cb, first, len / sizeof(VkRect2D), v);
        break;
      }
      case CMD_DRAW: { uint32_t a = rb_u32(b), i = rb_u32(b), fv = rb_u32(b), fi = rb_u32(b); vkCmdDraw(cb, a, i, fv, fi); break; }
      case CMD_DRAW_INDEXED: {
        uint32_t ic = rb_u32(b), inst = rb_u32(b), fi = rb_u32(b);
        int32_t vo = (int32_t)rb_u32(b);
        vkCmdDrawIndexed(cb, ic, inst, fi, vo, rb_u32(b));
        break;
      }
      case CMD_DRAW_INDIRECT: case CMD_DRAW_INDEXED_INDIRECT: {
        VkBuffer buf = R(VkBuffer, rb_u64(b));
        VkDeviceSize off = rb_u64(b);
        uint32_t count = rb_u32(b), stride = rb_u32(b);
        if (op == CMD_DRAW_INDIRECT) vkCmdDrawIndirect(cb, buf, off, count, stride);
        else vkCmdDrawIndexedIndirect(cb, buf, off, count, stride);
        break;
      }
      case CMD_BIND_VERTEX_BUFFERS: {
        uint32_t first = rb_u32(b), n;
        uint64_t *bufs = read_handles(c, b, &n);
        const VkDeviceSize *offs = (const VkDeviceSize *)rb_blob(b, &len);
        if (len / 8 < n) { b->bad = 1; free(bufs); break; }
        vkCmdBindVertexBuffers(cb, first, n, (VkBuffer *)bufs, offs);
        free(bufs);
        break;
      }
      case CMD_BIND_INDEX_BUFFER: {
        VkBuffer buf = R(VkBuffer, rb_u64(b));
        VkDeviceSize off = rb_u64(b);
        vkCmdBindIndexBuffer(cb, buf, off, (VkIndexType)rb_u32(b));
        break;
      }
      case CMD_COPY_BUFFER_TO_IMAGE: {
        VkBuffer buf = R(VkBuffer, rb_u64(b));
        VkImage img = R(VkImage, rb_u64(b));
        VkImageLayout layout = (VkImageLayout)rb_u32(b);
        const VkBufferImageCopy *r = (const VkBufferImageCopy *)rb_blob(b, &len);
        vkCmdCopyBufferToImage(cb, buf, img, layout, len / sizeof(VkBufferImageCopy), r);
        break;
      }
      case CMD_COPY_IMAGE_TO_BUFFER: {
        VkImage img = R(VkImage, rb_u64(b));
        VkImageLayout layout = (VkImageLayout)rb_u32(b);
        VkBuffer buf = R(VkBuffer, rb_u64(b));
        const VkBufferImageCopy *r = (const VkBufferImageCopy *)rb_blob(b, &len);
        vkCmdCopyImageToBuffer(cb, img, layout, buf, len / sizeof(VkBufferImageCopy), r);
        break;
      }
      case CMD_COPY_IMAGE: case CMD_RESOLVE_IMAGE: case CMD_BLIT_IMAGE: {
        VkImage src = R(VkImage, rb_u64(b));
        VkImageLayout sl = (VkImageLayout)rb_u32(b);
        VkImage dst = R(VkImage, rb_u64(b));
        VkImageLayout dl = (VkImageLayout)rb_u32(b);
        const void *r = rb_blob(b, &len);
        if (op == CMD_COPY_IMAGE) vkCmdCopyImage(cb, src, sl, dst, dl, len / sizeof(VkImageCopy), (const VkImageCopy *)r);
        else if (op == CMD_RESOLVE_IMAGE) vkCmdResolveImage(cb, src, sl, dst, dl, len / sizeof(VkImageResolve), (const VkImageResolve *)r);
        else vkCmdBlitImage(cb, src, sl, dst, dl, len / sizeof(VkImageBlit), (const VkImageBlit *)r, (VkFilter)rb_u32(b));
        break;
      }
      case CMD_CLEAR_COLOR_IMAGE: case CMD_CLEAR_DEPTH_STENCIL_IMAGE: {
        VkImage img = R(VkImage, rb_u64(b));
        VkImageLayout layout = (VkImageLayout)rb_u32(b);
        VkClearValue value;
        rb_into(b, &value, sizeof value);
        const VkImageSubresourceRange *r = (const VkImageSubresourceRange *)rb_blob(b, &len);
        if (op == CMD_CLEAR_COLOR_IMAGE) vkCmdClearColorImage(cb, img, layout, &value.color, len / sizeof *r, r);
        else vkCmdClearDepthStencilImage(cb, img, layout, &value.depthStencil, len / sizeof *r, r);
        break;
      }
      case CMD_CLEAR_ATTACHMENTS: {
        uint32_t len2;
        const VkClearAttachment *a = (const VkClearAttachment *)rb_blob(b, &len);
        const VkClearRect *r = (const VkClearRect *)rb_blob(b, &len2);
        vkCmdClearAttachments(cb, len / sizeof *a, a, len2 / sizeof *r, r);
        break;
      }
      case CMD_SET_LINE_WIDTH: vkCmdSetLineWidth(cb, rb_f32(b)); break;
      case CMD_SET_DEPTH_BIAS: { float a = rb_f32(b), cl = rb_f32(b), s = rb_f32(b); vkCmdSetDepthBias(cb, a, cl, s); break; }
      case CMD_SET_BLEND_CONSTANTS: { float k[4]; rb_into(b, k, sizeof k); vkCmdSetBlendConstants(cb, k); break; }
      case CMD_SET_DEPTH_BOUNDS: { float lo = rb_f32(b), hi = rb_f32(b); vkCmdSetDepthBounds(cb, lo, hi); break; }
      case CMD_SET_STENCIL: {
        uint32_t kind = rb_u32(b), face = rb_u32(b), value = rb_u32(b);
        if (kind == 0) vkCmdSetStencilCompareMask(cb, face, value);
        else if (kind == 1) vkCmdSetStencilWriteMask(cb, face, value);
        else vkCmdSetStencilReference(cb, face, value);
        break;
      }
      case CMD_EXECUTE_COMMANDS: {
        uint32_t n;
        uint64_t *cbs = read_handles(c, b, &n);
        vkCmdExecuteCommands(cb, n, (VkCommandBuffer *)cbs);
        free(cbs);
        break;
      }
      case CMD_SET_EVENT: case CMD_RESET_EVENT: {
        VkEvent e = R(VkEvent, rb_u64(b));
        VkPipelineStageFlags st = rb_u32(b);
        if (op == CMD_SET_EVENT) vkCmdSetEvent(cb, e, st); else vkCmdResetEvent(cb, e, st);
        break;
      }
      case CMD_WAIT_EVENTS: {
        uint32_t n;
        uint64_t *events = read_handles(c, b, &n);
        VkPipelineStageFlags src = rb_u32(b), dst = rb_u32(b);
        barriers x;
        read_barriers(c, b, &x);
        vkCmdWaitEvents(cb, n, (VkEvent *)events, src, dst, x.nm, x.m, x.nb, x.bb, x.ni, x.ib);
        free_barriers(&x);
        free(events);
        break;
      }
      default:
        logf_("unknown recorded command %u", op);
        b->bad = 1;
        break;
    }
  }
}

/* ---------------- Memory pages ---------------- */

/* Pages of [offset, offset+size) whose bytes differ from what the client last saw: sent, and remembered. */
static void diff_pages(conn *c, mem *m, VkDeviceSize offset, VkDeviceSize size, wbuf *out) {
  if (!m->map || !m->snap || offset >= m->size) { wb_u32(out, 0); return; }
  if (size > m->size - offset) size = m->size - offset;
  if (!m->coherent) {
    VkMappedMemoryRange range = { VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, 0, m->m, 0, VK_WHOLE_SIZE };
    vkInvalidateMappedMemoryRanges(m->dev, 1, &range);
  }
  size_t count_at = out->n;
  wb_u32(out, 0);
  uint32_t count = 0;
  VkDeviceSize start = offset - offset % WLGPU_PAGE;
  for (VkDeviceSize at = start; at < offset + size; at += WLGPU_PAGE) {
    VkDeviceSize len = WLGPU_PAGE;
    if (at + len > m->size) len = m->size - at;
    if (memcmp(m->map + at, m->snap + at, (size_t)len)) {
      memcpy(m->snap + at, m->map + at, (size_t)len);
      wb_u64(out, at);
      wb_blob(out, m->map + at, (size_t)len);
      count++;
    }
  }
  memcpy(out->p + count_at, &count, 4);
}

/* ---------------- Messages ---------------- */

static VkResult create_device(conn *c, rbuf *b) {
  VkPhysicalDevice pd = R(VkPhysicalDevice, rb_u64(b));
  uint64_t id = rb_u64(b);
  uint32_t nq = rb_count(b, 12, 32);
  VkDeviceQueueCreateInfo q[32] = { 0 };
  for (uint32_t i = 0; i < nq; i++) {
    q[i].sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO;
    q[i].flags = rb_u32(b);
    q[i].queueFamilyIndex = rb_u32(b);
    uint32_t len;
    q[i].pQueuePriorities = (const float *)rb_blob(b, &len);
    q[i].queueCount = len / 4;
  }
  uint32_t next = rb_count(b, 4, 64);
  const char *exts[64];
  for (uint32_t i = 0; i < next; i++) exts[i] = rb_str(b);
  uint32_t has_features = rb_u32(b);
  VkPhysicalDeviceFeatures features;
  if (has_features) rb_into(b, &features, sizeof features);
  if (b->bad || !pd || c->ndevices >= 16) return VK_ERROR_INITIALIZATION_FAILED;
  VkDeviceCreateInfo info = { VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO };
  info.queueCreateInfoCount = nq;
  info.pQueueCreateInfos = q;
  info.enabledExtensionCount = next;
  info.ppEnabledExtensionNames = exts;
  info.pEnabledFeatures = has_features ? &features : 0;
  VkDevice dev;
  VkResult r = vkCreateDevice(pd, &info, 0, &dev);
  if (r == VK_SUCCESS) {
    PUT(id, dev);
    c->device_phys[c->ndevices] = pd;
    c->devices[c->ndevices++] = dev;
  }
  return r;
}

static VkResult create_graphics_pipelines(conn *c, rbuf *b, wbuf *reply) {
  VkDevice dev = R(VkDevice, rb_u64(b));
  VkPipelineCache cache = R(VkPipelineCache, rb_u64(b));
  uint32_t n = rb_count(b, 16, 1u << 16);
  VkResult result = VK_SUCCESS;
  if (!dev) { b->bad = 1; return VK_ERROR_INITIALIZATION_FAILED; }
  for (uint32_t p = 0; p < n; p++) {
    uint64_t id = rb_u64(b);
    VkGraphicsPipelineCreateInfo info = { VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO };
    info.flags = rb_u32(b);
    uint32_t nstages = rb_count(b, 16, 8);
    stage_in stages[8];
    VkPipelineShaderStageCreateInfo st[8];
    for (uint32_t i = 0; i < nstages; i++) {
      read_stage(c, b, &stages[i]);
      st[i] = stages[i].stage;
      if (stages[i].stage.pSpecializationInfo) st[i].pSpecializationInfo = &stages[i].spec;
    }
    info.stageCount = nstages;
    info.pStages = st;
    uint32_t len, len2;
    VkPipelineVertexInputStateCreateInfo vi = { VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO };
    if (rb_u32(b)) {
      vi.pVertexBindingDescriptions = (const VkVertexInputBindingDescription *)rb_blob(b, &len);
      vi.vertexBindingDescriptionCount = len / sizeof(VkVertexInputBindingDescription);
      vi.pVertexAttributeDescriptions = (const VkVertexInputAttributeDescription *)rb_blob(b, &len);
      vi.vertexAttributeDescriptionCount = len / sizeof(VkVertexInputAttributeDescription);
      info.pVertexInputState = &vi;
    }
    VkPipelineInputAssemblyStateCreateInfo ia;
    if (rb_u32(b)) { rb_into(b, &ia, sizeof ia); ia.pNext = 0; info.pInputAssemblyState = &ia; }
    VkPipelineTessellationStateCreateInfo ts;
    if (rb_u32(b)) { rb_into(b, &ts, sizeof ts); ts.pNext = 0; info.pTessellationState = &ts; }
    VkPipelineViewportStateCreateInfo vp = { VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO };
    if (rb_u32(b)) {
      vp.viewportCount = rb_u32(b);
      vp.pViewports = (const VkViewport *)rb_blob(b, &len);
      vp.scissorCount = rb_u32(b);
      vp.pScissors = (const VkRect2D *)rb_blob(b, &len2);
      /* The arrays may be left out (dynamic state), but never be shorter than their counts. */
      if ((len && len / sizeof(VkViewport) < vp.viewportCount) || (len2 && len2 / sizeof(VkRect2D) < vp.scissorCount)) b->bad = 1;
      info.pViewportState = &vp;
    }
    VkPipelineRasterizationStateCreateInfo rs;
    if (rb_u32(b)) { rb_into(b, &rs, sizeof rs); rs.pNext = 0; info.pRasterizationState = &rs; }
    VkPipelineMultisampleStateCreateInfo ms;
    if (rb_u32(b)) {
      rb_into(b, &ms, sizeof ms);
      ms.pNext = 0;
      ms.pSampleMask = (const VkSampleMask *)rb_blob(b, &len);
      if (len && len / 4 < ((uint32_t)ms.rasterizationSamples + 31) / 32) b->bad = 1;
      info.pMultisampleState = &ms;
    }
    VkPipelineDepthStencilStateCreateInfo ds;
    if (rb_u32(b)) { rb_into(b, &ds, sizeof ds); ds.pNext = 0; info.pDepthStencilState = &ds; }
    VkPipelineColorBlendStateCreateInfo cbs = { VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO };
    if (rb_u32(b)) {
      cbs.flags = rb_u32(b);
      cbs.logicOpEnable = rb_u32(b);
      cbs.logicOp = (VkLogicOp)rb_u32(b);
      rb_into(b, cbs.blendConstants, sizeof cbs.blendConstants);
      cbs.pAttachments = (const VkPipelineColorBlendAttachmentState *)rb_blob(b, &len);
      cbs.attachmentCount = len / sizeof(VkPipelineColorBlendAttachmentState);
      info.pColorBlendState = &cbs;
    }
    VkPipelineDynamicStateCreateInfo dy = { VK_STRUCTURE_TYPE_PIPELINE_DYNAMIC_STATE_CREATE_INFO };
    if (rb_u32(b)) {
      dy.pDynamicStates = (const VkDynamicState *)rb_blob(b, &len);
      dy.dynamicStateCount = len / sizeof(VkDynamicState);
      info.pDynamicState = &dy;
    }
    info.layout = R(VkPipelineLayout, rb_u64(b));
    info.renderPass = R(VkRenderPass, rb_u64(b));
    info.subpass = rb_u32(b);
    if (b->bad) return VK_ERROR_INITIALIZATION_FAILED;
    VkPipeline pipe;
    VkResult r = vkCreateGraphicsPipelines(dev, cache, 1, &info, 0, &pipe);
    if (r == VK_SUCCESS) PUT(id, pipe);
    else { logf_("vkCreateGraphicsPipelines failed: %d", r); result = r; }
  }
  (void)reply;
  return result;
}

static void destroy_swapchain(conn *c, swapchain *s);
static VkResult create_swapchain(conn *c, rbuf *b) {
  swapchain *s = (swapchain *)calloc(1, sizeof *s);
  s->dev = R(VkDevice, rb_u64(b));
  s->id = rb_u64(b);
  s->count = rb_count(b, 8, 8);
  uint64_t ids[8];
  for (uint32_t i = 0; i < s->count; i++) ids[i] = rb_u64(b);
  VkFormat format = (VkFormat)rb_u32(b);
  s->w = rb_u32(b);
  s->h = rb_u32(b);
  VkImageUsageFlags usage = rb_u32(b) | VK_IMAGE_USAGE_TRANSFER_SRC_BIT;
  uint32_t family = rb_u32(b);
  VkPhysicalDevice pd = phys_of(c, s->dev);
  VkResult r = VK_ERROR_INITIALIZATION_FAILED;
  if (b->bad || !s->dev || !pd || !s->count || !s->w || !s->h || s->w > 16384 || s->h > 16384) { free(s); return r; }
  for (uint32_t i = 0; i < s->count; i++) {
    VkImageCreateInfo ii = { VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO };
    ii.imageType = VK_IMAGE_TYPE_2D;
    ii.format = format;
    ii.extent.width = s->w;
    ii.extent.height = s->h;
    ii.extent.depth = 1;
    ii.mipLevels = ii.arrayLayers = 1;
    ii.samples = VK_SAMPLE_COUNT_1_BIT;
    ii.tiling = VK_IMAGE_TILING_OPTIMAL;
    ii.usage = usage;
    if ((r = vkCreateImage(s->dev, &ii, 0, &s->img[i])) != VK_SUCCESS) goto fail;
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(s->dev, s->img[i], &req);
    VkMemoryAllocateInfo ai = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, 0, req.size, find_type(pd, req.memoryTypeBits, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT) };
    if ((r = vkAllocateMemory(s->dev, &ai, 0, &s->imem[i])) != VK_SUCCESS) goto fail;
    vkBindImageMemory(s->dev, s->img[i], s->imem[i], 0);
    PUT(ids[i], s->img[i]);
  }
  VkBufferCreateInfo bi = { VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO };
  bi.size = (VkDeviceSize)s->w * s->h * 4;
  bi.usage = VK_BUFFER_USAGE_TRANSFER_DST_BIT;
  if ((r = vkCreateBuffer(s->dev, &bi, 0, &s->rb)) != VK_SUCCESS) goto fail;
  VkMemoryRequirements req;
  vkGetBufferMemoryRequirements(s->dev, s->rb, &req);
  uint32_t type = find_type(pd, req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT | VK_MEMORY_PROPERTY_HOST_CACHED_BIT);
  if (type == UINT32_MAX) type = find_type(pd, req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
  VkMemoryAllocateInfo ai = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, 0, req.size, type };
  if ((r = vkAllocateMemory(s->dev, &ai, 0, &s->rbm)) != VK_SUCCESS) goto fail;
  vkBindBufferMemory(s->dev, s->rb, s->rbm, 0);
  if ((r = vkMapMemory(s->dev, s->rbm, 0, VK_WHOLE_SIZE, 0, (void **)&s->rbmap)) != VK_SUCCESS) goto fail;
  VkCommandPoolCreateInfo pi = { VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, 0, VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT, family };
  if ((r = vkCreateCommandPool(s->dev, &pi, 0, &s->pool)) != VK_SUCCESS) goto fail;
  VkCommandBufferAllocateInfo ci = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, 0, s->pool, VK_COMMAND_BUFFER_LEVEL_PRIMARY, 1 };
  if ((r = vkAllocateCommandBuffers(s->dev, &ci, &s->cb)) != VK_SUCCESS) goto fail;
  VkFenceCreateInfo fi = { VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
  if ((r = vkCreateFence(s->dev, &fi, 0, &s->fence)) != VK_SUCCESS) goto fail;
  vkGetDeviceQueue(s->dev, family, 0, &s->queue);
  s->next = c->swaps;
  c->swaps = s;
  return VK_SUCCESS;
fail:
  for (uint32_t i = 0; i < s->count; i++) idmap_del(&c->ids, ids[i]);
  destroy_swapchain(c, s);
  free(s);
  return r;
}

static void destroy_swapchain(conn *c, swapchain *s) {
  vkDeviceWaitIdle(s->dev);
  for (uint32_t i = 0; i < s->count; i++) { vkDestroyImage(s->dev, s->img[i], 0); vkFreeMemory(s->dev, s->imem[i], 0); }
  vkDestroyBuffer(s->dev, s->rb, 0);
  vkFreeMemory(s->dev, s->rbm, 0);
  vkDestroyCommandPool(s->dev, s->pool, 0);
  vkDestroyFence(s->dev, s->fence, 0);
  (void)c;
}

/* Present: wait for the app's semaphores, copy the image into a host buffer, and send its pixels back. */
static void present(conn *c, rbuf *b, wbuf *reply) {
  uint64_t id = rb_u64(b);
  uint32_t index = rb_u32(b), nwait;
  uint64_t *waits = read_handles(c, b, &nwait);
  swapchain *s = c->swaps;
  while (s && s->id != id) s = s->next;
  if (b->bad || !s || index >= s->count || nwait > 16) { wb_u32(reply, VK_ERROR_OUT_OF_DATE_KHR); free(waits); return; }
  VkCommandBufferBeginInfo begin = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, 0, VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT };
  vkResetCommandBuffer(s->cb, 0);
  vkBeginCommandBuffer(s->cb, &begin);
  VkImageMemoryBarrier to = { VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER };
  to.srcAccessMask = VK_ACCESS_COLOR_ATTACHMENT_WRITE_BIT | VK_ACCESS_MEMORY_WRITE_BIT;
  to.dstAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
  to.oldLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
  to.newLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
  to.srcQueueFamilyIndex = to.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
  to.image = s->img[index];
  to.subresourceRange.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  to.subresourceRange.levelCount = to.subresourceRange.layerCount = 1;
  vkCmdPipelineBarrier(s->cb, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, 0, 0, 0, 1, &to);
  VkBufferImageCopy region = { 0 };
  region.imageSubresource.aspectMask = VK_IMAGE_ASPECT_COLOR_BIT;
  region.imageSubresource.layerCount = 1;
  region.imageExtent.width = s->w;
  region.imageExtent.height = s->h;
  region.imageExtent.depth = 1;
  vkCmdCopyImageToBuffer(s->cb, s->img[index], VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, s->rb, 1, &region);
  VkImageMemoryBarrier back = to;
  back.srcAccessMask = VK_ACCESS_TRANSFER_READ_BIT;
  back.dstAccessMask = 0;
  back.oldLayout = VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL;
  back.newLayout = VK_IMAGE_LAYOUT_PRESENT_SRC_KHR;
  vkCmdPipelineBarrier(s->cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_BOTTOM_OF_PIPE_BIT, 0, 0, 0, 0, 0, 1, &back);
  vkEndCommandBuffer(s->cb);
  VkPipelineStageFlags stages[16];
  for (uint32_t i = 0; i < nwait; i++) stages[i] = VK_PIPELINE_STAGE_ALL_COMMANDS_BIT;
  VkSubmitInfo si = { VK_STRUCTURE_TYPE_SUBMIT_INFO };
  si.waitSemaphoreCount = nwait;
  si.pWaitSemaphores = (VkSemaphore *)waits;
  si.pWaitDstStageMask = stages;
  si.commandBufferCount = 1;
  si.pCommandBuffers = &s->cb;
  vkResetFences(s->dev, 1, &s->fence);
  VkResult r = vkQueueSubmit(s->queue, 1, &si, s->fence);
  if (r == VK_SUCCESS) r = vkWaitForFences(s->dev, 1, &s->fence, VK_TRUE, 5000000000ULL);
  free(waits);
  wb_u32(reply, (uint32_t)r);
  wb_u32(reply, s->w);
  wb_u32(reply, s->h);
  if (r == VK_SUCCESS) wb_blob(reply, s->rbmap, (size_t)s->w * s->h * 4);
  else wb_u32(reply, 0);
}

/* Handles one message; writes a reply when asked. Returns 0 to end the connection. */
static int unknown(const char *what, uint32_t op) { logf_("message %u names an unknown %s", op, what); return 0; }
/* As CHECK, but a message that was cut short never reaches the GPU driver. */
#define DO(call) do { if (b->bad) return 0; CHECK(call); } while (0)
static int handle(conn *c, uint32_t op, rbuf *b, wbuf *reply) {
  uint32_t len;
  switch (op) {
    case OP_HELLO: wb_u32(reply, WLGPU_VERSION); break;

    case OP_CREATE_INSTANCE: {
      uint64_t id = rb_u64(b);
      VkApplicationInfo app = { VK_STRUCTURE_TYPE_APPLICATION_INFO };
      app.pApplicationName = "W-Link Remote GPU";
      app.apiVersion = rb_u32(b);
      VkInstanceCreateInfo info = { VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO };
      info.pApplicationInfo = &app;
      VkInstance inst;
      VkResult r = vkCreateInstance(&info, 0, &inst);
      if (r == VK_SUCCESS && c->ninstances >= 16) { vkDestroyInstance(inst, 0); r = VK_ERROR_TOO_MANY_OBJECTS; }
      if (r == VK_SUCCESS) { PUT(id, inst); c->instances[c->ninstances++] = inst; }
      wb_u32(reply, (uint32_t)r);
      break;
    }
    case OP_DESTROY_INSTANCE: {
      VkInstance inst = R(VkInstance, rb_u64(b));
      for (int i = 0; i < c->ninstances; i++) if (c->instances[i] == inst) c->instances[i] = VK_NULL_HANDLE;
      if (inst) vkDestroyInstance(inst, 0);
      break;
    }
    case OP_ENUM_PHYSICAL: {
      VkInstance inst = R(VkInstance, rb_u64(b)); if (!inst) return unknown("instance", op);
      uint32_t n = 16;
      VkPhysicalDevice pds[16];
      VkResult r = vkEnumeratePhysicalDevices(inst, &n, pds);
      if (r < 0) n = 0;
      wb_u32(reply, n);
      for (uint32_t i = 0; i < n; i++) {
        uint64_t id = rb_u64(b);
        PUT(id, pds[i]);
      }
      break;
    }
    case OP_PHYSICAL_INFO: {
      VkPhysicalDevice pd = R(VkPhysicalDevice, rb_u64(b)); if (!pd) return unknown("GPU", op);
      VkPhysicalDeviceProperties props;
      VkPhysicalDeviceFeatures features;
      VkPhysicalDeviceMemoryProperties memory;
      VkQueueFamilyProperties families[32];
      uint32_t nf = 32;
      vkGetPhysicalDeviceProperties(pd, &props);
      vkGetPhysicalDeviceFeatures(pd, &features);
      vkGetPhysicalDeviceMemoryProperties(pd, &memory);
      vkGetPhysicalDeviceQueueFamilyProperties(pd, &nf, families);
      wb_raw(reply, &props, sizeof props);
      wb_raw(reply, &features, sizeof features);
      wb_raw(reply, &memory, sizeof memory);
      wb_blob(reply, families, nf * sizeof(VkQueueFamilyProperties));
      break;
    }
    case OP_FORMAT_PROPS: {
      VkPhysicalDevice pd = R(VkPhysicalDevice, rb_u64(b)); if (!pd) return unknown("GPU", op);
      VkFormatProperties fp;
      vkGetPhysicalDeviceFormatProperties(pd, (VkFormat)rb_u32(b), &fp);
      wb_raw(reply, &fp, sizeof fp);
      break;
    }
    case OP_IMAGE_FORMAT_PROPS: {
      VkPhysicalDevice pd = R(VkPhysicalDevice, rb_u64(b)); if (!pd) return unknown("GPU", op);
      VkFormat f = (VkFormat)rb_u32(b);
      VkImageType t = (VkImageType)rb_u32(b);
      VkImageTiling tl = (VkImageTiling)rb_u32(b);
      VkImageUsageFlags u = rb_u32(b);
      VkImageCreateFlags fl = rb_u32(b);
      VkImageFormatProperties ip;
      VkResult r = vkGetPhysicalDeviceImageFormatProperties(pd, f, t, tl, u, fl, &ip);
      wb_u32(reply, (uint32_t)r);
      wb_raw(reply, &ip, sizeof ip);
      break;
    }
    case OP_DEVICE_EXTENSIONS: {
      VkPhysicalDevice pd = R(VkPhysicalDevice, rb_u64(b)); if (!pd) return unknown("GPU", op);
      uint32_t n = 0;
      vkEnumerateDeviceExtensionProperties(pd, 0, &n, 0);
      VkExtensionProperties *e = (VkExtensionProperties *)calloc(n + 1, sizeof *e);
      vkEnumerateDeviceExtensionProperties(pd, 0, &n, e);
      wb_blob(reply, e, n * sizeof *e);
      free(e);
      break;
    }
    case OP_CREATE_DEVICE: wb_u32(reply, (uint32_t)create_device(c, b)); break;
    case OP_DESTROY_DEVICE: {
      VkDevice dev = R(VkDevice, rb_u64(b));
      if (!dev) break; /* gone already */
      vkDeviceWaitIdle(dev);
      for (swapchain **p = &c->swaps; *p;) {
        if ((*p)->dev == dev) { swapchain *s = *p; destroy_swapchain(c, s); *p = s->next; free(s); }
        else p = &(*p)->next;
      }
      for (mem **p = &c->mems; *p;) {
        if ((*p)->dev == dev) { mem *m = *p; if (m->m) vkFreeMemory(dev, m->m, 0); free(m->snap); *p = m->next; free(m); }
        else p = &(*p)->next;
      }
      for (int i = 0; i < c->ndevices; i++) if (c->devices[i] == dev) c->devices[i] = VK_NULL_HANDLE;
      vkDestroyDevice(dev, 0);
      break;
    }
    case OP_GET_QUEUE: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint32_t family = rb_u32(b), index = rb_u32(b);
      VkQueue q = VK_NULL_HANDLE;
      vkGetDeviceQueue(dev, family, index, &q);
      PUT(rb_u64(b), q);
      break;
    }

    case OP_CREATE_BUFFER: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkBufferCreateInfo info;
      rb_into(b, &info, sizeof info);
      info.pNext = 0;
      info.pQueueFamilyIndices = (const uint32_t *)rb_blob(b, &len);
      info.queueFamilyIndexCount = len / 4;
      VkBuffer buf = VK_NULL_HANDLE;
      DO(vkCreateBuffer(dev, &info, 0, &buf));
      PUT(id, buf);
      break;
    }
    case OP_DESTROY_BUFFER: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyBuffer(dev, R(VkBuffer, id), 0); idmap_del(&c->ids, id); break; }
    case OP_BUFFER_REQS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkMemoryRequirements req;
      vkGetBufferMemoryRequirements(dev, R(VkBuffer, rb_u64(b)), &req);
      wb_raw(reply, &req, sizeof req);
      break;
    }
    case OP_ALLOC_MEMORY: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkDeviceSize size = rb_u64(b);
      uint32_t type = rb_u32(b), host = rb_u32(b), coherent = rb_u32(b);
      VkDeviceSize atom = rb_u64(b);
      mem *x = (mem *)calloc(1, sizeof *x);
      x->id = id;
      x->dev = dev;
      x->size = size;
      x->atom = atom ? atom : 1;
      x->coherent = coherent;
      x->host = host;
      x->type = type;
      x->cached = UINT32_MAX;
      VkPhysicalDevice pd = phys_of(c, dev);
      VkPhysicalDeviceMemoryProperties mp;
      vkGetPhysicalDeviceMemoryProperties(pd, &mp);
      VkResult r = VK_SUCCESS;
      if (type >= mp.memoryTypeCount) r = VK_ERROR_OUT_OF_DEVICE_MEMORY;
      else if (host && !(mp.memoryTypes[type].propertyFlags & VK_MEMORY_PROPERTY_HOST_CACHED_BIT))
        x->cached = find_type(pd, ~0u, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT | VK_MEMORY_PROPERTY_HOST_CACHED_BIT);
      if (r == VK_SUCCESS && x->cached == UINT32_MAX) r = ensure_alloc(c, x, ~0u);
      if (r == VK_SUCCESS) { x->next = c->mems; c->mems = x; }
      else free(x);
      wb_u32(reply, (uint32_t)r);
      break;
    }
    case OP_FREE_MEMORY: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      for (mem **p = &c->mems; *p; p = &(*p)->next)
        if ((*p)->id == id) {
          mem *m = *p;
          *p = m->next;
          if (m->m) vkFreeMemory(dev, m->m, 0);
          free(m->snap);
          free(m);
          break;
        }
      idmap_del(&c->ids, id);
      break;
    }
    case OP_BIND_BUFFER: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkBuffer buf = R(VkBuffer, rb_u64(b));
      mem *m = find_mem(c, rb_u64(b));
      VkDeviceSize off = rb_u64(b);
      if (!m) { logf_("bind: unknown memory"); break; }
      if (!m->m) {
        VkMemoryRequirements req;
        vkGetBufferMemoryRequirements(dev, buf, &req);
        if (ensure_alloc(c, m, req.memoryTypeBits)) break;
      }
      DO(vkBindBufferMemory(dev, buf, m->m, off));
      break;
    }
    case OP_WRITE_PAGES: {
      mem *m = find_mem(c, rb_u64(b));
      if (m) ensure_alloc(c, m, ~0u);
      uint32_t n = rb_count(b, 12, UINT32_MAX);
      for (uint32_t i = 0; i < n; i++) {
        VkDeviceSize at = rb_u64(b);
        const void *data = rb_blob(b, &len);
        if (m && m->map && data && at <= m->size && len <= m->size - at) {
          memcpy(m->map + at, data, len);
          if (m->snap) memcpy(m->snap + at, data, len);
          if (!m->coherent) {
            VkDeviceSize start = at - at % m->atom, end = at + len;
            end = end % m->atom ? end + m->atom - end % m->atom : end;
            VkMappedMemoryRange range = { VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, 0, m->m, start, end > m->size ? VK_WHOLE_SIZE : end - start };
            vkFlushMappedMemoryRanges(m->dev, 1, &range);
          }
        }
      }
      break;
    }
    case OP_READ_PAGES: {
      uint32_t n = rb_count(b, 24, UINT32_MAX);
      wb_u32(reply, n);
      for (uint32_t i = 0; i < n; i++) {
        uint64_t id = rb_u64(b);
        VkDeviceSize off = rb_u64(b), size = rb_u64(b);
        mem *m = find_mem(c, id);
        if (m) ensure_alloc(c, m, ~0u);
        wb_u64(reply, id);
        if (m && m->snap) diff_pages(c, m, off, size, reply);
        else wb_u32(reply, 0);
      }
      break;
    }

    case OP_CREATE_SHADER: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkShaderModuleCreateInfo info = { VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO };
      info.pCode = (const uint32_t *)rb_blob(b, &len);
      info.codeSize = len;
      VkShaderModule sm = VK_NULL_HANDLE;
      DO(vkCreateShaderModule(dev, &info, 0, &sm));
      PUT(id, sm);
      break;
    }
    case OP_DESTROY_SHADER: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyShaderModule(dev, R(VkShaderModule, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_DSL: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkDescriptorSetLayoutCreateInfo info = { VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO };
      info.flags = rb_u32(b);
      VkDescriptorSetLayoutBinding *bindings = (VkDescriptorSetLayoutBinding *)rb_blob(b, &len);
      uint32_t n = len / sizeof *bindings;
      VkDescriptorSetLayoutBinding *copy = (VkDescriptorSetLayoutBinding *)malloc(sizeof *copy * (n + 1));
      uint64_t *samplers[64] = { 0 };
      for (uint32_t i = 0; i < n; i++) {
        copy[i] = bindings[i];
        uint32_t ns;
        uint64_t *s = read_handles(c, b, &ns);
        if (ns && i < 64) { samplers[i] = s; copy[i].pImmutableSamplers = (VkSampler *)s; }
        else { free(s); copy[i].pImmutableSamplers = 0; }
      }
      info.bindingCount = n;
      info.pBindings = copy;
      VkDescriptorSetLayout l = VK_NULL_HANDLE;
      DO(vkCreateDescriptorSetLayout(dev, &info, 0, &l));
      PUT(id, l);
      for (uint32_t i = 0; i < n && i < 64; i++) free(samplers[i]);
      free(copy);
      break;
    }
    case OP_DESTROY_DSL: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyDescriptorSetLayout(dev, R(VkDescriptorSetLayout, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_PIPELINE_LAYOUT: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkPipelineLayoutCreateInfo info = { VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO };
      info.flags = rb_u32(b);
      uint32_t n;
      uint64_t *layouts = read_handles(c, b, &n);
      info.setLayoutCount = n;
      info.pSetLayouts = (VkDescriptorSetLayout *)layouts;
      info.pPushConstantRanges = (const VkPushConstantRange *)rb_blob(b, &len);
      info.pushConstantRangeCount = len / sizeof(VkPushConstantRange);
      VkPipelineLayout l = VK_NULL_HANDLE;
      DO(vkCreatePipelineLayout(dev, &info, 0, &l));
      PUT(id, l);
      free(layouts);
      break;
    }
    case OP_DESTROY_PIPELINE_LAYOUT: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyPipelineLayout(dev, R(VkPipelineLayout, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_PIPELINE_CACHE: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkPipelineCacheCreateInfo info = { VK_STRUCTURE_TYPE_PIPELINE_CACHE_CREATE_INFO };
      VkPipelineCache pc = VK_NULL_HANDLE;
      DO(vkCreatePipelineCache(dev, &info, 0, &pc));
      PUT(id, pc);
      break;
    }
    case OP_DESTROY_PIPELINE_CACHE: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyPipelineCache(dev, R(VkPipelineCache, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_COMPUTE_PIPELINES: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkPipelineCache cache = R(VkPipelineCache, rb_u64(b));
      uint32_t n = rb_count(b, 16, 1u << 16);
      VkResult result = VK_SUCCESS;
      for (uint32_t i = 0; i < n; i++) {
        uint64_t id = rb_u64(b);
        VkComputePipelineCreateInfo info = { VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO };
        info.flags = rb_u32(b);
        stage_in st;
        read_stage(c, b, &st);
        info.stage = st.stage;
        if (st.stage.pSpecializationInfo) info.stage.pSpecializationInfo = &st.spec;
        info.layout = R(VkPipelineLayout, rb_u64(b));
        VkPipeline p = VK_NULL_HANDLE;
        if (b->bad) return 0;
        VkResult r = vkCreateComputePipelines(dev, cache, 1, &info, 0, &p);
        if (r == VK_SUCCESS) PUT(id, p); else { result = r; logf_("vkCreateComputePipelines failed: %d", r); }
      }
      wb_u32(reply, (uint32_t)result);
      break;
    }
    case OP_CREATE_GRAPHICS_PIPELINES: wb_u32(reply, (uint32_t)create_graphics_pipelines(c, b, reply)); break;
    case OP_DESTROY_PIPELINE: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyPipeline(dev, R(VkPipeline, id), 0); idmap_del(&c->ids, id); break; }

    case OP_CREATE_DESCRIPTOR_POOL: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkDescriptorPoolCreateInfo info = { VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO };
      info.flags = rb_u32(b);
      info.maxSets = rb_u32(b);
      info.pPoolSizes = (const VkDescriptorPoolSize *)rb_blob(b, &len);
      info.poolSizeCount = len / sizeof(VkDescriptorPoolSize);
      VkDescriptorPool p = VK_NULL_HANDLE;
      DO(vkCreateDescriptorPool(dev, &info, 0, &p));
      PUT(id, p);
      break;
    }
    case OP_DESTROY_DESCRIPTOR_POOL: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyDescriptorPool(dev, R(VkDescriptorPool, id), 0); idmap_del(&c->ids, id); break; }
    case OP_RESET_DESCRIPTOR_POOL: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); vkResetDescriptorPool(dev, R(VkDescriptorPool, rb_u64(b)), 0); break; }
    case OP_ALLOC_DESCRIPTOR_SETS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkDescriptorSetAllocateInfo info = { VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO };
      info.descriptorPool = R(VkDescriptorPool, rb_u64(b));
      uint32_t n, len2;
      uint64_t *layouts = read_handles(c, b, &n);
      const uint64_t *ids = (const uint64_t *)rb_blob(b, &len2);
      info.descriptorSetCount = n;
      info.pSetLayouts = (VkDescriptorSetLayout *)layouts;
      if (b->bad) { free(layouts); return 0; }
      VkDescriptorSet *sets = (VkDescriptorSet *)calloc(n + 1, sizeof *sets);
      VkResult r = vkAllocateDescriptorSets(dev, &info, sets);
      if (r == VK_SUCCESS) for (uint32_t i = 0; i < n && i < len2 / 8; i++) PUT(ids[i], sets[i]);
      wb_u32(reply, (uint32_t)r);
      free(sets);
      free(layouts);
      break;
    }
    case OP_FREE_DESCRIPTOR_SETS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkDescriptorPool pool = R(VkDescriptorPool, rb_u64(b));
      uint32_t n;
      uint64_t *sets = read_handles(c, b, &n);
      vkFreeDescriptorSets(dev, pool, n, (VkDescriptorSet *)sets);
      free(sets);
      break;
    }
    case OP_UPDATE_DESCRIPTOR_SETS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint32_t nw = rb_count(b, 28, 1u << 20);
      VkWriteDescriptorSet *writes = (VkWriteDescriptorSet *)calloc(nw + 1, sizeof *writes);
      void **owned = (void **)calloc(nw + 1, sizeof(void *));
      for (uint32_t i = 0; i < nw; i++) {
        VkWriteDescriptorSet *w = &writes[i];
        w->sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET;
        w->dstSet = R(VkDescriptorSet, rb_u64(b));
        w->dstBinding = rb_u32(b);
        w->dstArrayElement = rb_u32(b);
        w->descriptorCount = rb_count(b, 0, 1u << 20);
        w->descriptorType = (VkDescriptorType)rb_u32(b);
        uint32_t kind = rb_u32(b); /* 1 image, 2 buffer, 3 texel view */
        if (w->descriptorCount > (b->n - b->at) / (kind == 1 ? 20 : kind == 2 ? 24 : 8) || kind < 1 || kind > 3) { b->bad = 1; w->descriptorCount = 0; }
        if (kind == 1) {
          VkDescriptorImageInfo *ii = (VkDescriptorImageInfo *)calloc(w->descriptorCount + 1, sizeof *ii);
          for (uint32_t j = 0; j < w->descriptorCount; j++) {
            ii[j].sampler = R(VkSampler, rb_u64(b));
            ii[j].imageView = R(VkImageView, rb_u64(b));
            ii[j].imageLayout = (VkImageLayout)rb_u32(b);
          }
          w->pImageInfo = ii;
          owned[i] = ii;
        }
        else if (kind == 2) {
          VkDescriptorBufferInfo *bi = (VkDescriptorBufferInfo *)calloc(w->descriptorCount + 1, sizeof *bi);
          for (uint32_t j = 0; j < w->descriptorCount; j++) {
            bi[j].buffer = R(VkBuffer, rb_u64(b));
            bi[j].offset = rb_u64(b);
            bi[j].range = rb_u64(b);
          }
          w->pBufferInfo = bi;
          owned[i] = bi;
        }
        else if (kind == 3) {
          VkBufferView *bv = (VkBufferView *)calloc(w->descriptorCount + 1, sizeof *bv);
          for (uint32_t j = 0; j < w->descriptorCount; j++) bv[j] = R(VkBufferView, rb_u64(b));
          w->pTexelBufferView = bv;
          owned[i] = bv;
        }
      }
      uint32_t nc = rb_count(b, 36, 1u << 20);
      VkCopyDescriptorSet *copies = (VkCopyDescriptorSet *)calloc(nc + 1, sizeof *copies);
      for (uint32_t i = 0; i < nc; i++) {
        copies[i].sType = VK_STRUCTURE_TYPE_COPY_DESCRIPTOR_SET;
        copies[i].srcSet = R(VkDescriptorSet, rb_u64(b));
        copies[i].srcBinding = rb_u32(b);
        copies[i].srcArrayElement = rb_u32(b);
        copies[i].dstSet = R(VkDescriptorSet, rb_u64(b));
        copies[i].dstBinding = rb_u32(b);
        copies[i].dstArrayElement = rb_u32(b);
        copies[i].descriptorCount = rb_u32(b);
      }
      if (!b->bad) vkUpdateDescriptorSets(dev, nw, writes, nc, copies);
      for (uint32_t i = 0; i < nw; i++) free(owned[i]);
      free(owned);
      free(writes);
      free(copies);
      break;
    }

    case OP_CREATE_COMMAND_POOL: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkCommandPoolCreateInfo info = { VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO };
      info.flags = rb_u32(b) | VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT;
      info.queueFamilyIndex = rb_u32(b);
      VkCommandPool p = VK_NULL_HANDLE;
      DO(vkCreateCommandPool(dev, &info, 0, &p));
      PUT(id, p);
      break;
    }
    case OP_DESTROY_COMMAND_POOL: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyCommandPool(dev, R(VkCommandPool, id), 0); idmap_del(&c->ids, id); break; }
    case OP_RESET_COMMAND_POOL: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); VkCommandPool p = R(VkCommandPool, rb_u64(b)); vkResetCommandPool(dev, p, rb_u32(b)); break; }
    case OP_ALLOC_COMMAND_BUFFERS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkCommandBufferAllocateInfo info = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO };
      info.commandPool = R(VkCommandPool, rb_u64(b));
      info.level = (VkCommandBufferLevel)rb_u32(b);
      const uint64_t *ids = (const uint64_t *)rb_blob(b, &len);
      info.commandBufferCount = len / 8;
      VkCommandBuffer *cbs = (VkCommandBuffer *)calloc(info.commandBufferCount + 1, sizeof *cbs);
      if (b->bad) { free(cbs); return 0; }
      VkResult r = vkAllocateCommandBuffers(dev, &info, cbs);
      if (r == VK_SUCCESS) for (uint32_t i = 0; i < info.commandBufferCount; i++) PUT(ids[i], cbs[i]);
      else logf_("vkAllocateCommandBuffers failed: %d", r);
      free(cbs);
      break;
    }
    case OP_FREE_COMMAND_BUFFERS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkCommandPool pool = R(VkCommandPool, rb_u64(b));
      uint32_t n;
      uint64_t *cbs = read_handles(c, b, &n);
      vkFreeCommandBuffers(dev, pool, n, (VkCommandBuffer *)cbs);
      free(cbs);
      break;
    }
    case OP_RECORD: {
      VkCommandBuffer cb = R(VkCommandBuffer, rb_u64(b));
      VkCommandBufferBeginInfo begin = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
      begin.flags = rb_u32(b);
      VkCommandBufferInheritanceInfo inherit = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_INHERITANCE_INFO };
      if (rb_u32(b)) {
        inherit.renderPass = R(VkRenderPass, rb_u64(b));
        inherit.subpass = rb_u32(b);
        inherit.framebuffer = R(VkFramebuffer, rb_u64(b));
        begin.pInheritanceInfo = &inherit;
      }
      const uint8_t *stream = (const uint8_t *)rb_blob(b, &len);
      if (b->bad || !cb) return unknown("command buffer", op);
      vkResetCommandBuffer(cb, 0);
      CHECK(vkBeginCommandBuffer(cb, &begin));
      rbuf cmds = { stream, len, 0, 0 };
      replay(c, cb, &cmds);
      CHECK(vkEndCommandBuffer(cb));
      if (cmds.bad) b->bad = 1;
      break;
    }
    case OP_RESET_COMMAND_BUFFER: { VkCommandBuffer cb = R(VkCommandBuffer, rb_u64(b)); if (cb) vkResetCommandBuffer(cb, rb_u32(b)); break; }

    case OP_QUEUE_SUBMIT: {
      VkQueue q = R(VkQueue, rb_u64(b)); if (!q) return unknown("queue", op);
      VkFence fence = R(VkFence, rb_u64(b));
      uint32_t n = rb_count(b, 16, 1u << 16);
      VkSubmitInfo *si = (VkSubmitInfo *)calloc(n + 1, sizeof *si);
      uint64_t **owned = (uint64_t **)calloc(3 * (size_t)n + 1, sizeof(uint64_t *));
      for (uint32_t i = 0; i < n; i++) {
        si[i].sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
        uint32_t nw, ncb, ns;
        owned[3 * i] = read_handles(c, b, &nw);
        si[i].waitSemaphoreCount = nw;
        si[i].pWaitSemaphores = (VkSemaphore *)owned[3 * i];
        si[i].pWaitDstStageMask = (const VkPipelineStageFlags *)rb_blob(b, &len);
        if (len / 4 < nw) b->bad = 1;
        owned[3 * i + 1] = read_handles(c, b, &ncb);
        si[i].commandBufferCount = ncb;
        si[i].pCommandBuffers = (VkCommandBuffer *)owned[3 * i + 1];
        owned[3 * i + 2] = read_handles(c, b, &ns);
        si[i].signalSemaphoreCount = ns;
        si[i].pSignalSemaphores = (VkSemaphore *)owned[3 * i + 2];
      }
      DO(vkQueueSubmit(q, n, si, fence));
      for (uint32_t i = 0; i < 3 * n; i++) free(owned[i]);
      free(owned);
      free(si);
      break;
    }
    case OP_QUEUE_WAIT_IDLE: wb_u32(reply, (uint32_t)vkQueueWaitIdle(R(VkQueue, rb_u64(b)))); break;
    case OP_DEVICE_WAIT_IDLE: wb_u32(reply, (uint32_t)vkDeviceWaitIdle(R(VkDevice, rb_u64(b)))); break;

    case OP_CREATE_FENCE: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkFenceCreateInfo info = { VK_STRUCTURE_TYPE_FENCE_CREATE_INFO, 0, rb_u32(b) };
      VkFence f = VK_NULL_HANDLE;
      DO(vkCreateFence(dev, &info, 0, &f));
      PUT(id, f);
      break;
    }
    case OP_DESTROY_FENCE: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyFence(dev, R(VkFence, id), 0); idmap_del(&c->ids, id); break; }
    case OP_RESET_FENCES: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint32_t n;
      uint64_t *f = read_handles(c, b, &n);
      vkResetFences(dev, n, (VkFence *)f);
      free(f);
      break;
    }
    case OP_WAIT_FENCES: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint32_t n;
      uint64_t *f = read_handles(c, b, &n);
      uint32_t all = rb_u32(b);
      uint64_t timeout = rb_u64(b);
      wb_u32(reply, (uint32_t)vkWaitForFences(dev, n, (VkFence *)f, all, timeout));
      free(f);
      break;
    }
    case OP_FENCE_STATUS: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); wb_u32(reply, (uint32_t)vkGetFenceStatus(dev, R(VkFence, rb_u64(b)))); break; }
    case OP_CREATE_SEMAPHORE: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkSemaphoreCreateInfo info = { VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO };
      VkSemaphore s = VK_NULL_HANDLE;
      DO(vkCreateSemaphore(dev, &info, 0, &s));
      PUT(id, s);
      break;
    }
    case OP_DESTROY_SEMAPHORE: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroySemaphore(dev, R(VkSemaphore, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_EVENT: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkEventCreateInfo info = { VK_STRUCTURE_TYPE_EVENT_CREATE_INFO };
      VkEvent e = VK_NULL_HANDLE;
      DO(vkCreateEvent(dev, &info, 0, &e));
      PUT(id, e);
      break;
    }
    case OP_DESTROY_EVENT: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyEvent(dev, R(VkEvent, id), 0); idmap_del(&c->ids, id); break; }

    case OP_CREATE_IMAGE: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkImageCreateInfo info;
      rb_into(b, &info, sizeof info);
      info.pNext = 0;
      info.pQueueFamilyIndices = (const uint32_t *)rb_blob(b, &len);
      info.queueFamilyIndexCount = len / 4;
      VkImage img = VK_NULL_HANDLE;
      DO(vkCreateImage(dev, &info, 0, &img));
      PUT(id, img);
      break;
    }
    case OP_DESTROY_IMAGE: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyImage(dev, R(VkImage, id), 0); idmap_del(&c->ids, id); break; }
    case OP_IMAGE_REQS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkMemoryRequirements req;
      vkGetImageMemoryRequirements(dev, R(VkImage, rb_u64(b)), &req);
      wb_raw(reply, &req, sizeof req);
      break;
    }
    case OP_BIND_IMAGE: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkImage img = R(VkImage, rb_u64(b));
      mem *m = find_mem(c, rb_u64(b));
      VkDeviceSize off = rb_u64(b);
      if (!m) { logf_("bind: unknown memory"); break; }
      if (!m->m) {
        VkMemoryRequirements req;
        vkGetImageMemoryRequirements(dev, img, &req);
        if (ensure_alloc(c, m, req.memoryTypeBits)) break;
      }
      DO(vkBindImageMemory(dev, img, m->m, off));
      break;
    }
    case OP_IMAGE_LAYOUT: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      VkImage img = R(VkImage, rb_u64(b));
      VkImageSubresource sub;
      rb_into(b, &sub, sizeof sub);
      VkSubresourceLayout layout;
      vkGetImageSubresourceLayout(dev, img, &sub, &layout);
      wb_raw(reply, &layout, sizeof layout);
      break;
    }
    case OP_CREATE_IMAGE_VIEW: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkImageViewCreateInfo info;
      rb_into(b, &info, sizeof info);
      info.pNext = 0;
      info.image = R(VkImage, (uint64_t)(uintptr_t)info.image);
      VkImageView v = VK_NULL_HANDLE;
      DO(vkCreateImageView(dev, &info, 0, &v));
      PUT(id, v);
      break;
    }
    case OP_DESTROY_IMAGE_VIEW: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyImageView(dev, R(VkImageView, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_BUFFER_VIEW: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkBufferViewCreateInfo info;
      rb_into(b, &info, sizeof info);
      info.pNext = 0;
      info.buffer = R(VkBuffer, (uint64_t)(uintptr_t)info.buffer);
      VkBufferView v = VK_NULL_HANDLE;
      DO(vkCreateBufferView(dev, &info, 0, &v));
      PUT(id, v);
      break;
    }
    case OP_DESTROY_BUFFER_VIEW: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyBufferView(dev, R(VkBufferView, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_SAMPLER: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkSamplerCreateInfo info;
      rb_into(b, &info, sizeof info);
      info.pNext = 0;
      VkSampler s = VK_NULL_HANDLE;
      DO(vkCreateSampler(dev, &info, 0, &s));
      PUT(id, s);
      break;
    }
    case OP_DESTROY_SAMPLER: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroySampler(dev, R(VkSampler, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_RENDER_PASS: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkRenderPassCreateInfo info = { VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO };
      info.flags = rb_u32(b);
      info.pAttachments = (const VkAttachmentDescription *)rb_blob(b, &len);
      info.attachmentCount = len / sizeof(VkAttachmentDescription);
      uint32_t ns = rb_count(b, 28, 1024);
      VkSubpassDescription *subs = (VkSubpassDescription *)calloc(ns + 1, sizeof *subs);
      VkAttachmentReference *depth = (VkAttachmentReference *)calloc(ns + 1, sizeof *depth);
      for (uint32_t i = 0; i < ns; i++) {
        subs[i].flags = rb_u32(b);
        subs[i].pipelineBindPoint = (VkPipelineBindPoint)rb_u32(b);
        subs[i].pInputAttachments = (const VkAttachmentReference *)rb_blob(b, &len);
        subs[i].inputAttachmentCount = len / sizeof(VkAttachmentReference);
        subs[i].pColorAttachments = (const VkAttachmentReference *)rb_blob(b, &len);
        subs[i].colorAttachmentCount = len / sizeof(VkAttachmentReference);
        subs[i].pResolveAttachments = (const VkAttachmentReference *)rb_blob(b, &len);
        if (len && len / sizeof(VkAttachmentReference) < subs[i].colorAttachmentCount) b->bad = 1;
        if (rb_u32(b)) { rb_into(b, &depth[i], sizeof depth[i]); subs[i].pDepthStencilAttachment = &depth[i]; }
        subs[i].pPreserveAttachments = (const uint32_t *)rb_blob(b, &len);
        subs[i].preserveAttachmentCount = len / 4;
      }
      info.subpassCount = ns;
      info.pSubpasses = subs;
      info.pDependencies = (const VkSubpassDependency *)rb_blob(b, &len);
      info.dependencyCount = len / sizeof(VkSubpassDependency);
      VkRenderPass rp = VK_NULL_HANDLE;
      DO(vkCreateRenderPass(dev, &info, 0, &rp));
      PUT(id, rp);
      free(subs);
      free(depth);
      break;
    }
    case OP_DESTROY_RENDER_PASS: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyRenderPass(dev, R(VkRenderPass, id), 0); idmap_del(&c->ids, id); break; }
    case OP_CREATE_FRAMEBUFFER: {
      VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op);
      uint64_t id = rb_u64(b);
      VkFramebufferCreateInfo info = { VK_STRUCTURE_TYPE_FRAMEBUFFER_CREATE_INFO };
      info.flags = rb_u32(b);
      info.renderPass = R(VkRenderPass, rb_u64(b));
      uint32_t n;
      uint64_t *views = read_handles(c, b, &n);
      info.attachmentCount = n;
      info.pAttachments = (VkImageView *)views;
      info.width = rb_u32(b);
      info.height = rb_u32(b);
      info.layers = rb_u32(b);
      VkFramebuffer fb = VK_NULL_HANDLE;
      DO(vkCreateFramebuffer(dev, &info, 0, &fb));
      PUT(id, fb);
      free(views);
      break;
    }
    case OP_DESTROY_FRAMEBUFFER: { VkDevice dev = R(VkDevice, rb_u64(b)); if (!dev) return unknown("device", op); uint64_t id = rb_u64(b); vkDestroyFramebuffer(dev, R(VkFramebuffer, id), 0); idmap_del(&c->ids, id); break; }

    case OP_CREATE_SWAPCHAIN: wb_u32(reply, (uint32_t)create_swapchain(c, b)); break;
    case OP_DESTROY_SWAPCHAIN: {
      uint64_t id = rb_u64(b);
      for (swapchain **p = &c->swaps; *p; p = &(*p)->next) if ((*p)->id == id) { swapchain *s = *p; destroy_swapchain(c, s); *p = s->next; free(s); break; }
      break;
    }
    case OP_SIGNAL: {
      /* vkAcquireNextImageKHR: the image is free at once, so signal the app's semaphore and fence now. */
      VkQueue q = R(VkQueue, rb_u64(b)); if (!q) return unknown("queue", op);
      VkSemaphore sem = R(VkSemaphore, rb_u64(b));
      VkFence fence = R(VkFence, rb_u64(b));
      VkSubmitInfo si = { VK_STRUCTURE_TYPE_SUBMIT_INFO };
      if (sem) { si.signalSemaphoreCount = 1; si.pSignalSemaphores = &sem; }
      DO(vkQueueSubmit(q, 1, &si, fence));
      break;
    }
    case OP_PRESENT: present(c, b, reply); break;

    default:
      logf_("unknown message %u", op);
      return 0;
  }
  if (b->bad) { logf_("message %u was cut short", op); return 0; }
  return 1;
}

static DWORD WINAPI serve(LPVOID arg) {
  conn *c = (conn *)arg;
  int one = 1;
  setsockopt(c->s, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof one);
  uint8_t *msg = 0;
  size_t cap = 0;
  wbuf reply = { 0 };
  uint64_t messages = 0;
  logf_("client connected");
  for (;;) {
    uint32_t head[3];
    if (!recv_all(c->s, head, 4)) break;
    uint32_t len = head[0];
    if (len < 8 || len > (1u << 30)) { logf_("bad message length %u", len); break; }
    if (len > cap) {
      uint8_t *bigger = (uint8_t *)realloc(msg, len);
      if (!bigger) { logf_("no memory for a message of %u bytes", len); break; }
      cap = len;
      msg = bigger;
    }
    if (!recv_all(c->s, msg, len)) break;
    uint32_t op, flags;
    memcpy(&op, msg, 4);
    memcpy(&flags, msg + 4, 4);
    rbuf b = { msg + 8, len - 8, 0, 0 };
    wb_reset(&reply);
    wb_u32(&reply, 0);
    LARGE_INTEGER t0, t1, freq;
    if (verbose) QueryPerformanceCounter(&t0);
    if (!handle(c, op, &b, &reply)) break;
    if (verbose) {
      QueryPerformanceCounter(&t1);
      QueryPerformanceFrequency(&freq);
      double ms = (double)(t1.QuadPart - t0.QuadPart) * 1000.0 / (double)freq.QuadPart;
      if (ms >= 2) logf_("message %u (%u bytes in, %zu out) took %.1f ms", op, len, reply.n, ms);
    }
    messages++;
    if (flags & FLAG_REPLY) {
      uint32_t rl = (uint32_t)(reply.n - 4);
      memcpy(reply.p, &rl, 4);
      if (verbose) QueryPerformanceCounter(&t0);
      if (!send_all(c->s, reply.p, reply.n)) break;
      if (verbose) {
        QueryPerformanceCounter(&t1);
        double ms = (double)(t1.QuadPart - t0.QuadPart) * 1000.0 / (double)freq.QuadPart;
        if (ms >= 2) logf_("sending %zu bytes took %.1f ms", reply.n, ms);
      }
    }
  }
  logf_("client gone after %llu messages: cleaning up", (unsigned long long)messages);
  for (int i = 0; i < c->ndevices; i++) {
    if (!c->devices[i]) continue;
    vkDeviceWaitIdle(c->devices[i]);
    for (swapchain *s = c->swaps; s; s = s->next) if (s->dev == c->devices[i]) destroy_swapchain(c, s);
    for (mem *m = c->mems; m; m = m->next) if (m->dev == c->devices[i] && m->m) { vkFreeMemory(m->dev, m->m, 0); m->m = VK_NULL_HANDLE; }
    vkDestroyDevice(c->devices[i], 0);
  }
  for (int i = 0; i < c->ninstances; i++) if (c->instances[i]) vkDestroyInstance(c->instances[i], 0);
  for (mem *m = c->mems, *next; m; m = next) { next = m->next; free(m->snap); free(m); }
  for (swapchain *s = c->swaps, *next; s; s = next) { next = s->next; free(s); }
  closesocket(c->s);
  free(msg);
  wb_free(&reply);
  free(c->ids.s);
  free(c);
  return 0;
}

int main(int argc, char **argv) {
  int port = 47950;
  verbose = getenv("WLINK_GPU_VERBOSE") != 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--verbose")) verbose = 1;
    else if (atoi(argv[i]) > 0) port = atoi(argv[i]);
  }
  WSADATA wsa;
  WSAStartup(MAKEWORD(2, 2), &wsa);
  SOCKET ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  struct sockaddr_in addr = { 0 };
  addr.sin_family = AF_INET;
  addr.sin_port = htons((u_short)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK); /* never the network: W-Link's encrypted forward is the way in */
  if (bind(ls, (struct sockaddr *)&addr, sizeof addr) || listen(ls, 8)) { logf_("cannot listen on 127.0.0.1:%d", port); return 1; }
  /* Report the GPUs this server offers. */
  VkInstanceCreateInfo info = { VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO };
  VkInstance inst;
  if (vkCreateInstance(&info, 0, &inst) == VK_SUCCESS) {
    uint32_t n = 8;
    VkPhysicalDevice pds[8];
    vkEnumeratePhysicalDevices(inst, &n, pds);
    for (uint32_t i = 0; i < n; i++) {
      VkPhysicalDeviceProperties p;
      vkGetPhysicalDeviceProperties(pds[i], &p);
      logf_("GPU %u: %s (Vulkan %u.%u)", i, p.deviceName, VK_API_VERSION_MAJOR(p.apiVersion), VK_API_VERSION_MINOR(p.apiVersion));
    }
    vkDestroyInstance(inst, 0);
  }
  else logf_("no Vulkan on this PC");
  logf_("W-Link Remote GPU server listening on 127.0.0.1:%d", port);
  for (;;) {
    SOCKET s = accept(ls, 0, 0);
    if (s == INVALID_SOCKET) continue;
    conn *c = (conn *)calloc(1, sizeof *c);
    c->s = s;
    HANDLE t = CreateThread(0, 0, serve, c, 0, 0);
    if (t) CloseHandle(t);
  }
}
