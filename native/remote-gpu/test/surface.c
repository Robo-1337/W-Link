/* W-Link Remote GPU surface test: makes a window and a Vulkan surface and asks each GPU whether it can present to it. */
#define VK_USE_PLATFORM_WIN32_KHR
#include <stdio.h>
#include <string.h>
#include <windows.h>
#include <vulkan/vulkan.h>

int main(void) {
  const char *exts[] = { VK_KHR_SURFACE_EXTENSION_NAME, VK_KHR_WIN32_SURFACE_EXTENSION_NAME };
  VkInstanceCreateInfo ici = { VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO };
  ici.enabledExtensionCount = 2;
  ici.ppEnabledExtensionNames = exts;
  VkInstance inst;
  if (vkCreateInstance(&ici, 0, &inst)) { printf("FAIL: vkCreateInstance\n"); return 1; }
  WNDCLASSA wc = { 0 };
  wc.lpfnWndProc = DefWindowProcA;
  wc.hInstance = GetModuleHandleA(0);
  wc.lpszClassName = "wlink-surface-test";
  RegisterClassA(&wc);
  HWND hwnd = CreateWindowA(wc.lpszClassName, "W-Link surface test", WS_OVERLAPPEDWINDOW, 0, 0, 320, 240, 0, 0, wc.hInstance, 0);
  VkWin32SurfaceCreateInfoKHR sci = { VK_STRUCTURE_TYPE_WIN32_SURFACE_CREATE_INFO_KHR };
  sci.hinstance = wc.hInstance;
  sci.hwnd = hwnd;
  VkSurfaceKHR surface;
  if (vkCreateWin32SurfaceKHR(inst, &sci, 0, &surface)) { printf("FAIL: vkCreateWin32SurfaceKHR\n"); return 1; }
  uint32_t n = 8;
  VkPhysicalDevice pds[8];
  vkEnumeratePhysicalDevices(inst, &n, pds);
  int found = 0;
  for (uint32_t i = 0; i < n; i++) {
    VkPhysicalDeviceProperties p;
    vkGetPhysicalDeviceProperties(pds[i], &p);
    VkBool32 ok = 0;
    VkResult r = vkGetPhysicalDeviceSurfaceSupportKHR(pds[i], 0, surface, &ok);
    VkSurfaceCapabilitiesKHR caps;
    VkResult r2 = vkGetPhysicalDeviceSurfaceCapabilitiesKHR(pds[i], surface, &caps);
    printf("%s: family 0 can present: %u (%d); caps %d, %ux%u\n", p.deviceName, ok, r, r2, caps.currentExtent.width, caps.currentExtent.height);
    if (strstr(p.deviceName, "W-Link") && ok) found = 1;
  }
  vkDestroySurfaceKHR(inst, surface, 0);
  vkDestroyInstance(inst, 0);
  printf(found ? "PASS\n" : "FAIL: the W-Link GPU can't present\n");
  return !found;
}
