# Agetor's Windows notification helper.
#
# The macOS app ships a signed UNUserNotificationCenter helper; Windows has no
# equivalent for an unpackaged Win32 app, so this script uses the WinRT toast
# API directly (Windows 10/11), registers an AppUserModelID under the app's
# identifier, and keeps a small JSON state file so a task's entry can be
# replaced or removed by the same id the macOS helper uses.
#
# Contract (mirrors native/notifier/notifier.swift, see src/bun/notifier.ts):
#   --title <t> --message <m> [--subtitle <s>] [--url <u>] [--silent]
#   [--id <id>] [--kind <kind>] [--urgency <u>] [--sound-over <u>]...
#   --remove --id <id> --url <u> [--if-kind <kind>]...
#   --list
# Stdout acks: `posted <id>`, `removed <n>`, and a first `agetor-notifier list`
# line followed by one URL per entry. Exit 2 = notification permission/API
# denied; exit 1 = any other failure.

$ErrorActionPreference = "Stop"
$AppId = "sh.alamops.agetor"
$Group = "agetor"
$StateDir = Join-Path $env:LOCALAPPDATA "Agetor"
$StateFile = Join-Path $StateDir "notifier-state.json"

function Write-State($entries) {
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  $json = ConvertTo-Json -InputObject @($entries) -Compress -Depth 5
  if ($entries.Count -eq 0) { $json = "[]" }
  [IO.File]::WriteAllText($StateFile, $json, (New-Object Text.UTF8Encoding($false)))
}

function Read-State {
  if (-not (Test-Path $StateFile)) { return @() }
  try {
    $raw = Get-Content -Raw -Path $StateFile
    if ([string]::IsNullOrWhiteSpace($raw)) { return @() }
    return @(ConvertFrom-Json -InputObject $raw)
  } catch { return @() }
}

function Ensure-AppId {
  $key = "HKCU:\Software\Classes\AppUserModelId\$AppId"
  if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
  Set-ItemProperty -Path $key -Name DisplayName -Value "Agetor"
  $icon = Join-Path $env:LOCALAPPDATA "sh.alamops.agetor\stable\app\Resources\app.ico"
  if (Test-Path $icon) { Set-ItemProperty -Path $key -Name IconUri -Value $icon }
}

function Initialize-WinRT {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
}

function Escape-Xml($text) {
  if ($null -eq $text) { return "" }
  return [System.Security.SecurityElement]::Escape([string]$text)
}

$title = ""
$message = ""
$subtitle = ""
$url = ""
$silent = $false
$id = ""
$kind = ""
$urgency = ""
$soundOver = @()
$remove = $false
$list = $false
$ifKinds = @()

for ($i = 0; $i -lt $args.Count; $i++) {
  switch ($args[$i]) {
    "--title"      { $i++; $title = [string]$args[$i] }
    "--message"    { $i++; $message = [string]$args[$i] }
    "--subtitle"   { $i++; $subtitle = [string]$args[$i] }
    "--url"        { $i++; $url = [string]$args[$i] }
    "--silent"     { $silent = $true }
    "--id"         { $i++; $id = [string]$args[$i] }
    "--kind"       { $i++; $kind = [string]$args[$i] }
    "--urgency"    { $i++; $urgency = [string]$args[$i] }
    "--sound-over" { $i++; $soundOver += [string]$args[$i] }
    "--remove"     { $remove = $true }
    "--list"       { $list = $true }
    "--if-kind"    { $i++; $ifKinds += [string]$args[$i] }
    default {
      # Unknown flags are ignored so a newer macOS helper flag can't break this
      # older Windows script.
    }
  }
}

if ($list) {
  Write-Output "agetor-notifier list"
  foreach ($e in (Read-State)) { if ($e.url) { Write-Output ([string]$e.url) } }
  exit 0
}

if ($remove) {
  $entries = @(Read-State)
  $kept = @()
  $removed = 0
  foreach ($e in $entries) {
    $match = ($e.id -eq $id) -or ($url -and $e.url -eq $url)
    if ($match -and $ifKinds.Count -gt 0 -and -not ($ifKinds -contains [string]$e.kind)) { $match = $false }
    if ($match) {
      $removed++
    } else {
      $kept += $e
    }
  }
  if ($id) {
    try {
      Initialize-WinRT
      [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($id, $Group, $AppId) > $null
    } catch { /* state is still the source of truth for remove acks */ }
  }
  Write-State $kept
  Write-Output "removed $removed"
  exit 0
}

if (-not $id) { $id = [guid]::NewGuid().ToString("N") }
$entries = @(Read-State)
$existing = $entries | Where-Object { $_.id -eq $id } | Select-Object -First 1
$playSound = (-not $silent) -and ((-not $existing) -or ($soundOver -contains [string]$existing.urgency))

$actions = ""
if ($url) {
  $safeUrl = Escape-Xml $url
  $actions = "<actions><action content=""Open"" activationType=""protocol"" arguments=""$safeUrl""/></actions>"
}
$audio = if ($playSound) { '<audio src="ms-winsoundevent:Notification.Default"/>' } else { '<audio silent="true"/>' }
$subtitleXml = if ($subtitle) { "<text>$(Escape-Xml $subtitle)</text>" } else { "" }
$toastXml = @"
<toast>
  <visual>
    <binding template="ToastGeneric">
      <text>$(Escape-Xml $title)</text>
      <text>$(Escape-Xml $message)</text>
      $subtitleXml
    </binding>
  </visual>
  $actions
  $audio
</toast>
"@

try {
  Initialize-WinRT
  Ensure-AppId
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml($toastXml)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId)
  $notifier.Show($toast)
} catch {
  $messageText = $_.Exception.Message
  [Console]::Error.WriteLine($messageText)
  if ($messageText -match "denied|access|not registered|Element not found") { exit 2 }
  exit 1
}

$newEntry = [pscustomobject]@{
  id = $id; url = $url; kind = $kind; urgency = $urgency; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}
$kept = @($entries | Where-Object { $_.id -ne $id })
$kept += $newEntry
Write-State $kept
Write-Output "posted $id"
exit 0
