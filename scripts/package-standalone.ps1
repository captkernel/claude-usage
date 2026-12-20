# Builds dist\ClaudeUsage\ClaudeUsage.exe inside this repo, without electron-builder
# (electron-builder's winCodeSign step needs Developer Mode or admin on Windows).
# The Electron runtime is copied from this repo's node_modules (run `npm install` first).
# Optional: -Dest <folder> to build somewhere else.
param([string]$Dest)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $Dest) { $Dest = Join-Path $root 'dist\ClaudeUsage' }
$electron = Join-Path $root 'node_modules\electron\dist'
$haveRuntime = Test-Path (Join-Path $electron 'electron.exe')
$installed = Test-Path (Join-Path $Dest 'ClaudeUsage.exe')
if (-not $haveRuntime -and -not $installed) { throw "No Electron runtime found. Run npm install first." }

# Refuse to touch the folder while a copy is running from it.
$running = Get-CimInstance Win32_Process -Filter "Name='ClaudeUsage.exe'" | Where-Object { $_.ExecutablePath -like "$Dest*" }
if ($running) { throw "ClaudeUsage.exe is running from $Dest - quit it from the tray first." }

if ($haveRuntime) {
  if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
  New-Item -ItemType Directory -Force $Dest | Out-Null
  robocopy $electron $Dest /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 /XF default_app.asar | Out-Null
  Rename-Item (Join-Path $Dest 'electron.exe') 'ClaudeUsage.exe'
} else {
  # No Electron in node_modules, but the existing build carries its own runtime:
  # keep it and replace only the app code.
  Write-Host "No Electron runtime found - keeping the existing one, updating app code only."
}

$appDir = Join-Path $Dest 'resources\app'
New-Item -ItemType Directory -Force $appDir | Out-Null
Copy-Item (Join-Path $root 'package.json') $appDir -Force
# /MIR so files deleted from src do not linger in the build.
robocopy (Join-Path $root 'src') (Join-Path $appDir 'src') /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null

if (-not (Test-Path (Join-Path $appDir 'src\main.js'))) { throw "Packaging failed: src\main.js missing" }
Write-Host "Standalone app ready: $(Join-Path $Dest 'ClaudeUsage.exe')"
