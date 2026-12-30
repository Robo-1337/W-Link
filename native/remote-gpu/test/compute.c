/*
 * W-Link Remote GPU compute test: runs a compute shader on a chosen Vulkan GPU, checks every result against the CPU,
 * and reports how long things take. Pick the GPU by part of its name (default "W-Link"):
 *
 *   wlink-gpu-compute-test.exe [name] [--n 4194304] [--iters 2000] [--repeat 5] [--keep] [--fresh]
 *
 * Every run clears the results first, so all of them come back; --keep doesn't (unchanged results don't travel).
 * --fresh gives every run new input.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <windows.h>
#include <vulkan/vulkan.h>

static const uint32_t spirv[] =
#include "work.inc"
;

static double now_ms(void) {
  static LARGE_INTEGER f;
  LARGE_INTEGER t;
  if (!f.QuadPart) QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&t);
  return (double)t.QuadPart * 1000.0 / (double)f.QuadPart;
}

#define CHECK(x) do { VkResult r_ = (x); if (r_ != VK_SUCCESS) { printf("FAIL: %s returned %d\n", #x, r_); exit(1); } } while (0)

static uint32_t find_type(VkPhysicalDevice pd, uint32_t bits, VkMemoryPropertyFlags want) {
  VkPhysicalDeviceMemoryProperties mp;
  vkGetPhysicalDeviceMemoryProperties(pd, &mp);
  for (uint32_t i = 0; i < mp.memoryTypeCount; i++)
    if ((bits & (1u << i)) && (mp.memoryTypes[i].propertyFlags & want) == want) return i;
  printf("FAIL: no memory type with flags %x\n", want);
  exit(1);
}

typedef struct { VkBuffer buf; VkDeviceMemory mem; float *map; } hostbuf;

static hostbuf make_buffer(VkPhysicalDevice pd, VkDevice dev, VkDeviceSize size) {
  hostbuf h;
  VkBufferCreateInfo bi = { VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO };
  bi.size = size;
  bi.usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT;
  CHECK(vkCreateBuffer(dev, &bi, 0, &h.buf));
  VkMemoryRequirements req;
  vkGetBufferMemoryRequirements(dev, h.buf, &req);
  VkMemoryAllocateInfo ai = { VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO };
  ai.allocationSize = req.size;
  ai.memoryTypeIndex = find_type(pd, req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
  CHECK(vkAllocateMemory(dev, &ai, 0, &h.mem));
  CHECK(vkBindBufferMemory(dev, h.buf, h.mem, 0));
  CHECK(vkMapMemory(dev, h.mem, 0, VK_WHOLE_SIZE, 0, (void **)&h.map));
  return h;
}

int main(int argc, char **argv) {
  const char *want = "W-Link";
  uint32_t n = 1u << 22, iters = 2000, repeat = 5;
  int keep = 0, fresh = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--n") && i + 1 < argc) n = (uint32_t)atoi(argv[++i]);
    else if (!strcmp(argv[i], "--iters") && i + 1 < argc) iters = (uint32_t)atoi(argv[++i]);
    else if (!strcmp(argv[i], "--repeat") && i + 1 < argc) repeat = (uint32_t)atoi(argv[++i]);
    else if (!strcmp(argv[i], "--keep")) keep = 1;
    else if (!strcmp(argv[i], "--fresh")) fresh = 1;
    else want = argv[i];
  }
  double t0 = now_ms();
  VkApplicationInfo app = { VK_STRUCTURE_TYPE_APPLICATION_INFO };
  app.pApplicationName = "W-Link Remote GPU compute test";
  app.apiVersion = VK_API_VERSION_1_0;
  VkInstanceCreateInfo ici = { VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO };
  ici.pApplicationInfo = &app;
  VkInstance inst;
  CHECK(vkCreateInstance(&ici, 0, &inst));
  uint32_t npd = 16;
  VkPhysicalDevice pds[16], pd = VK_NULL_HANDLE;
  CHECK(vkEnumeratePhysicalDevices(inst, &npd, pds));
  VkPhysicalDeviceProperties props;
  for (uint32_t i = 0; i < npd; i++) {
    vkGetPhysicalDeviceProperties(pds[i], &props);
    printf("GPU %u: %s\n", i, props.deviceName);
    if (!pd && strstr(props.deviceName, want)) pd = pds[i];
  }
  if (!pd) { printf("FAIL: no GPU named like \"%s\"\n", want); return 1; }
  vkGetPhysicalDeviceProperties(pd, &props);
  printf("Using: %s\n", props.deviceName);

  uint32_t nfam = 16, family = UINT32_MAX;
  VkQueueFamilyProperties fams[16];
  vkGetPhysicalDeviceQueueFamilyProperties(pd, &nfam, fams);
  for (uint32_t i = 0; i < nfam && family == UINT32_MAX; i++) if (fams[i].queueFlags & VK_QUEUE_COMPUTE_BIT) family = i;
  float prio = 1;
  VkDeviceQueueCreateInfo qci = { VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO };
  qci.queueFamilyIndex = family;
  qci.queueCount = 1;
  qci.pQueuePriorities = &prio;
  VkDeviceCreateInfo dci = { VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO };
  dci.queueCreateInfoCount = 1;
  dci.pQueueCreateInfos = &qci;
  VkDevice dev;
  CHECK(vkCreateDevice(pd, &dci, 0, &dev));
  VkQueue queue;
  vkGetDeviceQueue(dev, family, 0, &queue);
  double t_setup = now_ms() - t0;

  VkDeviceSize size = (VkDeviceSize)n * 4;
  hostbuf in = make_buffer(pd, dev, size), out = make_buffer(pd, dev, size);

  VkShaderModuleCreateInfo smi = { VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO };
  smi.codeSize = sizeof spirv;
  smi.pCode = spirv;
  VkShaderModule sm;
  CHECK(vkCreateShaderModule(dev, &smi, 0, &sm));
  VkDescriptorSetLayoutBinding binds[2] = {
    { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
    { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, 0 },
  };
  VkDescriptorSetLayoutCreateInfo dli = { VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO };
  dli.bindingCount = 2;
  dli.pBindings = binds;
  VkDescriptorSetLayout dsl;
  CHECK(vkCreateDescriptorSetLayout(dev, &dli, 0, &dsl));
  VkPushConstantRange pcr = { VK_SHADER_STAGE_COMPUTE_BIT, 0, 8 };
  VkPipelineLayoutCreateInfo pli = { VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO };
  pli.setLayoutCount = 1;
  pli.pSetLayouts = &dsl;
  pli.pushConstantRangeCount = 1;
  pli.pPushConstantRanges = &pcr;
  VkPipelineLayout layout;
  CHECK(vkCreatePipelineLayout(dev, &pli, 0, &layout));
  VkComputePipelineCreateInfo cpi = { VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO };
  cpi.stage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
  cpi.stage.stage = VK_SHADER_STAGE_COMPUTE_BIT;
  cpi.stage.module = sm;
  cpi.stage.pName = "main";
  cpi.layout = layout;
  VkPipeline pipe;
  CHECK(vkCreateComputePipelines(dev, VK_NULL_HANDLE, 1, &cpi, 0, &pipe));
  VkDescriptorPoolSize ps = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 2 };
  VkDescriptorPoolCreateInfo dpi = { VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO };
  dpi.maxSets = 1;
  dpi.poolSizeCount = 1;
  dpi.pPoolSizes = &ps;
  VkDescriptorPool dpool;
  CHECK(vkCreateDescriptorPool(dev, &dpi, 0, &dpool));
  VkDescriptorSetAllocateInfo dai = { VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO };
  dai.descriptorPool = dpool;
  dai.descriptorSetCount = 1;
  dai.pSetLayouts = &dsl;
  VkDescriptorSet set;
  CHECK(vkAllocateDescriptorSets(dev, &dai, &set));
  VkDescriptorBufferInfo dbi[2] = { { in.buf, 0, VK_WHOLE_SIZE }, { out.buf, 0, VK_WHOLE_SIZE } };
  VkWriteDescriptorSet wds[2] = { { VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET }, { VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET } };
  for (int i = 0; i < 2; i++) {
    wds[i].dstSet = set;
    wds[i].dstBinding = (uint32_t)i;
    wds[i].descriptorCount = 1;
    wds[i].descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
    wds[i].pBufferInfo = &dbi[i];
  }
  vkUpdateDescriptorSets(dev, 2, wds, 0, 0);

  VkCommandPoolCreateInfo cpci = { VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO };
  cpci.queueFamilyIndex = family;
  VkCommandPool pool;
  CHECK(vkCreateCommandPool(dev, &cpci, 0, &pool));
  VkCommandBufferAllocateInfo cai = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO };
  cai.commandPool = pool;
  cai.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
  cai.commandBufferCount = 2;
  VkCommandBuffer cbs[2];
  CHECK(vkAllocateCommandBuffers(dev, &cai, cbs));
  VkCommandBufferBeginInfo cbi = { VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
  /* cbs[0]: the work. */
  CHECK(vkBeginCommandBuffer(cbs[0], &cbi));
  vkCmdBindPipeline(cbs[0], VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
  vkCmdBindDescriptorSets(cbs[0], VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 1, &set, 0, 0);
  uint32_t pc[2] = { n, iters };
  vkCmdPushConstants(cbs[0], layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, 8, pc);
  vkCmdDispatch(cbs[0], (n + 255) / 256, 1, 1);
  VkMemoryBarrier mb = { VK_STRUCTURE_TYPE_MEMORY_BARRIER, 0, VK_ACCESS_SHADER_WRITE_BIT, VK_ACCESS_HOST_READ_BIT };
  vkCmdPipelineBarrier(cbs[0], VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &mb, 0, 0, 0, 0);
  CHECK(vkEndCommandBuffer(cbs[0]));
  /* cbs[1]: nothing, to time a bare submit and wait. */
  CHECK(vkBeginCommandBuffer(cbs[1], &cbi));
  CHECK(vkEndCommandBuffer(cbs[1]));
  VkFenceCreateInfo fci = { VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
  VkFence fence;
  CHECK(vkCreateFence(dev, &fci, 0, &fence));

  float *expect = (float *)malloc(size);
  double t_cpu = 0;

  VkSubmitInfo si = { VK_STRUCTURE_TYPE_SUBMIT_INFO };
  si.commandBufferCount = 1;
  int failed = 0;
  double best = 1e30, first = 0;
  for (uint32_t r = 0; r < repeat; r++) {
    if (!r || fresh) {
      for (uint32_t i = 0; i < n; i++) in.map[i] = (float)((i + r * 7) % 1000) * 0.25f;
      double c0 = now_ms();
      for (uint32_t i = 0; i < n; i++) {
        float x = in.map[i], y = x;
        for (uint32_t k = 0; k < iters; k++) y = y * 0.999f + x * 0.001f + 0.5f;
        expect[i] = y;
      }
      if (!r) t_cpu = now_ms() - c0;
    }
    if (r && !keep) memset(out.map, 0, size); /* make every run bring back all of the results */
    double s0 = now_ms();
    si.pCommandBuffers = &cbs[0];
    CHECK(vkQueueSubmit(queue, 1, &si, fence));
    CHECK(vkWaitForFences(dev, 1, &fence, VK_TRUE, UINT64_MAX));
    double ms = now_ms() - s0;
    CHECK(vkResetFences(dev, 1, &fence));
    uint32_t bad = 0;
    for (uint32_t i = 0; i < n; i++) {
      float d = fabsf(out.map[i] - expect[i]);
      if (d > 1e-3f * fabsf(expect[i]) + 1e-3f) { if (!bad) printf("  mismatch at %u: GPU %f, CPU %f\n", i, out.map[i], expect[i]); bad++; }
    }
    printf("run %u: %.1f ms (submit, compute, wait, results back), %u of %u results wrong\n", r + 1, ms, bad, n);
    if (bad) failed = 1;
    if (!r) first = ms;
    if (ms < best) best = ms;
  }
  /* Round trip: an empty submit and a wait. */
  double rt_best = 1e30, rt_sum = 0;
  const int rts = 20;
  si.pCommandBuffers = &cbs[1];
  for (int i = 0; i < rts; i++) {
    double s0 = now_ms();
    CHECK(vkQueueSubmit(queue, 1, &si, fence));
    CHECK(vkWaitForFences(dev, 1, &fence, VK_TRUE, UINT64_MAX));
    double ms = now_ms() - s0;
    CHECK(vkResetFences(dev, 1, &fence));
    rt_sum += ms;
    if (ms < rt_best) rt_best = ms;
  }
  printf("setup (instance + device): %.1f ms\n", t_setup);
  printf("work: %u items x %u steps, %.1f MB each way\n", n, iters, size / 1e6);
  printf("GPU run: first %.1f ms (includes sending the input), best %.1f ms\n", first, best);
  printf("same work on this PC's CPU (one core): %.1f ms\n", t_cpu);
  printf("empty submit + wait: average %.2f ms, best %.2f ms\n", rt_sum / rts, rt_best);

  vkDestroyFence(dev, fence, 0);
  vkDestroyCommandPool(dev, pool, 0);
  vkDestroyDescriptorPool(dev, dpool, 0);
  vkDestroyPipeline(dev, pipe, 0);
  vkDestroyPipelineLayout(dev, layout, 0);
  vkDestroyDescriptorSetLayout(dev, dsl, 0);
  vkDestroyShaderModule(dev, sm, 0);
  vkUnmapMemory(dev, in.mem);
  vkUnmapMemory(dev, out.mem);
  vkDestroyBuffer(dev, in.buf, 0);
  vkDestroyBuffer(dev, out.buf, 0);
  vkFreeMemory(dev, in.mem, 0);
  vkFreeMemory(dev, out.mem, 0);
  vkDestroyDevice(dev, 0);
  vkDestroyInstance(inst, 0);
  printf(failed ? "FAIL\n" : "PASS: every result matches the CPU\n");
  free(expect);
  return failed;
}
