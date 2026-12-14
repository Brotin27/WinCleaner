param(
    [switch]$StatusOnly,
    [switch]$AllowLimitedFallback,
    # The account the task runs for. WinCleaner passes the signed-in user, so a UAC prompt
    # answered with another administrator account still schedules cleanup for this user.
    [string]$UserId = ""
)

$ErrorActionPreference = "Stop"
$TaskName = "WinCleaner_AutoClean"
$BaseDir = Split-Path -Parent $PSScriptRoot
$ConfigPath = Join-Path $BaseDir "config.json"
$EnginePath = Join-Path $PSScriptRoot "clean-engine.ps1"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $UserId) { $UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name }

function Get-CurrentTaskStatus {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        return [PSCustomObject]@{
            exists   = $false
            enabled  = $false
            runLevel = "None"
            state    = "NotRegistered"
            lastRun  = $null
            nextRun  = $null
            isAdmin  = $isAdmin
        }
    }
    $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    return [PSCustomObject]@{
        exists   = $true
        enabled  = ($task.State -ne "Disabled")
        runLevel = [string]$task.Principal.RunLevel
        state    = [string]$task.State
        lastRun  = if ($info -and $info.LastRunTime -gt [datetime]"2000-01-01") { $info.LastRunTime.ToString("yyyy-MM-dd HH:mm:ss") } else { $null }
        nextRun  = if ($info -and $info.NextRunTime -gt [datetime]"2000-01-01") { $info.NextRunTime.ToString("yyyy-MM-dd HH:mm:ss") } else { $null }
        isAdmin  = $isAdmin
    }
}

function Write-Result([bool]$Ok, [string]$Message, [bool]$NeedsAdmin = $false) {
    [PSCustomObject]@{
        ok         = $Ok
        needsAdmin = $NeedsAdmin
        message    = $Message
        task       = (Get-CurrentTaskStatus)
    } | ConvertTo-Json -Compress -Depth 4
}

if ($StatusOnly) {
    Get-CurrentTaskStatus | ConvertTo-Json -Compress
    exit 0
}

$config = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json

if (-not $config.scheduleEnabled) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
        try {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        } catch {
            # A task registered with highest privileges can only be removed with them.
            if (-not $isAdmin) {
                Write-Result $false "Administrator approval is needed to remove the scheduled task" $true
                exit 0
            }
            throw
        }
    }
    Write-Result $true "Auto-schedule disabled"
    exit 0
}

if (-not $isAdmin -and -not $AllowLimitedFallback) {
    Write-Result $false "Administrator approval needed once to register a highest-privilege task for Windows temp, Prefetch and Windows Update cache" $true
    exit 0
}

$arg = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$EnginePath`" -Action clean -Mode Auto"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg

$dailyTime = if ($config.dailyTime -match '^([01]\d|2[0-3]):[0-5]\d$') { $config.dailyTime } else { "12:00" }
$triggers = @()
switch ($config.scheduleType) {
    "logon" {
        $triggers += New-ScheduledTaskTrigger -AtLogOn -User $UserId
    }
    "daily" {
        $triggers += New-ScheduledTaskTrigger -Daily -At $dailyTime
    }
    "hourly_4" {
        $triggers += New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Hours 4) -RepetitionDuration (New-TimeSpan -Days 3650)
    }
    default {
        $triggers += New-ScheduledTaskTrigger -AtLogOn -User $UserId
        $triggers += New-ScheduledTaskTrigger -Daily -At $dailyTime
    }
}

# Large caches can take a while; the engine also stops on its own when asked.
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2)

$runLevel = if ($isAdmin) { "Highest" } else { "Limited" }
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType Interactive -RunLevel $runLevel

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $triggers `
    -Settings $settings `
    -Principal $principal `
    -Description "WinCleaner automatic cleanup of the locations chosen in WinCleaner, with a corner notification and sound." `
    -Force | Out-Null

Write-Result $true "Scheduled task registered ($runLevel)"
