# Start the DeepSeek Harness Web UI and write its listen URL to stdout.
# Usage: $url = .\start.ps1
# Project Hub runs this launcher with --foreground to enable the Web upgrade panel.
$ErrorActionPreference = 'Stop'
$repoRoot = $PSScriptRoot
if ([string]::IsNullOrEmpty($repoRoot)) {
  $repoRoot = (Get-Location).Path
}
$launcher = Join-Path $repoRoot 'scripts\start-web.ts'
if (-not (Test-Path -LiteralPath $launcher)) {
  throw "start-web.ts not found at $launcher"
}
Set-Location $repoRoot
$localNode = 'D:\env\nodejs\node-v24.23.0-win-x64\node.exe'
$nodeExe = 'node'
$originalPath = $env:Path
try {
  if (Test-Path -LiteralPath $localNode -PathType Leaf) {
    $nodeExe = $localNode
    $env:Path = (Split-Path -Parent $localNode) + ';' + $originalPath
  }
  & $nodeExe --import tsx/esm $launcher @args
  $exitCode = $LASTEXITCODE
} finally {
  $env:Path = $originalPath
}
exit $exitCode
