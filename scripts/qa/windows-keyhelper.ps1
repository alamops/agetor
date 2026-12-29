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
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Win {
  public struct Rect { public int Left, Top, Right, Bottom; }
  public class Control { public string Class, Text; public Rect At; }
  delegate bool Each(IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Each f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Rect r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
  public static Rect Of(IntPtr w) { Rect r; GetWindowRect(w, out r); return r; }
  public static List<Control> Controls(IntPtr window) {
    var all = new List<Control>();
    EnumChildWindows(window, (w, l) => {
      if (!IsWindowVisible(w)) return true;
      var c = new StringBuilder(64); GetClassName(w, c, 64);
      var t = new StringBuilder(512); GetWindowText(w, t, 512);
      all.Add(new Control { Class = c.ToString(), Text = t.ToString(), At = Of(w) });
      return true;
    }, IntPtr.Zero);
    return all;
  }
}
'@
$expected = @{ code = 0; new = 2 } # the buttons each state shows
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
    # Every visible part is inside the window and on no other part.
    $frame = [Win]::Of($p.MainWindowHandle)
    $parts = [Win]::Controls($p.MainWindowHandle)
    Write-Host "$state window $($frame.Right - $frame.Left)x$($frame.Bottom - $frame.Top)"
    foreach ($c in $parts) {
      $r = $c.At
      Write-Host "  $($c.Class) [$($r.Left - $frame.Left),$($r.Top - $frame.Top) $($r.Right - $r.Left)x$($r.Bottom - $r.Top)] $($c.Text)"
      if ($r.Left -lt $frame.Left -or $r.Top -lt $frame.Top -or $r.Right -gt $frame.Right -or $r.Bottom -gt $frame.Bottom) { throw "outside the window: $($c.Text)" }
      foreach ($o in $parts) {
        if ($o -ne $c -and $r.Left -lt $o.At.Right -and $o.At.Left -lt $r.Right -and $r.Top -lt $o.At.Bottom -and $o.At.Top -lt $r.Bottom) { throw "on top of each other: '$($c.Text)' and '$($o.Text)'" }
      }
    }
    if (@($parts | Where-Object Class -eq 'Button').Count -ne $expected[$state]) { throw "wrong buttons for '$state'" }
    Write-Host "window ok: $state"
  } finally {
    if (-not $p.HasExited) { $p.Kill() }
  }
}
