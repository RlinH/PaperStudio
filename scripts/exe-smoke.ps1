param([string]$ExecutableName = 'PaperStudio.exe')
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if ($ExecutableName -notmatch '^PaperStudio(?:-[\w-]+)?\.exe$') { throw 'Expected a PaperStudio EXE filename' }
$exe = Join-Path (Join-Path $workspace 'dist') $ExecutableName
$testRoot = Join-Path $workspace ('.artifacts/exe-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $testRoot -Force | Out-Null
$probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$probe.Start()
$port = $probe.LocalEndpoint.Port
$probe.Stop()
$env:PAPERSTUDIO_DATA_DIR = Join-Path $testRoot 'data'
$env:PAPERSTUDIO_APP_CACHE = Join-Path $testRoot 'app'
$env:PAPERSTUDIO_PORT = [string] $port
$env:PAPERSTUDIO_AGENT_TOKEN = [Guid]::NewGuid().ToString('N')

function Test-Launch($ExpectedProjectId, $SharedBrowser) {
    $launcher = $null
    $heldPort = $null
    try {
        if ($SharedBrowser) {
            $heldPort = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
            $heldPort.Start()
        }
        $launcher = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru
        if ($SharedBrowser) {
            Start-Sleep -Milliseconds 900
            if ($launcher.HasExited) { throw 'Launcher did not wait for the loopback port' }
            $heldPort.Stop()
        }
        $origin = "http://127.0.0.1:$port"
        $deadline = (Get-Date).AddSeconds(25)
        $browser = $null
        do {
            if ($launcher.HasExited) { throw 'Launcher exited before opening PaperStudio' }
            if ($SharedBrowser) {
                try {
                    $null = Invoke-WebRequest -UseBasicParsing -Uri $origin -TimeoutSec 1
                    $browser = $SharedBrowser
                    break
                } catch {
                    Start-Sleep -Milliseconds 250
                    continue
                }
            }
            $localNode = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($launcher.Id) AND Name='node.exe'"
            if ($localNode) {
                $ownBrowser = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($localNode.ProcessId)" |
                    Where-Object { $_.Name -in @('msedge.exe','chrome.exe') } | Select-Object -First 1
                if ($ownBrowser) {
                    $browser = Get-Process -Id $ownBrowser.ProcessId -ErrorAction SilentlyContinue
                    if ($browser -and $browser.MainWindowHandle -ne 0) { break }
                }
            }
            Start-Sleep -Milliseconds 250
        } while ((Get-Date) -lt $deadline)
        if (!$browser -or $browser.MainWindowHandle -eq 0) { throw 'PaperStudio desktop window did not appear' }
        foreach ($route in @('/', '/app.css', '/vendor/monaco/loader.js', '/vendor/pdf/build/pdf.worker.min.mjs')) {
            $result = Invoke-WebRequest -UseBasicParsing -Uri ($origin + $route) -TimeoutSec 10
            if ($result.StatusCode -ne 200 -or !$result.RawContentLength) { throw "Startup asset unavailable $route" }
        }
        $iconTypes = @{'/app-ios.ico' = 'image/x-icon'; '/favicon.ico' = 'image/x-icon'; '/app-ios.png' = 'image/png'}
        foreach ($route in $iconTypes.Keys) {
            $image = Invoke-WebRequest -UseBasicParsing -Uri ($origin + $route) -TimeoutSec 10
            if ($image.Headers['Content-Type'] -ne $iconTypes[$route] -or !$image.RawContentLength) {
                throw "Invalid favicon response $route"
            }
        }
        $headers = @{ Authorization = 'Bearer ' + $env:PAPERSTUDIO_AGENT_TOKEN }
        $deadline = (Get-Date).AddSeconds(12)
        do {
            $projects = Invoke-RestMethod -Uri "$origin/api/v1/projects" -Headers $headers -TimeoutSec 10
            if ($ExpectedProjectId) { break }
            if ($projects.Count -eq 1) {
                $script:showcaseId = $projects[0].id
                $candidates = Invoke-RestMethod -Uri "$origin/api/v1/candidates?projectId=$script:showcaseId" -Headers $headers -TimeoutSec 10
                if ($candidates.Count -eq 3) { break }
            }
            Start-Sleep -Milliseconds 200
        } while ((Get-Date) -lt $deadline)
        if ($ExpectedProjectId) {
            if ($projects.Count -ne 2 -or $projects.id -notcontains $script:showcaseId) { throw 'Relaunch duplicated or replaced the showcase' }
            if ($projects.id -notcontains $ExpectedProjectId) { throw 'The project was not available after relaunch' }
            $pdf = Invoke-WebRequest -UseBasicParsing -Uri "$origin/api/v1/projects/$ExpectedProjectId/pdf" -Headers $headers -TimeoutSec 10
            if ($pdf.Headers['Content-Type'] -notmatch 'application/pdf' -or $pdf.RawContentLength -lt 1000) {
                throw 'The PDF was not available after relaunch'
            }
        } elseif ($projects.Count -ne 1 -or $candidates.Count -ne 3) {
            throw 'First launch did not load the offline showcase with three candidates'
        }
        if ($SharedBrowser) {
            Start-Sleep -Seconds 3
            if ($launcher.HasExited) { throw 'Chromium handoff stopped the service while the window was open' }
            $debugPort = Get-Content -LiteralPath (Join-Path $env:PAPERSTUDIO_DATA_DIR 'browser-profile/DevToolsActivePort') -TotalCount 1
            $debug = "http://127.0.0.1:$debugPort/json"
            $targets = Invoke-RestMethod -Uri "$debug/list" -TimeoutSec 5
            $window = $targets | Where-Object { $_.type -eq 'page' -and $_.url.StartsWith("$origin/") } | Select-Object -First 1
            if (!$window) { throw 'Could not identify the PaperStudio window in the shared browser' }
            $null = Invoke-WebRequest -UseBasicParsing -Uri "$debug/close/$($window.id)" -TimeoutSec 5
        } elseif (!$browser.CloseMainWindow()) { throw 'Could not close the test window' }
        if (!$launcher.WaitForExit(18000)) { throw 'Launcher also needs to exit after the window closes' }
        if ($launcher.ExitCode -ne 0) { throw "Launcher exited with status $($launcher.ExitCode)" }
        if ($SharedBrowser -and $SharedBrowser.HasExited) { throw 'Closing PaperStudio also closed the shared browser' }
    } finally {
        if ($heldPort) { $heldPort.Stop() }
        if ($launcher -and !$launcher.HasExited) {
            try { & taskkill.exe /PID $launcher.Id /T /F 2>$null | Out-Null } catch { }
        }
    }
}

Test-Launch
$programs = @(Get-ChildItem -LiteralPath $env:PAPERSTUDIO_APP_CACHE -Directory)
if ($programs.Count -ne 1) { throw 'Expected one extracted application payload' }
$env:PAPERSTUDIO_SMOKE_PROGRAM = $programs[0].FullName
$id = @'
import {join} from 'node:path';
import {cp} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
const program = process.env.PAPERSTUDIO_SMOKE_PROGRAM;
const data = process.env.PAPERSTUDIO_DATA_DIR;
const {ProjectStore} = await import(pathToFileURL(join(program, 'src/project.mjs')));
const copied = join(data, 'smoke-project');
await cp(join(program, 'examples/two-column'), copied, {recursive: true});
const projects = new ProjectStore(data);
const project = await projects.importFolder(copied);
const built = await projects.compile(project.id);
if (built.status !== 'ok') throw new Error(built.log);
console.log(project.id);
'@ | node.exe --input-type=module -
if ($LASTEXITCODE -ne 0 -or !$id) { throw 'Could not compile example from the embedded application payload' }
Test-Launch $id
$edge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'
if (Test-Path -LiteralPath $edge) {
    $env:PAPERSTUDIO_BROWSER = $edge
    $profile = Join-Path $env:PAPERSTUDIO_DATA_DIR 'browser-profile'
    $shared = Start-Process -FilePath $edge -ArgumentList @('--no-first-run','--disable-background-networking','--disable-sync','--remote-debugging-port=0',"--user-data-dir=`"$profile`"",'--app=about:blank') -WindowStyle Hidden -PassThru
    try {
        $deadline = (Get-Date).AddSeconds(10)
        do {
            $shared.Refresh()
            if ($shared.HasExited) { throw 'Shared test browser exited before startup' }
            if ($shared.MainWindowHandle -ne 0) { break }
            Start-Sleep -Milliseconds 200
        } while ((Get-Date) -lt $deadline)
        if ($shared.MainWindowHandle -eq 0) { throw 'Shared test browser did not show its window' }
        Test-Launch $id $shared
        'Chromium handoff and transient loopback port retry passed on the first click.'
    } finally {
        if (!$shared.HasExited -and (!$shared.CloseMainWindow() -or !$shared.WaitForExit(5000))) { $shared.Kill() }
    }
}
$after = @(Get-ChildItem -LiteralPath $env:PAPERSTUDIO_APP_CACHE -Directory)
if ($after.Count -ne 1 -or $after[0].FullName -ne $programs[0].FullName) { throw 'Launcher did not reuse the extracted application' }
'PaperStudio.exe opened its browser window, served local assets, compiled an example, retained it on relaunch, and shut down with the window.'
