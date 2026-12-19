param([switch]$Browser)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..')
if (!(Test-Path -LiteralPath 'public/app.css') -or !(Test-Path -LiteralPath 'node_modules/pdfjs-dist/build/pdf.min.mjs')) {
    throw '缺少本地依赖。请先运行 scripts/install.ps1。'
}
if ($Browser) { & node src/server.mjs }
else { & node src/server.mjs --desktop }
exit $LASTEXITCODE
