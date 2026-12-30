/*
 * W-Link Remote GPU: the wire protocol between the Vulkan driver on the client (wlink_vk.dll) and the GPU server
 * on the node (wlink-gpu-server.exe). Both are built from this header for x64 Windows with the same compiler, so
 * plain Vulkan structs travel as raw bytes; the server then fixes their handles (IDs) and pointers.
 *
 * A message: u32 length (of what follows), u32 opcode, u32 flags, payload. FLAG_REPLY asks for an answer:
 * u32 length, payload. Every Vulkan handle on the wire is an ID the client chose (0 = VK_NULL_HANDLE); the server
 * maps IDs to its real handles. So creating objects needs no round trip.
 */
#pragma once
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define WLGPU_VERSION 1
#define FLAG_REPLY 1u
/* Mapped memory is compared and sent in pages of this size. */
#define WLGPU_PAGE 4096u

enum {
  OP_HELLO = 1,
  OP_CREATE_INSTANCE, OP_DESTROY_INSTANCE, OP_ENUM_PHYSICAL, OP_PHYSICAL_INFO, OP_FORMAT_PROPS, OP_IMAGE_FORMAT_PROPS,
  OP_DEVICE_EXTENSIONS, OP_CREATE_DEVICE, OP_DESTROY_DEVICE, OP_GET_QUEUE,
  OP_CREATE_BUFFER, OP_DESTROY_BUFFER, OP_BUFFER_REQS, OP_ALLOC_MEMORY, OP_FREE_MEMORY, OP_BIND_BUFFER,
  OP_WRITE_PAGES, OP_READ_PAGES,
  OP_CREATE_SHADER, OP_DESTROY_SHADER, OP_CREATE_DSL, OP_DESTROY_DSL, OP_CREATE_PIPELINE_LAYOUT, OP_DESTROY_PIPELINE_LAYOUT,
  OP_CREATE_COMPUTE_PIPELINES, OP_DESTROY_PIPELINE, OP_CREATE_PIPELINE_CACHE, OP_DESTROY_PIPELINE_CACHE,
  OP_CREATE_DESCRIPTOR_POOL, OP_DESTROY_DESCRIPTOR_POOL, OP_RESET_DESCRIPTOR_POOL, OP_ALLOC_DESCRIPTOR_SETS,
  OP_FREE_DESCRIPTOR_SETS, OP_UPDATE_DESCRIPTOR_SETS,
  OP_CREATE_COMMAND_POOL, OP_DESTROY_COMMAND_POOL, OP_RESET_COMMAND_POOL, OP_ALLOC_COMMAND_BUFFERS,
  OP_FREE_COMMAND_BUFFERS, OP_RECORD, OP_RESET_COMMAND_BUFFER,
  OP_QUEUE_SUBMIT, OP_QUEUE_WAIT_IDLE, OP_DEVICE_WAIT_IDLE,
  OP_CREATE_FENCE, OP_DESTROY_FENCE, OP_RESET_FENCES, OP_WAIT_FENCES, OP_FENCE_STATUS,
  OP_CREATE_SEMAPHORE, OP_DESTROY_SEMAPHORE, OP_CREATE_EVENT, OP_DESTROY_EVENT,
  /* Graphics */
  OP_CREATE_IMAGE, OP_DESTROY_IMAGE, OP_IMAGE_REQS, OP_BIND_IMAGE, OP_IMAGE_LAYOUT, OP_CREATE_IMAGE_VIEW,
  OP_DESTROY_IMAGE_VIEW, OP_CREATE_SAMPLER, OP_DESTROY_SAMPLER, OP_CREATE_RENDER_PASS, OP_DESTROY_RENDER_PASS,
  OP_CREATE_FRAMEBUFFER, OP_DESTROY_FRAMEBUFFER, OP_CREATE_GRAPHICS_PIPELINES, OP_CREATE_BUFFER_VIEW,
  OP_DESTROY_BUFFER_VIEW,
  /* Swapchains are the client's; their images live on the server. */
  OP_CREATE_SWAPCHAIN, OP_DESTROY_SWAPCHAIN, OP_SIGNAL, OP_PRESENT,
};

/* Commands recorded into a command buffer, replayed by the server in one OP_RECORD. */
enum {
  CMD_BIND_PIPELINE = 1, CMD_BIND_DESCRIPTOR_SETS, CMD_DISPATCH, CMD_PIPELINE_BARRIER, CMD_COPY_BUFFER,
  CMD_FILL_BUFFER, CMD_UPDATE_BUFFER, CMD_PUSH_CONSTANTS, CMD_BEGIN_RENDER_PASS, CMD_END_RENDER_PASS,
  CMD_NEXT_SUBPASS, CMD_SET_VIEWPORT, CMD_SET_SCISSOR, CMD_DRAW, CMD_DRAW_INDEXED, CMD_BIND_VERTEX_BUFFERS,
  CMD_BIND_INDEX_BUFFER, CMD_COPY_BUFFER_TO_IMAGE, CMD_COPY_IMAGE_TO_BUFFER, CMD_COPY_IMAGE, CMD_BLIT_IMAGE,
  CMD_CLEAR_COLOR_IMAGE, CMD_CLEAR_DEPTH_STENCIL_IMAGE, CMD_CLEAR_ATTACHMENTS, CMD_SET_LINE_WIDTH,
  CMD_SET_DEPTH_BIAS, CMD_SET_BLEND_CONSTANTS, CMD_SET_DEPTH_BOUNDS, CMD_SET_STENCIL, CMD_DISPATCH_BASE,
  CMD_RESOLVE_IMAGE, CMD_DRAW_INDIRECT, CMD_DRAW_INDEXED_INDIRECT, CMD_DISPATCH_INDIRECT, CMD_EXECUTE_COMMANDS,
  CMD_SET_EVENT, CMD_RESET_EVENT, CMD_WAIT_EVENTS, CMD_RESET_QUERY_POOL, CMD_BEGIN_QUERY, CMD_END_QUERY,
  CMD_WRITE_TIMESTAMP,
};

/* ---------------- Writing ---------------- */

typedef struct { uint8_t *p; size_t n, cap; } wbuf;

static void wb_need(wbuf *b, size_t more) {
  if (b->n + more <= b->cap) return;
  size_t cap = b->cap ? b->cap : 4096;
  while (cap < b->n + more) cap *= 2;
  uint8_t *p = (uint8_t *)realloc(b->p, cap);
  if (!p) abort(); /* out of memory: never write past the old block */
  b->p = p;
  b->cap = cap;
}
static void wb_raw(wbuf *b, const void *data, size_t len) { wb_need(b, len); if (len) memcpy(b->p + b->n, data, len); b->n += len; }
static void wb_u32(wbuf *b, uint32_t v) { wb_raw(b, &v, 4); }
static void wb_u64(wbuf *b, uint64_t v) { wb_raw(b, &v, 8); }
static void wb_f32(wbuf *b, float v) { wb_raw(b, &v, 4); }
/* A length-prefixed block (an array of structs, a string, SPIR-V). NULL with 0 is an empty block. */
static void wb_blob(wbuf *b, const void *data, size_t len) { wb_u32(b, (uint32_t)len); wb_raw(b, data, len); }
static void wb_str(wbuf *b, const char *s) { wb_blob(b, s, s ? strlen(s) + 1 : 0); }
static void wb_reset(wbuf *b) { b->n = 0; }
static void wb_free(wbuf *b) { free(b->p); b->p = 0; b->n = b->cap = 0; }

/* ---------------- Reading ----------------
 * Everything here comes from the other PC. Lengths and counts are checked against what the message really holds; anything
 * that does not fit marks the message bad (and reads as empty), and a bad message ends the connection. */

typedef struct { const uint8_t *p; size_t n, at; int bad; } rbuf;

static const void *rb_raw(rbuf *b, size_t len) {
  if (b->bad || len > b->n - b->at) { b->bad = 1; return 0; }
  const void *at = b->p + b->at;
  b->at += len;
  return at;
}
static uint32_t rb_u32(rbuf *b) { const void *v = rb_raw(b, 4); uint32_t x = 0; if (v) memcpy(&x, v, 4); return x; }
static uint64_t rb_u64(rbuf *b) { const void *v = rb_raw(b, 8); uint64_t x = 0; if (v) memcpy(&x, v, 8); return x; }
static float rb_f32(rbuf *b) { const void *v = rb_raw(b, 4); float x = 0; if (v) memcpy(&x, v, 4); return x; }
/* A length-prefixed block: returns its bytes (inside the message) and its length: 0 when it is not all there. */
static const void *rb_blob(rbuf *b, uint32_t *len) {
  uint32_t n = rb_u32(b);
  const void *at = n ? rb_raw(b, n) : 0;
  if (len) *len = at ? n : 0;
  return at;
}
/* How many items follow: at most `max`, and no more than fit in the rest of the message at `each` bytes or more. */
static uint32_t rb_count(rbuf *b, size_t each, uint32_t max) {
  uint32_t n = rb_u32(b);
  if (n > max || (each && n > (b->n - b->at) / each)) { b->bad = 1; return 0; }
  return b->bad ? 0 : n;
}
/* A length-prefixed text with its ending zero. */
static const char *rb_str(rbuf *b) {
  uint32_t n;
  const char *s = (const char *)rb_blob(b, &n);
  if (!s || s[n - 1]) { b->bad = 1; return ""; }
  return s;
}
/* Copies a raw struct out of the message (so it can be patched). */
static void rb_into(rbuf *b, void *out, size_t len) { const void *v = rb_raw(b, len); if (v) memcpy(out, v, len); else memset(out, 0, len); }
