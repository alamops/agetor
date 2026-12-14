# Installs the Agetor CLI on Windows.
#
#   irm https://github.com/alamops/agetor/releases/latest/download/install.ps1 | iex
#
# The binary is `agetor-cli-windows-x64.exe`; its `.sha256` sidecar is verified
# before the file is moved into place. Installs to
# %LOCALAPPDATA%\Agetor\bin and adds that directory to the user PATH.
$ErrorActionPreference = "Stop"

$repo = "https://github.com/alamops/agetor/releases/latest/download"
$asset = "agetor-cli-windows-x64.exe"
$installDir = Join-Path $env:LOCALAPPDATA "Agetor\bin"
$tmp = Join-Path $env:TEMP ("agetor-install-" + [guid]::NewGuid().ToString("N"))

New-Item -ItemType Directory -Force -Path $tmp, $installDir | Out-Null
try {
  Write-Host "Downloading $asset ..."
  Invoke-WebRequest -UseBasicParsing -Uri "$repo/$asset" -OutFile (Join-Path $tmp $asset)
  Invoke-WebRequest -UseBasicParsing -Uri "$repo/$asset.sha256" -OutFile (Join-Path $tmp "$asset.sha256")

  $expected = ((Get-Content (Join-Path $tmp "$asset.sha256") -Raw).Trim() -split "\s+")[0]
  $actual = (Get-FileHash (Join-Path $tmp $asset) -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($expected.ToLowerInvariant() -ne $actual) {
    throw "SHA-256 mismatch: expected $expected, got $actual"
  }

  # The standalone binary launches its SQLite worker from a real file next to
  # itself. Verify and install it too.
  Write-Host "Downloading core-worker.js ..."
  Invoke-WebRequest -UseBasicParsing -Uri "$repo/core-worker.js" -OutFile (Join-Path $tmp "core-worker.js")
  Invoke-WebRequest -UseBasicParsing -Uri "$repo/core-worker.js.sha256" -OutFile (Join-Path $tmp "core-worker.js.sha256")
  $workerExpected = ((Get-Content (Join-Path $tmp "core-worker.js.sha256") -Raw).Trim() -split "\s+")[0]
  $workerActual = (Get-FileHash (Join-Path $tmp "core-worker.js") -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($workerExpected.ToLowerInvariant() -ne $workerActual) {
    throw "core-worker.js SHA-256 mismatch: expected $workerExpected, got $workerActual"
  }
  Move-Item -Force (Join-Path $tmp "core-worker.js") (Join-Path $installDir "agetor-core-worker.js")

  $target = Join-Path $installDir "agetor.exe"
  Move-Item -Force (Join-Path $tmp $asset) $target
  Write-Host "Installed $target"

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (($userPath -split ";") -notcontains $installDir) {
    [Environment]::SetEnvironmentVariable("Path", ($userPath.TrimEnd(";") + ";" + $installDir), "User")
    Write-Host "Added $installDir to the user PATH (open a new terminal)."
  }
  & $target --version
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
