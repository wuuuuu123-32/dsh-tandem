param([string]$TargetDir = "")
$ErrorActionPreference = "Stop"
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $src
if (-not $TargetDir) { $TargetDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\tandem-codex" }
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
Get-ChildItem $src -Recurse -File | Where-Object { $_.Name -ne "install-agy.ps1" } | ForEach-Object {
    $rel = $_.FullName.Substring($src.Length + 1)
    $dst = Join-Path $TargetDir $rel
    New-Item -ItemType Directory -Force -Path (Split-Path $dst) | Out-Null
    Copy-Item $_.FullName $dst -Force
    if ($_.Name -eq "mcp_config.json") {
        $txt = (Get-Content -Raw -Encoding UTF8 $dst).Replace("__PLUGIN_ROOT__", ($TargetDir -replace '\\', '/'))
        [IO.File]::WriteAllText($dst, $txt, [System.Text.UTF8Encoding]::new($false))
    }
}
Write-Host "Installed tandem-codex AGY plugin -> $TargetDir" -ForegroundColor Green
Write-Host "Hint: set env AGY_TANDEM_DIR=$repoRoot if upstream index.js lives here." -ForegroundColor Yellow
