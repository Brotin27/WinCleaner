# Run by the WinCleaner uninstaller before it removes this copy's files. Closes this copy if it is
# open and removes the WinCleaner_AutoClean task when that task runs this copy's engine; a task of
# another WinCleaner copy is left alone.
# Exit codes: 0 = done, 5 = the task has administrator rights and needs an elevated run.

$TaskName = "WinCleaner_AutoClean"
$AppDir = Split-Path -Parent $PSScriptRoot
$Exe = Join-Path $AppDir "WinCleaner.exe"
$EdgeProfile = Join-Path $AppDir ".edge-profile"
$Engine = Join-Path $PSScriptRoot "clean-engine.ps1"

function Test-Contains([string]$Text, [string]$Part) {
    return $Text -and $Text.IndexOf($Part, [StringComparison]::OrdinalIgnoreCase) -ge 0
}

# WinCleaner.exe of this folder, and the Edge window it opened with this folder's profile.
Get-CimInstance Win32_Process -Filter "Name = 'WinCleaner.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $Exe) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" -ErrorAction SilentlyContinue |
    Where-Object { Test-Contains $_.CommandLine $EdgeProfile } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) { exit 0 }
$arguments = ($task.Actions | ForEach-Object { [string]$_.Arguments }) -join " "
if (-not (Test-Contains $arguments $Engine)) { exit 0 }
try {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
    exit 0
} catch {
    exit 5
}
