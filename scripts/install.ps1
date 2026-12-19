$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
& node scripts/check.mjs
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& npm.cmd run build
exit $LASTEXITCODE
