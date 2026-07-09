<#
  Warzone Reforged FX - packaging script
  Assembles the compiled .spv files (from dist\spv\, produced by build.ps1) into
  the distributable mod archive dist\WarzoneReforgedFX.wz .

  A .wz mod is a plain ZIP whose files mirror the game's own layout; the engine
  overlays these over base.wz at the matching paths (shaders/vk/...), so no core
  game file is modified.
#>
param(
  [string]$ModName = 'WarzoneReforgedFX'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$spv  = Join-Path $root 'dist\spv'
$wz   = Join-Path $root ("dist\{0}.wz" -f $ModName)

$entries = @{
  'world_to_screen.frag.spv'      = 'shaders/vk/world_to_screen.frag.spv'
  'tcmask_instanced.frag.spv'     = 'shaders/vk/tcmask_instanced.frag.spv'
  'terrain_combined_high.frag.spv'= 'shaders/vk/terrain_combined_high.frag.spv'
  'terrain_water_high.frag.spv'   = 'shaders/vk/terrain_water_high.frag.spv'
  'skybox.frag.spv'               = 'shaders/vk/skybox.frag.spv'
}

if (Test-Path $wz) { Remove-Item $wz -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($wz, 'Create')
try {
  foreach ($k in $entries.Keys) {
    $file = Join-Path $spv $k
    if (-not (Test-Path $file)) { throw "missing $file - run build.ps1 first" }
    $e = $zip.CreateEntry($entries[$k])   # forward-slash names for PhysFS
    $s = $e.Open(); $b = [System.IO.File]::ReadAllBytes($file); $s.Write($b,0,$b.Length); $s.Close()
    Write-Host ("  + " + $entries[$k])
  }
}
finally { $zip.Dispose() }
Write-Host "`nBuilt $wz" -ForegroundColor Green
Write-Host "Install: copy it into  %APPDATA%\Warzone 2100 Project\Warzone 2100\mods\<version>\global\"
Write-Host "Launch : warzone2100.exe --mod=$ModName.wz"
