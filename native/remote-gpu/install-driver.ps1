# Installs (or with -Uninstall removes) the W-Link Vulkan driver from a source build, as W-Link Client's "Install driver"
# does: build\wlink_vk.dll and .json go to %ProgramFiles%\W-Link\remote-gpu, where only administrators can change them
# (every Vulkan app loads the driver, also those that run as administrator), and the .json is registered under
# HKLM\SOFTWARE\Khronos\Vulkan\Drivers. Run it in a PowerShell opened as administrator.
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
if (-not (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in a PowerShell opened as administrator.'
}
$dir = Join-Path $env:ProgramFiles 'W-Link\remote-gpu'
$manifest = Join-Path $dir 'wlink_vk.json'
$key = 'HKLM:\SOFTWARE\Khronos\Vulkan\Drivers'
if (Test-Path $key) { Remove-ItemProperty -Path $key -Name $manifest -ErrorAction SilentlyContinue }
if ($Uninstall) {
  if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
  Write-Output 'W-Link Vulkan driver removed.'
  return
}
$build = Join-Path $PSScriptRoot 'build'
New-Item -ItemType Directory -Force $dir | Out-Null
foreach ($file in 'wlink_vk.dll', 'wlink_vk.json') {
  $source = Join-Path $build $file
  if (-not (Test-Path $source)) { throw "$source is missing: run build.cmd first." }
  Copy-Item -LiteralPath $source -Destination (Join-Path $dir $file) -Force
}
if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
New-ItemProperty -Path $key -Name $manifest -Value 0 -PropertyType DWord -Force | Out-Null
Write-Output "W-Link Vulkan driver installed: $manifest"
