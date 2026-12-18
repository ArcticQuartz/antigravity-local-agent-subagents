$ErrorActionPreference = 'Stop'

$sourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$targetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\local-agent-subagents'

Write-Host "Installing local-agent-subagents plugin to: $targetDir"
New-Item -ItemType Directory -Path $targetDir -Force | Out-Null

$items = @('plugin.json', 'mcp_config.json', 'README.md', 'README.zh-CN.md', 'LICENSE', 'assets', 'agents', 'skills', 'rules', 'sidecars')
foreach ($item in $items) {
  $src = Join-Path $sourceDir $item
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination $targetDir -Recurse -Force
  }
}

$targetServer = Join-Path $targetDir 'server'
New-Item -ItemType Directory -Path $targetServer -Force | Out-Null
foreach ($sub in @('package.json', 'package-lock.json', 'index.mjs', 'lib')) {
  $src = Join-Path $sourceDir "server\$sub"
  if (Test-Path $src) {
    Copy-Item -Path $src -Destination $targetServer -Recurse -Force
  }
}

Write-Host "Installing MCP server dependencies..."
Push-Location $targetServer
try {
  npm install --omit=dev --no-audit --no-fund
} finally {
  Pop-Location
}

Write-Host ""
Write-Host "Done! Plugin installed to $targetDir"
Write-Host "Antigravity will load 'local-agent-subagents' automatically (restart or refresh the app if needed)."
