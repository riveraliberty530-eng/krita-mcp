$ErrorActionPreference = 'Stop'

# Generate both sides from the same schema before copying the extension.
& (Join-Path $PSScriptRoot 'launch-server.ps1') --write-schemas
if ($LASTEXITCODE -ne 0) { throw 'Generating Krita tool schemas failed.' }

$sourceRoot = Join-Path (Split-Path -Parent $PSScriptRoot) 'krita-extension'
$targetRoot = Join-Path $env:APPDATA 'krita\pykrita'
$sourcePackage = Join-Path $sourceRoot 'krita_mcp_bridge'
$targetPackage = Join-Path $targetRoot 'krita_mcp_bridge'
$sourceDesktop = Join-Path $sourceRoot 'kritapykrita_krita_mcp_bridge.desktop'
$targetDesktop = Join-Path $targetRoot 'kritapykrita_krita_mcp_bridge.desktop'

New-Item -ItemType Directory -Force -Path $targetRoot | Out-Null
New-Item -ItemType Directory -Force -Path $targetPackage | Out-Null
Copy-Item -LiteralPath (Join-Path $sourcePackage '__init__.py') -Destination (Join-Path $targetPackage '__init__.py') -Force
Copy-Item -LiteralPath (Join-Path $sourcePackage 'bridge.py') -Destination (Join-Path $targetPackage 'bridge.py') -Force
Copy-Item -LiteralPath (Join-Path $sourcePackage 'tool-schemas.json') -Destination (Join-Path $targetPackage 'tool-schemas.json') -Force
Copy-Item -LiteralPath $sourceDesktop -Destination $targetDesktop -Force

Write-Output "Installed Krita MCP Bridge into $targetRoot"
Write-Output 'This installer does not remove or edit any other Krita plugin.'

$running = @(Get-Process krita -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  Write-Output 'Krita is running, so its configuration was not edited. Enable Krita MCP Bridge in Settings > Configure Krita > Python Plugin Manager, or close Krita and rerun this installer.'
  exit 0
}

$configPath = Join-Path $env:LOCALAPPDATA 'kritarc'
$key = 'enable_krita_mcp_bridge'
if (Test-Path -LiteralPath $configPath) {
  $lines = [System.Collections.Generic.List[string]](Get-Content -LiteralPath $configPath)
} else {
  $lines = [System.Collections.Generic.List[string]]@()
}

$sectionStart = -1
for ($index = 0; $index -lt $lines.Count; $index++) {
  if ($lines[$index].Trim() -eq '[python]') { $sectionStart = $index; break }
}

if ($sectionStart -lt 0) {
  if ($lines.Count -gt 0 -and $lines[$lines.Count - 1].Trim() -ne '') { $lines.Add('') }
  $lines.Add('[python]')
  $lines.Add("$key=true")
} else {
  $sectionEnd = $lines.Count
  for ($index = $sectionStart + 1; $index -lt $lines.Count; $index++) {
    if ($lines[$index].TrimStart().StartsWith('[')) { $sectionEnd = $index; break }
  }
  $existing = -1
  for ($index = $sectionStart + 1; $index -lt $sectionEnd; $index++) {
    if ($lines[$index] -match "^\s*$key\s*=") { $existing = $index; break }
  }
  if ($existing -ge 0) { $lines[$existing] = "$key=true" }
  else { $lines.Insert($sectionStart + 1, "$key=true") }
}

[System.IO.File]::WriteAllLines($configPath, $lines, [System.Text.UTF8Encoding]::new($false))
Write-Output "Enabled $key in $configPath. Start Krita to load the bridge."
Write-Output 'If another Krita bridge already listens on localhost:43177, disable that plugin before starting Krita.'
