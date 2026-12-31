[CmdletBinding()]
param([switch]$Down, [switch]$Build, [switch]$Acceptance)

$ErrorActionPreference = 'Stop'
$restoreServices = $false
Push-Location (Join-Path $PSScriptRoot '..')
try {
    if (!(Test-Path .env)) { Copy-Item .env.example .env }
    if (!(Test-Path .local)) { New-Item -ItemType Directory .local | Out-Null }
    $wslArgs = @('-d','Ubuntu','-u','root','--')
    $compose = @('docker','compose','-f','compose.yaml')
    $baseCompose = $compose
    $keeper = $null
    if (Test-Path .local/wsl.pid) {
        $keeperId = [int](Get-Content .local/wsl.pid)
        $keeper = Get-CimInstance Win32_Process -Filter "ProcessId=$keeperId" |
            Where-Object { $_.Name -eq 'wsl.exe' -and $_.CommandLine.EndsWith('-d Ubuntu -u root -- sleep infinity') }
    }
    if ($Down) {
        wsl.exe @wslArgs @compose down --timeout 8
        if ($LASTEXITCODE) { throw 'Compose shutdown failed' }
        if ($keeper) { Stop-Process -Id $keeper.ProcessId }
        return
    }
    wsl.exe @wslArgs docker compose version
    if ($LASTEXITCODE) { throw 'Docker Compose is required inside Ubuntu on WSL 2.' }
    wsl.exe @wslArgs docker info --format '{{.ServerVersion}}'
    if ($LASTEXITCODE) { throw 'Start Docker Engine in Ubuntu first.' }
    if ($Acceptance) {
        $restoreServices = $true
        $env:HARBOR_SCANNER = '1'
        $env:HARBOR_TEST_ADMIN = "qa-$([guid]::NewGuid())@example.test"
        "services:`n  api:`n    environment:`n      DEV_ADMIN: $env:HARBOR_TEST_ADMIN" | Set-Content -Encoding ascii .local/admin.yaml
        $compose += @('-f','compose.test.yaml','-f','.local/admin.yaml')
    }
    wsl.exe @wslArgs docker image inspect harbor-local:dev --format '{{.Id}}' 2>$null
    if ($Build -or $LASTEXITCODE) {
        wsl.exe @wslArgs @compose build api
        if ($LASTEXITCODE) { throw 'Image build failed' }
    }
    # On a cold WSL boot Docker may restart existing API containers while
    # DynamoDB is still binding its socket. Let the dependencies settle first.
    wsl.exe @wslArgs @compose up --no-build --wait --wait-timeout 120 db minio
    if ($LASTEXITCODE) { throw 'Local storage startup failed.' }
    wsl.exe @wslArgs @compose up --no-build --wait --wait-timeout 300
    if ($LASTEXITCODE) {
        Write-Warning 'Checking startup once more after the container restart window.'
        Start-Sleep -Seconds 5
        wsl.exe @wslArgs @compose up --no-build --wait --wait-timeout 60
    }
    if ($LASTEXITCODE) { throw 'Inspect the Compose service logs for startup failures.' }
    # WSL can end a systemd-only session after its last foreground process exits.
    if (!$keeper) {
        $hold = Start-Process -FilePath wsl.exe -ArgumentList '-d Ubuntu -u root -- sleep infinity' -WindowStyle Hidden -PassThru
        $hold.Id | Set-Content .local/wsl.pid
    }
    if ($Acceptance) {
        pnpm e2e --workers=2
        if ($LASTEXITCODE) { throw 'Browser tests failed' }
    }
} finally {
    $restoreFailed = $false
    if ($restoreServices) {
        # Remove the scanner fixture and temporary admin assignment on success or failure.
        wsl.exe @wslArgs @baseCompose up --no-build --wait --wait-timeout 300
        $restoreFailed = $LASTEXITCODE -ne 0
        Remove-Item Env:HARBOR_SCANNER,Env:HARBOR_TEST_ADMIN -ErrorAction SilentlyContinue
        Remove-Item .local/admin.yaml -ErrorAction SilentlyContinue
    }
    Pop-Location
    if ($restoreFailed) { throw 'Run scripts/local.ps1 again to restore the normal local services.' }
}
Write-Host 'Harbor is ready at http://localhost:3000'
