<#
  Warzone Reforged FX - shader build script
  Compiles the modified GLSL sources to SPIR-V (Vulkan) via glslangValidator,
  writing the .spv files into ..\dist\spv\ . Then run pack.ps1 to assemble the .wz.

  Requires glslangValidator (from the Vulkan SDK, or the standalone glslang release).
  Pass -Glslang <path> if it is not on PATH.
#>
param(
  [string]$Glslang = 'glslangValidator'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src  = Join-Path $root 'shaders\src'
$inc  = Join-Path $src  'vkinc'
$out  = Join-Path $root 'dist\spv'
New-Item -ItemType Directory -Force $out | Out-Null

# resolve glslang: use -Glslang, else PATH, else the standalone glslang under the user's toolchain
if (-not (Get-Command $Glslang -ErrorAction SilentlyContinue)) {
  $fallback = 'C:\Users\chrizzo\wz-tonemap\tools\glslang\bin\glslangValidator.exe'
  if (Test-Path $fallback) { $Glslang = $fallback }
  else { throw "glslangValidator not found. Install the Vulkan SDK or pass -Glslang <path>." }
}
Write-Host "glslang: $Glslang" -ForegroundColor Cyan

function Compile($srcFile, $outFile, $defs, $useInc) {
  $a = @('-V','--target-env','vulkan1.0')
  if ($useInc) { $a += "-I$inc" }
  $a += $defs
  $a += @('-S','frag', $srcFile, '-o', $outFile)
  & $Glslang @a
  if ($LASTEXITCODE -ne 0) { throw "compile failed: $srcFile" }
  Write-Host ("  OK  " + (Split-Path $outFile -Leaf))
}

# 1) present pass (world_to_screen): AgX + full post-FX + god rays + lens flare
$present = @(
  '-DTONEMAP_AGX','-DEXPOSURE=1.1',
  '-DBLOOM','-DBLOOM_THRESHOLD=0.35','-DBLOOM_INTENSITY=2.0','-DBLOOM_RADIUS=28',
  '-DSHARPEN','-DSHARPEN_AMOUNT=0.6',
  '-DGRADE','-DSATURATION=1.06','-DCONTRAST=1.05',
  '-DSPLITTONE',
  '-DVIGNETTE','-DVIGNETTE_STRENGTH=0.28','-DVIGNETTE_START=0.55',
  '-DDITHER',
  '-DGODRAYS',
  '-DLENSFLARE'
)
Compile (Join-Path $src 'world_to_screen_vk.frag') (Join-Path $out 'world_to_screen.frag.spv') $present $false

# 2) scene shaders (need the vkinc include path)
Compile (Join-Path $inc 'tcmask_instanced_enhanced.frag')      (Join-Path $out 'tcmask_instanced.frag.spv')      @() $true
Compile (Join-Path $inc 'terrain_combined_high_enhanced.frag') (Join-Path $out 'terrain_combined_high.frag.spv') @() $true
Compile (Join-Path $inc 'terrain_water_high_enhanced.frag')    (Join-Path $out 'terrain_water_high.frag.spv')    @() $true

# 3) skybox (procedural clouds)
Compile (Join-Path $inc 'skybox_enhanced.frag') (Join-Path $out 'skybox.frag.spv') @('-DSKY_CLOUDS') $false

Write-Host "`nAll shaders compiled to $out" -ForegroundColor Green
Write-Host "Next: .\build\pack.ps1"
