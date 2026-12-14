# Run by the WinCleaner uninstaller before it removes this copy's files. Closes this copy if it is
# open and removes the WinCleaner_AutoClean task when that task runs this copy's engine; a task of
# another WinCleaner copy is left alone.
# Exit codes: 0 = done, 5 = the task has administrator rights and needs an elevated run.

$TaskName = "WinCleaner_AutoClean"
$AppDir = Split-Path -Parent $PSScriptRoot
$Exe = Join-Path $AppDir "WinCleaner.exe"
$WindowExe = Join-Path $AppDir "window\WinCleanerWindow.exe"
$WindowProfile = Join-Path $AppDir ".webview2-profile"
$Engine = Join-Path $PSScriptRoot "clean-engine.ps1"
# The browser that shows WinCleaner's window and the profile folder WinCleaner gives it.
$WindowBrowsers = @{ "msedge.exe" = ".edge-profile"; "chrome.exe" = ".chrome-profile"; "brave.exe" = ".brave-profile" }

function Test-Contains([string]$Text, [string]$Part) {
    return $Text -and $Text.IndexOf($Part, [StringComparison]::OrdinalIgnoreCase) -ge 0
}

# WinCleaner.exe and the window of this folder, the WebView2 processes of that window, and the
# browser window older versions opened with this folder's browser profile.
foreach ($name in "WinCleaner.exe", "WinCleanerWindow.exe") {
    Get-CimInstance Win32_Process -Filter "Name = '$name'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and (($_.ExecutablePath -ieq $Exe) -or ($_.ExecutablePath -ieq $WindowExe)) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" -ErrorAction SilentlyContinue |
    Where-Object { Test-Contains $_.CommandLine $WindowProfile } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
foreach ($name in $WindowBrowsers.Keys) {
    $profileDir = Join-Path $AppDir $WindowBrowsers[$name]
    Get-CimInstance Win32_Process -Filter "Name = '$name'" -ErrorAction SilentlyContinue |
        Where-Object { Test-Contains $_.CommandLine $profileDir } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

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
