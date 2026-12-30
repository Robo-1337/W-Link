# Installs ASUS Fan Control for this user: %LOCALAPPDATA%\AsusFanControl, Start menu and desktop shortcuts, and starts it.
$dir = Join-Path $env:LOCALAPPDATA 'AsusFanControl'
New-Item -ItemType Directory -Force $dir | Out-Null
# Ask a running copy to close properly (fan and power plan back, its link to ASUS's fan service released);
# force-closing it can leave ASUS's service unresponsive for minutes, so that is only the fallback.
& (Join-Path $PSScriptRoot 'afc.exe') --exit | Out-Null
Get-Process AsusFanControl -ErrorAction SilentlyContinue | Stop-Process -Force
Copy-Item (Join-Path $PSScriptRoot 'AsusFanControl.exe'), (Join-Path $PSScriptRoot 'afc.exe') $dir -Force
$exe = Join-Path $dir 'AsusFanControl.exe'
# Start on Balanced (Windows' own behaviour) until the user picks another profile.
& (Join-Path $dir 'afc.exe') --profile balanced | Out-Null
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) {
  $link = $shell.CreateShortcut((Join-Path $folder 'ASUS Fan Control.lnk'))
  $link.TargetPath = $exe
  $link.WorkingDirectory = $dir
  $link.Description = 'Temperature, fan level and cooling profiles for this ASUS laptop'
  $link.Save()
}
# Explorer starts it, so it runs on its own and not as part of this job.
Start-Process explorer.exe -ArgumentList "`"$exe`""
Start-Sleep 3
Get-Process AsusFanControl -ErrorAction SilentlyContinue | Select-Object Id, MainWindowTitle | Format-Table -AutoSize
"installed: $exe"
