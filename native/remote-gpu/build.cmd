@echo off
rem Builds W-Link Remote GPU into native\remote-gpu\build: wlink_vk.dll (+ wlink_vk.json), wlink-gpu-server.exe and the tests.
rem Needs the Visual Studio C++ build tools and the Vulkan SDK (VULKAN_SDK, or C:\VulkanSDK\<version>).
setlocal
cd /d "%~dp0"
if not defined VULKAN_SDK for /d %%d in (C:\VulkanSDK\*) do set "VULKAN_SDK=%%d"
if not defined VULKAN_SDK (echo The Vulkan SDK isn't installed. & exit /b 1)
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
where cl >nul 2>nul || if exist "%VSWHERE%" for /f "usebackq delims=" %%d in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do call "%%d\VC\Auxiliary\Build\vcvars64.bat" >nul
where cl >nul 2>nul || (echo The Visual Studio C++ build tools aren't installed. & exit /b 1)
if not exist build mkdir build
set CFLAGS=/nologo /O2 /MT /W3 /GS /guard:cf /D_CRT_SECURE_NO_WARNINGS /I"%VULKAN_SDK%\Include"
"%VULKAN_SDK%\Bin\glslc.exe" -O -mfmt=c test\work.comp -o build\work.inc || exit /b 1
rc /nologo /dDRIVER /fo build\driver.res version.rc || exit /b 1
rc /nologo /fo build\server.res version.rc || exit /b 1
cl %CFLAGS% /LD icd.c build\driver.res /Fobuild\ /Febuild\wlink_vk.dll /link /guard:cf /DYNAMICBASE /NXCOMPAT /DEF:wlink_vk.def || exit /b 1
copy /y wlink_vk.json build\ >nul
cl %CFLAGS% server.c build\server.res /Fobuild\ /Febuild\wlink-gpu-server.exe /link /guard:cf /DYNAMICBASE /NXCOMPAT "%VULKAN_SDK%\Lib\vulkan-1.lib" || exit /b 1
cl %CFLAGS% /Ibuild test\compute.c /Fobuild\ /Febuild\wlink-gpu-compute-test.exe /link "%VULKAN_SDK%\Lib\vulkan-1.lib" || exit /b 1
cl %CFLAGS% test\surface.c /Fobuild\ /Febuild\wlink-gpu-surface-test.exe /link "%VULKAN_SDK%\Lib\vulkan-1.lib" user32.lib || exit /b 1
echo Built native\remote-gpu\build
