param(
    [string]$File,
    [double]$Volume = 0.6
)
# Plays one WinCleaner event sound at the given volume (0-1) and exits when it ends.
# Used by scheduled runs when the corner toast is off, and for the "Cleanup started" cue.

if (-not $File -or -not (Test-Path -LiteralPath $File)) { exit 0 }

Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

# Length of a PCM WAV in milliseconds, found by walking its chunks (fmt and data may be
# preceded by LIST or other chunks). Used only as a safety limit.
function Get-WavMilliseconds([string]$Path) {
    try {
        $fs = [System.IO.File]::OpenRead($Path)
        try {
            $br = New-Object System.IO.BinaryReader($fs)
            if ($fs.Length -lt 12) { return 0 }
            $fs.Position = 12
            $byteRate = 0
            $dataSize = 0
            while ($fs.Position + 8 -le $fs.Length) {
                $id = [System.Text.Encoding]::ASCII.GetString($br.ReadBytes(4))
                $size = [int64]$br.ReadUInt32()
                $next = $fs.Position + $size + ($size % 2)
                if ($id -eq "fmt " -and $size -ge 12) {
                    $fs.Position += 8
                    $byteRate = $br.ReadInt32()
                } elseif ($id -eq "data") {
                    $dataSize = $size
                    break
                }
                $fs.Position = $next
            }
            if ($byteRate -gt 0 -and $dataSize -gt 0) { return [int](1000.0 * $dataSize / $byteRate) }
        } finally {
            $fs.Close()
        }
    } catch {}
    return 0
}

$player = New-Object System.Windows.Media.MediaPlayer
$player.Volume = [Math]::Max(0.0, [Math]::Min(1.0, $Volume))
$frame = New-Object System.Windows.Threading.DispatcherFrame

# The player reports the real end of playback; the timer only stops a sound that never ends.
$player.Add_MediaEnded({ $frame.Continue = $false })
$player.Add_MediaFailed({ $frame.Continue = $false })
$limit = [Math]::Max(3000, (Get-WavMilliseconds $File) + 2000)
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds([Math]::Min($limit, 15000))
$timer.Add_Tick({
    param($sender)
    $sender.Stop()
    $frame.Continue = $false
})

$player.Open((New-Object System.Uri((Resolve-Path -LiteralPath $File).ProviderPath)))
$player.Play()
$timer.Start()
[System.Windows.Threading.Dispatcher]::PushFrame($frame)
$timer.Stop()
$player.Close()
