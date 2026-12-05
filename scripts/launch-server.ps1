$ErrorActionPreference = 'Stop'

$node = $env:KRITA_MCP_NODE
if (-not $node) {
  $command = Get-Command node -ErrorAction SilentlyContinue
  if ($command) { $node = $command.Source }
}
if (-not $node) {
  throw 'Node.js 18 or newer is required. Install Node.js, or set KRITA_MCP_NODE to node.exe.'
}

$server = Join-Path $PSScriptRoot 'server.mjs'
& $node $server @args
exit $LASTEXITCODE
