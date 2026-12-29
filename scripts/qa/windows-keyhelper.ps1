# Checks the Windows key helper as far as a computer without Windows Hello allows: the encrypted key store, the answers on its pipe, and
# the pairing window in each state, with a picture of each. The pictures show made-up values. vendor/keyhelper must be built.
param([Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
$helper = (Resolve-Path "$PSScriptRoot/../../vendor/keyhelper/agetor-keyhelper.exe").Path
New-Item -ItemType Directory -Force $Out | Out-Null
$Out = (Resolve-Path $Out).Path

& $helper selftest | Out-Host # a program without a console is waited for only when its output is read
if ($LASTEXITCODE -ne 0) { throw "selftest ended with $LASTEXITCODE" }

# The same core key from two processes, and no registry key before the first phone.
$status = 1..2 | ForEach-Object { '{"id":1,"cmd":"status"}' | & $helper | ConvertFrom-Json }
if (-not $status[0].ok -or $status[0].result.corePub.Length -ne 64) { throw "status failed: $($status[0] | ConvertTo-Json)" }
if ($status[0].result.corePub -ne $status[1].result.corePub) { throw 'the core key changed between two starts' }
if ($status[0].result.keyStore -ne 'windows-hello' -or $null -ne $status[0].result.registryPub) { throw 'status names the wrong keys' }
Write-Host 'status ok: the core key stays the same'

Add-Type -AssemblyName System.Drawing, System.Windows.Forms
foreach ($state in 'code', 'new') {
  $p = Start-Process $helper -ArgumentList 'preview', $state -PassThru
  try {
    $deadline = (Get-Date).AddSeconds(15)
    do { Start-Sleep -Milliseconds 250; $p.Refresh() } until ($p.HasExited -or $p.MainWindowTitle -or (Get-Date) -gt $deadline)
    if ($p.HasExited -or $p.MainWindowTitle -ne 'Pair a Phone') { throw "no window for '$state'" }
    Start-Sleep 1
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $image = [System.Drawing.Bitmap]::new($b.Width, $b.Height)
    [System.Drawing.Graphics]::FromImage($image).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $image.Save("$Out/$state.png")
    Write-Host "window ok: $state"
  } finally {
    if (-not $p.HasExited) { $p.Kill() }
  }
}
