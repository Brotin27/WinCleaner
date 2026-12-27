<#
  WinCleaner cleanup engine.

  -Action detect  Prints one JSON object: privilege level, every cleanup target with its
                  paths and eligibility, and the detected browser profiles.
  -Action scan    Records every file found in each eligible target (result "found").
  -Action clean   Deletes the files of each included target and records every result:
                  deleted, in_use (sharing/lock violation), denied, failed or missing.
  -Action apps    Lists installed desktop and Microsoft Store apps, then measures each app's
                  cleanup folders (cache, logs, crash reports, temp files) and its app data.
                  It only reads: nothing is deleted.
  -Action reset   Deletes one app's app-data folders once (-AppId with -ConfirmReset), with the
                  same per-file records as clean. Clean and scheduled runs never do this.

  Scan, clean and reset write one JSON object per line to logs\*.log while they run, and to
  stdout as well with -Stream. Clean and reset runs are also added to history.json.
#>
param(
    [ValidateSet("detect", "scan", "clean", "apps", "reset")]
    [string]$Action = "scan",
    [ValidateSet("Auto", "Manual")]
    [string]$Mode = "Manual",
    [string]$RunId = "",
    [switch]$Stream,
    [switch]$NoNotify,
    [switch]$ConfirmRecycleBin,
    [string]$AppId = "",
    [string]$AppIds = "",
    [string]$FirstAppId = "",
    [switch]$ConfirmReset,
    [switch]$InventoryOnly,
    [string]$DataDir = "",
    [string]$TestRoot = ""
)

$ErrorActionPreference = "SilentlyContinue"
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

# Run ids become file names, so anything but plain characters is refused.
if ($RunId -and $RunId -notmatch '^[A-Za-z0-9_-]{1,64}$') { exit 2 }
# App ids are short hashes WinCleaner made itself.
if ($AppId -and $AppId -notmatch '^[ds][0-9a-f]{12}$') { exit 2 }
if ($FirstAppId -and $FirstAppId -notmatch '^[ds][0-9a-f]{12}$') { exit 2 }

$BaseDir = Split-Path -Parent $PSScriptRoot
# Test runs never fall back to the real config, history and logs.
if (-not $DataDir) { $DataDir = $(if ($TestRoot) { Join-Path $TestRoot "data" } else { $BaseDir }) }
$ConfigPath = Join-Path $DataDir "config.json"
$HistoryPath = Join-Path $DataDir "history.json"
$LogsDir = Join-Path $DataDir "logs"
$SoundsDir = Join-Path $BaseDir "sounds"
$HistoryLimit = 50
$Utf8 = New-Object System.Text.UTF8Encoding($false)

$TargetOrder = @("userTemp", "windowsTemp", "prefetch", "recycleBin", "browserCache", "windowsUpdate")
$TargetLabels = @{
    userTemp      = "User temp"
    windowsTemp   = "Windows temp"
    prefetch      = "Prefetch"
    recycleBin    = "Recycle Bin"
    browserCache  = "Browser cache"
    windowsUpdate = "Windows Update cache"
}
# New targets stay excluded until the user chooses them.
$TargetDefaults = @{
    userTemp      = $true
    windowsTemp   = $true
    prefetch      = $true
    recycleBin    = $false
    browserCache  = $false
    windowsUpdate = $false
}

$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$IsAdmin = ([Security.Principal.WindowsPrincipal]$Identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$UserSid = $Identity.User.Value
# Known-folder lookups rather than environment variables, which a user can redirect.
$WinDir = [Environment]::GetFolderPath("Windows")
if (-not $WinDir) { $WinDir = $env:SystemRoot }
$ProfileDir = [Environment]::GetFolderPath("UserProfile")
if (-not $ProfileDir) { $ProfileDir = $env:USERPROFILE }
$LocalAppData = [Environment]::GetFolderPath("LocalApplicationData")
if (-not $LocalAppData) { $LocalAppData = $env:LOCALAPPDATA }
$RoamingAppData = [Environment]::GetFolderPath("ApplicationData")
if (-not $RoamingAppData) { $RoamingAppData = $env:APPDATA }

# ---------------------------------------------------------------- helpers

function Get-Prop($Object, [string]$Name, $Default) {
    if ($null -ne $Object) {
        $p = $Object.PSObject.Properties[$Name]
        if ($null -ne $p -and $null -ne $p.Value) { return $p.Value }
    }
    return $Default
}

function Read-JsonFile([string]$Path) {
    if (-not [System.IO.File]::Exists($Path)) { return $null }
    try {
        $raw = [System.IO.File]::ReadAllText($Path)
        if (-not $raw -or -not $raw.Trim()) { return $null }
        return ($raw | ConvertFrom-Json)
    } catch {
        return $null
    }
}

# Readers see either the old or the new file, never a half-written one.
function Write-FileAtomic([string]$Path, [string]$Text) {
    $tmp = $Path + "." + $PID + ".tmp"
    [System.IO.File]::WriteAllText($tmp, $Text, $Utf8)
    try {
        for ($i = 0; $i -lt 5; $i++) {
            try {
                # [NullString] passes a real null; a plain $null would become "" and fail.
                if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Replace($tmp, $Path, [NullString]::Value) }
                else { [System.IO.File]::Move($tmp, $Path) }
                return
            } catch {
                if ($i -eq 4) { throw }
                Start-Sleep -Milliseconds (50 * ($i + 1))
            }
        }
    } finally {
        if ([System.IO.File]::Exists($tmp)) { try { [System.IO.File]::Delete($tmp) } catch {} }
    }
}

function ConvertTo-JsonString($Value) {
    if ($null -eq $Value) { return 'null' }
    $s = ([string]$Value).Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
    if ($s -match '[\x00-\x1f]') {
        $s = [regex]::Replace($s, '[\x00-\x1f]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
    }
    return '"' + $s + '"'
}

function ConvertTo-Body($Object) {
    $json = $Object | ConvertTo-Json -Compress -Depth 10
    return $json.Substring(1, $json.Length - 2)
}

function Get-NowMs { return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }

function Get-ErrorInfo($ErrorRecord) {
    $ex = $ErrorRecord.Exception
    while ($ex -is [System.Management.Automation.RuntimeException] -and $null -ne $ex.InnerException) {
        $ex = $ex.InnerException
    }
    $hr = $ex.HResult
    $result = "failed"
    if ($ex -is [System.UnauthorizedAccessException] -or $hr -eq -2147024891) {
        $result = "denied"
    } elseif ($ex -is [System.IO.FileNotFoundException] -or $ex -is [System.IO.DirectoryNotFoundException]) {
        $result = "missing"
    } elseif ($hr -eq -2147024864 -or $hr -eq -2147024863) {
        # 0x80070020 sharing violation, 0x80070021 lock violation
        $result = "in_use"
    }
    return @{ result = $result; code = ('0x{0:X8}' -f $hr); message = $ex.Message }
}

function Resolve-LongPath([string]$Path) {
    if (-not $Path) { return $Path }
    $Path = $Path.TrimEnd('\')
    if ($Path -notmatch '~') { return $Path }
    try {
        $parts = $Path.Split('\')
        $current = $parts[0] + '\'
        for ($i = 1; $i -lt $parts.Length; $i++) {
            $segment = $parts[$i]
            if ($segment -match '~') {
                $match = [System.IO.Directory]::GetDirectories($current, $segment)
                if ($match.Length -ge 1) { $current = $match[0]; continue }
            }
            $current = [System.IO.Path]::Combine($current, $segment)
        }
        return $current
    } catch {
        return $Path
    }
}

function Test-Readable([string]$Path) {
    try {
        $enum = [System.IO.Directory]::EnumerateFileSystemEntries($Path).GetEnumerator()
        try { [void]$enum.MoveNext() } finally { $enum.Dispose() }
        return $true
    } catch {
        return $false
    }
}

function Format-Arg([string]$Value) {
    if ($Value -eq "" -or $Value -match '[\s"]') {
        # Trailing backslashes are doubled so they do not escape the closing quote.
        return '"' + ($Value -replace '(\\+)$', '$1$1').Replace('"', '\"') + '"'
    }
    return $Value
}

# ---------------------------------------------------------------- deletion safety

# Files are deleted through their own handle, after checking that the file's real path still
# lies inside the cleanup folder. A folder swapped for a junction while a run is between
# listing and deleting therefore cannot redirect a delete to another place.
$SafeIOSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace WinCleaner
{
    public static class SafeIO
    {
        const uint DELETE = 0x00010000;
        const uint FILE_READ_ATTRIBUTES = 0x0080;
        const uint FILE_WRITE_ATTRIBUTES = 0x0100;
        const uint SHARE_ALL = 0x00000007;
        const uint OPEN_EXISTING = 3;
        const uint FLAG_OPEN_REPARSE_POINT = 0x00200000;
        const uint FLAG_BACKUP_SEMANTICS = 0x02000000;
        const int BasicInfoClass = 0;
        const int DispositionInfoClass = 4;
        public const int Outside = -1;

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_BASIC_INFO
        {
            public long CreationTime;
            public long LastAccessTime;
            public long LastWriteTime;
            public long ChangeTime;
            public uint FileAttributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_DISPOSITION_INFO
        {
            [MarshalAs(UnmanagedType.U1)] public bool DeleteFile;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FILE_BASIC_INFO info, uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref FILE_BASIC_INFO info, uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref FILE_DISPOSITION_INFO info, uint size);

        static string Native(string path)
        {
            if (path.Length < 240 || path.StartsWith(@"\\?\")) return path;
            if (path.StartsWith(@"\\")) return @"\\?\UNC\" + path.Substring(2);
            return @"\\?\" + path;
        }

        static string FinalPath(SafeFileHandle handle)
        {
            StringBuilder sb = new StringBuilder(1024);
            uint n = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
            if (n >= sb.Capacity)
            {
                sb = new StringBuilder((int)n + 1);
                n = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
            }
            if (n == 0 || n >= sb.Capacity) return null;
            string s = sb.ToString();
            if (s.StartsWith(@"\\?\UNC\")) return @"\\" + s.Substring(8);
            if (s.StartsWith(@"\\?\")) return s.Substring(4);
            return s;
        }

        static bool Inside(string path, string root)
        {
            if (path == null || root == null) return false;
            string r = root.TrimEnd('\\');
            return path.Length > r.Length + 1
                && path.StartsWith(r, StringComparison.OrdinalIgnoreCase)
                && path[r.Length] == '\\';
        }

        // Real location of a folder after junctions and links, or null.
        public static string FinalDirectory(string path)
        {
            using (SafeFileHandle h = CreateFileW(Native(path), FILE_READ_ATTRIBUTES, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FLAG_BACKUP_SEMANTICS, IntPtr.Zero))
            {
                if (h.IsInvalid) return null;
                string s = FinalPath(h);
                return s == null ? null : s.TrimEnd('\\');
            }
        }

        // Returns 0 when deleted, Outside when the path now leads outside root, otherwise a Win32 error code.
        public static int DeleteFile(string path, string root)
        {
            bool canSetAttributes = true;
            SafeFileHandle h = CreateFileW(Native(path), DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
            if (h.IsInvalid && Marshal.GetLastWin32Error() == 5)
            {
                h.Dispose();
                canSetAttributes = false;
                h = CreateFileW(Native(path), DELETE | FILE_READ_ATTRIBUTES, SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
            }
            using (h)
            {
                if (h.IsInvalid) return Marshal.GetLastWin32Error();
                if (!Inside(FinalPath(h), root)) return Outside;
                FILE_BASIC_INFO info;
                if (GetFileInformationByHandleEx(h, BasicInfoClass, out info, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO))))
                {
                    if ((info.FileAttributes & 0x10) != 0) return 267;
                    if ((info.FileAttributes & 0x1) != 0 && canSetAttributes)
                    {
                        FILE_BASIC_INFO plain = new FILE_BASIC_INFO();
                        uint attrs = info.FileAttributes & ~0x1u;
                        plain.FileAttributes = attrs == 0 ? 0x80u : attrs;
                        SetFileInformationByHandle(h, BasicInfoClass, ref plain, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO)));
                    }
                }
                FILE_DISPOSITION_INFO del = new FILE_DISPOSITION_INFO();
                del.DeleteFile = true;
                if (!SetFileInformationByHandle(h, DispositionInfoClass, ref del, (uint)Marshal.SizeOf(typeof(FILE_DISPOSITION_INFO))))
                    return Marshal.GetLastWin32Error();
                return 0;
            }
        }
    }
}
'@

$script:SafeIO = $false
$script:ProfileFinal = $null
$LinkMessage = "The path now leads outside this location through a link, so the file was left in place"
# Locations that belong to the signed-in user. While elevated they are only cleaned inside the
# user's own profile, so a redirected TEMP cannot point an administrator run at system files.
$UserScoped = @("userTemp", "browserCache")
# Strict root rules apply to elevated runs; test fixtures can opt in to exercise them.
$StrictRoots = $IsAdmin -or ($TestRoot -and $env:WINCLEANER_TEST_STRICT -eq "1")

$ProtectedRoots = @()
foreach ($f in @("Windows", "ProgramFiles", "ProgramFilesX86", "CommonApplicationData", "UserProfile", "LocalApplicationData", "ApplicationData", "Desktop", "MyDocuments", "MyPictures", "MyMusic", "MyVideos")) {
    try {
        $p = [Environment]::GetFolderPath($f)
        if ($p) { $ProtectedRoots += $p.TrimEnd('\') }
    } catch {}
}

function Initialize-SafeIO {
    try {
        if (-not ("WinCleaner.SafeIO" -as [type])) { Add-Type -TypeDefinition $SafeIOSource -Language CSharp -ErrorAction Stop }
        $script:SafeIO = $true
    } catch {
        $script:SafeIO = $false
    }
    $script:ProfileFinal = $ProfileDir.TrimEnd('\')
    if ($script:SafeIO) {
        $f = [WinCleaner.SafeIO]::FinalDirectory($ProfileDir)
        if ($f) { $script:ProfileFinal = $f }
    }
}

function Test-PathInside([string]$Child, [string]$Parent) {
    if (-not $Child -or -not $Parent) { return $false }
    $c = $Child.TrimEnd('\')
    $p = $Parent.TrimEnd('\')
    return ($c.Equals($p, [StringComparison]::OrdinalIgnoreCase) -or $c.StartsWith($p + '\', [StringComparison]::OrdinalIgnoreCase))
}

# A cleanup root must be a real subfolder: never a drive or share root, never a known folder
# such as the profile, Documents or Windows, and never a folder that contains one of them.
function Test-SafeRoot([string]$Full) {
    if (-not $Full) { return $false }
    if ($Full -match '^[A-Za-z]:\\?$' -or $Full -match '^\\\\[^\\]+\\[^\\]+\\?$') { return $false }
    foreach ($p in $ProtectedRoots) {
        if (Test-PathInside $p $Full) { return $false }
    }
    return $true
}

function Resolve-CleanRoot([string]$Key, [string]$Root) {
    $full = $null
    try { $full = [System.IO.Path]::GetFullPath($Root).TrimEnd('\') } catch {}
    $broad = "This folder is too broad to clean safely, so it was skipped"
    if (-not $full -or -not (Test-SafeRoot $full)) { return @{ ok = $false; message = $broad } }
    $final = $full
    if ($script:SafeIO) {
        $f = [WinCleaner.SafeIO]::FinalDirectory($full)
        if ($f) { $final = $f }
    }
    if (-not (Test-SafeRoot $final)) { return @{ ok = $false; message = $broad } }
    if ($StrictRoots) {
        # An app folder inside the profile belongs to the signed-in user like User temp does.
        $userScoped = ($Key -in $UserScoped) -or (($Key.StartsWith("app-") -or $Key.StartsWith("reset-")) -and (Test-PathInside $full $ProfileDir))
        $inProfile = $script:ProfileFinal -and (Test-PathInside $final $script:ProfileFinal)
        if ($userScoped -and -not $inProfile) {
            return @{ ok = $false; message = "This folder is outside your user profile, so it is skipped while WinCleaner runs as administrator" }
        }
        if (-not $userScoped -and -not $final.Equals($full, [StringComparison]::OrdinalIgnoreCase)) {
            return @{ ok = $false; message = "This folder links to another location, so it is skipped while WinCleaner runs as administrator" }
        }
    }
    return @{ ok = $true; final = $final }
}

function Test-NoLinkBetween([string]$Dir, [string]$Root) {
    $cur = $Dir
    while ($cur -and $cur.Length -gt $Root.Length) {
        try {
            if ((([int][System.IO.File]::GetAttributes($cur)) -band 0x400) -ne 0) { return $false }
        } catch {
            return $true
        }
        $cur = [System.IO.Path]::GetDirectoryName($cur)
    }
    return $true
}

function Convert-Win32Result([int]$Code) {
    switch ($Code) {
        0 { return @{ result = "deleted" } }
        2 { return @{ result = "missing" } }
        3 { return @{ result = "missing" } }
        5 { return @{ result = "denied"; code = "0x80070005"; message = "Access is denied." } }
        32 { return @{ result = "in_use"; code = "0x80070020"; message = "The process cannot access the file because it is being used by another process." } }
        33 { return @{ result = "in_use"; code = "0x80070021"; message = "The process cannot access the file because another process has locked a portion of the file." } }
        -1 { return @{ result = "failed"; code = "LINK"; message = $LinkMessage } }
    }
    $msg = ""
    try { $msg = (New-Object System.ComponentModel.Win32Exception($Code)).Message } catch {}
    return @{ result = "failed"; code = ('0x{0:X8}' -f (0x80070000 -bor ($Code -band 0xFFFF))); message = $msg }
}

# Deletes one file that must lie inside $SafeRoot (the cleanup folder's real path).
# Returns @{ result; code; message } like Get-ErrorInfo.
function Remove-OneFile([string]$Path, [int]$Attr, [string]$SafeRoot) {
    if ($script:SafeIO) { return (Convert-Win32Result ([WinCleaner.SafeIO]::DeleteFile($Path, $SafeRoot))) }
    # Without the native helper, re-check the folder chain for links right before deleting.
    $dir = [System.IO.Path]::GetDirectoryName($Path)
    if ($dir -ne $script:CheckedDir) {
        $script:CheckedDir = $dir
        $script:CheckedDirOk = Test-NoLinkBetween $dir $SafeRoot
    }
    if (-not $script:CheckedDirOk) { return @{ result = "failed"; code = "LINK"; message = $LinkMessage } }
    try {
        if (-not [System.IO.File]::Exists($Path)) { return @{ result = "missing" } }
        if (($Attr -band 1) -ne 0) {
            $plain = $Attr -band (-bnot 1)
            if ($plain -eq 0) { $plain = 0x80 }
            [System.IO.File]::SetAttributes($Path, [System.IO.FileAttributes]$plain)
        }
        [System.IO.File]::Delete($Path)
        return @{ result = "deleted" }
    } catch {
        return (Get-ErrorInfo $_)
    }
}

# ---------------------------------------------------------------- configuration

$Config = Read-JsonFile $ConfigPath
if ($null -eq $Config) { $Config = [PSCustomObject]@{} }
$TargetConfig = Get-Prop $Config "targets" $null
$BrowserProfileConfig = Get-Prop $Config "browserProfiles" $null
$BrowserItemConfig = Get-Prop $Config "browserItems" $null
$RecycleAsk = [bool](Get-Prop $Config "recycleBinAsk" $true)

$SoundConfig = Get-Prop $Config "sounds" $null
$SoundEvents = Get-Prop $SoundConfig "events" $null
$Sounds = @{
    enabled = [bool](Get-Prop $SoundConfig "enabled" (Get-Prop $Config "soundEnabled" $true))
    volume  = [double](Get-Prop $SoundConfig "volume" 0.6)
    style   = [string](Get-Prop $SoundConfig "style" "glass")
    scan    = [bool](Get-Prop $SoundEvents "scan" $true)
    clean   = [bool](Get-Prop $SoundEvents "clean" $true)
    done    = [bool](Get-Prop $SoundEvents "done" $true)
    error   = [bool](Get-Prop $SoundEvents "error" $true)
}
if ($Sounds.style -notin @("glass", "marimba", "bubble")) { $Sounds.style = "glass" }

function Test-Included([string]$Key) {
    return [bool](Get-Prop $TargetConfig $Key $TargetDefaults[$Key])
}

if ($TestRoot) {
    $Paths = @{
        userTemp       = Join-Path $TestRoot "userTemp"
        windowsTemp    = Join-Path $TestRoot "windowsTemp"
        prefetch       = Join-Path $TestRoot "prefetch"
        windowsUpdate  = Join-Path $TestRoot "windowsUpdate"
        browserLocal   = Join-Path $TestRoot "browsers\Local"
        browserRoaming = Join-Path $TestRoot "browsers\Roaming"
    }
} else {
    $Paths = @{
        userTemp       = Resolve-LongPath $env:TEMP
        windowsTemp    = Join-Path $WinDir "Temp"
        prefetch       = Join-Path $WinDir "Prefetch"
        windowsUpdate  = Join-Path $WinDir "SoftwareDistribution\Download"
        browserLocal   = $LocalAppData
        browserRoaming = $RoamingAppData
    }
}

# ---------------------------------------------------------------- discovery

function Get-RecycleBins {
    $bins = New-Object 'System.Collections.Generic.List[string]'
    if ($TestRoot) {
        $p = Join-Path $TestRoot "recycleBin"
        if ([System.IO.Directory]::Exists($p)) { $bins.Add($p) }
        return , $bins.ToArray()
    }
    foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {
        try {
            if (-not $drive.IsReady -or $drive.DriveType -ne [System.IO.DriveType]::Fixed) { continue }
            $p = Join-Path $drive.RootDirectory.FullName ('$Recycle.Bin\' + $UserSid)
            if ([System.IO.Directory]::Exists($p)) { $bins.Add($p) }
        } catch {}
    }
    return , $bins.ToArray()
}

function Get-ChromiumProfiles([string]$BrowserId, [string]$Root) {
    $profiles = @()
    $names = @{}
    try {
        $state = Read-JsonFile (Join-Path $Root "Local State")
        $cache = Get-Prop (Get-Prop $state "profile" $null) "info_cache" $null
        if ($null -ne $cache) {
            foreach ($p in $cache.PSObject.Properties) { $names[$p.Name] = [string](Get-Prop $p.Value "name" "") }
        }
    } catch {}
    $dirs = @()
    try { $dirs = [System.IO.Directory]::GetDirectories($Root) } catch {}
    foreach ($dir in ($dirs | Sort-Object)) {
        $leaf = [System.IO.Path]::GetFileName($dir)
        if ($leaf -ne "Default" -and $leaf -notmatch '^Profile \d+$') { continue }
        if (-not [System.IO.File]::Exists((Join-Path $dir "Preferences"))) { continue }
        $items = @()
        foreach ($it in @(@("cache", "Cache"), @("cache", "GPUCache"), @("codeCache", "Code Cache"))) {
            $p = Join-Path $dir $it[1]
            if ([System.IO.Directory]::Exists($p)) { $items += [ordered]@{ item = $it[0]; path = $p } }
        }
        $display = $leaf
        if ($names.ContainsKey($leaf) -and $names[$leaf]) { $display = $names[$leaf] }
        $key = $BrowserId + ":" + $leaf
        $profiles += [ordered]@{
            key      = $key
            id       = $leaf
            name     = $display
            included = [bool](Get-Prop $BrowserProfileConfig $key $true)
            dirs     = @($items)
        }
    }
    return , @($profiles)
}

function Get-FirefoxProfiles([string]$Root, [string]$IniPath) {
    $profiles = @()
    $names = @{}
    if ([System.IO.File]::Exists($IniPath)) {
        $name = $null
        foreach ($line in [System.IO.File]::ReadAllLines($IniPath)) {
            if ($line -match '^\[') { $name = $null }
            elseif ($line -match '^Name=(.*)$') { $name = $Matches[1] }
            elseif ($line -match '^Path=(.*)$' -and $name) {
                $names[[System.IO.Path]::GetFileName($Matches[1].Replace('/', '\'))] = $name
            }
        }
    }
    $dirs = @()
    try { $dirs = [System.IO.Directory]::GetDirectories($Root) } catch {}
    foreach ($dir in ($dirs | Sort-Object)) {
        $leaf = [System.IO.Path]::GetFileName($dir)
        $items = @()
        $c2 = Join-Path $dir "cache2"
        if ([System.IO.Directory]::Exists($c2)) { $items += [ordered]@{ item = "cache"; path = $c2 } }
        $display = $leaf
        if ($names.ContainsKey($leaf)) { $display = $names[$leaf] }
        $key = "firefox:" + $leaf
        $profiles += [ordered]@{
            key      = $key
            id       = $leaf
            name     = $display
            included = [bool](Get-Prop $BrowserProfileConfig $key $true)
            dirs     = @($items)
        }
    }
    return , @($profiles)
}

function Get-Browsers {
    $defs = @(
        @{ id = "edge"; name = "Microsoft Edge"; root = (Join-Path $Paths.browserLocal "Microsoft\Edge\User Data"); kind = "chromium" },
        @{ id = "chrome"; name = "Google Chrome"; root = (Join-Path $Paths.browserLocal "Google\Chrome\User Data"); kind = "chromium" },
        @{ id = "firefox"; name = "Mozilla Firefox"; root = (Join-Path $Paths.browserLocal "Mozilla\Firefox\Profiles"); kind = "firefox" }
    )
    $browsers = @()
    foreach ($d in $defs) {
        $profiles = @()
        if ([System.IO.Directory]::Exists($d.root)) {
            if ($d.kind -eq "chromium") {
                $profiles = Get-ChromiumProfiles $d.id $d.root
            } else {
                $profiles = Get-FirefoxProfiles $d.root (Join-Path $Paths.browserRoaming "Mozilla\Firefox\profiles.ini")
            }
        }
        $browsers += [ordered]@{
            id        = $d.id
            name      = $d.name
            installed = (@($profiles).Count -gt 0)
            root      = $d.root
            profiles  = @($profiles)
        }
    }
    return , @($browsers)
}

# ---------------------------------------------------------------- installed apps

# Apps come from the uninstall records Windows keeps for desktop programs and from the Microsoft
# Store packages registered for this user. Finding an app never makes it a cleanup location: only
# the categories the user saves are cleaned, and app data only by an explicitly confirmed reset.
$AppCategories = @("cache", "logs", "crash", "temp")
$AppIdPattern = '^[ds][0-9a-f]{12}$'
$ProgramDataDir = [Environment]::GetFolderPath("CommonApplicationData")
if (-not $ProgramDataDir) { $ProgramDataDir = $env:ProgramData }
if ($TestRoot) {
    $AppRoots = @{
        roaming     = Join-Path $TestRoot "apps\Roaming"
        local       = Join-Path $TestRoot "apps\Local"
        programData = Join-Path $TestRoot "apps\ProgramData"
    }
} else {
    $AppRoots = @{ roaming = $RoamingAppData; local = $LocalAppData; programData = $ProgramDataDir }
}
$AppRoots.packages = Join-Path $AppRoots.local "Packages"
$IconsDir = Join-Path $DataDir "cache\icons"
# Folders desktop programs install into, longest first. Chromium-based programs keep their
# profile at the same path below AppData (Program Files\Vendor\App\Application -> AppData\Local\Vendor\App).
if ($TestRoot) {
    $ProgramRoots = @((Join-Path $TestRoot "apps\Programs"))
} else {
    $ProgramRoots = @(
        @([Environment]::GetFolderPath("ProgramFiles"), $env:ProgramW6432, [Environment]::GetFolderPath("ProgramFilesX86"), (Join-Path $LocalAppData "Programs"), $LocalAppData) |
            Where-Object { $_ } | ForEach-Object { ([string]$_).TrimEnd('\') } | Sort-Object -Unique | Sort-Object -Property Length -Descending
    )
}

# Chromium, Electron and WebView2 apps keep the same disposable caches as the browsers.
# Cookies, site storage and service worker storage are app data, never cache.
$ChromiumCacheDirs = @("Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "GraphiteDawnCache", "GrShaderCache", "ShaderCache")
$ChromiumDataDirs = @("Local Storage", "IndexedDB", "Session Storage", "WebStorage", "blob_storage", "Network", "shared_proto_db", "databases", "Service Worker", "Partitions")
$CrashpadDirs = @("reports", "completed", "pending", "new")
# Executable names many programs share, so their crash reports cannot be told apart.
$SharedExeNames = @("update", "updater", "uninstall", "uninst", "setup", "install", "installer", "launcher", "helper", "elevate", "crashpad_handler", "crashreporter", "notification_helper", "squirrel", "maintenancetool", "vc_redist.x64", "vc_redist.x86")
# Folder names too general to belong to one app.
$GenericDirNames = @("microsoft", "programs", "program", "app", "apps", "bin", "common", "commonfiles", "windows", "system", "temp", "data", "users", "user", "local", "roaming", "packages", "cache", "logs", "google", "mozilla")

$script:Sha1 = $null
function Get-ShortHash([string]$Text, [int]$Length = 12) {
    if ($null -eq $script:Sha1) { $script:Sha1 = [System.Security.Cryptography.SHA1]::Create() }
    $bytes = $script:Sha1.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Text.ToLowerInvariant()))
    $sb = New-Object System.Text.StringBuilder
    foreach ($b in $bytes) { [void]$sb.Append($b.ToString("x2")) }
    return $sb.ToString().Substring(0, $Length)
}

function Get-Simple([string]$Text) {
    if (-not $Text) { return "" }
    return [regex]::Replace($Text.ToLowerInvariant(), '[^a-z0-9]', '')
}

function Join-PathSafe([string]$Parent, [string]$Child) {
    if (-not $Parent -or -not $Child) { return $null }
    try { return [System.IO.Path]::Combine($Parent, $Child) } catch { return $null }
}

function Test-PlainName([string]$Name) {
    return ([bool]$Name -and $Name.IndexOfAny([System.IO.Path]::GetInvalidFileNameChars()) -lt 0)
}

function Get-RegValue($Key, [string]$Name) {
    try {
        $v = $Key.GetValue($Name, $null)
        if ($v -is [string]) {
            $v = $v.Trim()
            if (-not $v) { return $null }
        }
        return $v
    } catch {
        return $null
    }
}

function Get-RegNumber($Key, [string]$Name) {
    $v = Get-RegValue $Key $Name
    if ($null -eq $v) { return $null }
    try { return [int64]$v } catch { return $null }
}

# Desktop programs: the uninstall records Settings > Apps lists, without Windows components,
# updates and patches of other programs.
function Read-UninstallEntries {
    $out = New-Object 'System.Collections.Generic.List[object]'
    if ($TestRoot) {
        $fixture = Read-JsonFile (Join-Path $TestRoot "apps\inventory.json")
        foreach ($d in @(Get-Prop $fixture "desktop" @())) {
            $out.Add(@{
                key       = [string](Get-Prop $d "key" "")
                regPath   = [string](Get-Prop $d "key" "")
                name      = [string](Get-Prop $d "name" "")
                publisher = Get-Prop $d "publisher" $null
                version   = Get-Prop $d "version" $null
                sizeKb    = Get-Prop $d "sizeKb" $null
                location  = Get-Prop $d "location" $null
                icon      = Get-Prop $d "icon" $null
            })
        }
        return , $out
    }
    $views = @(
        @{ hive = [Microsoft.Win32.RegistryHive]::CurrentUser; view = [Microsoft.Win32.RegistryView]::Default; tag = "HKCU"; path = "HKEY_CURRENT_USER\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" },
        @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; view = [Microsoft.Win32.RegistryView]::Registry64; tag = "HKLM"; path = "HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall" },
        @{ hive = [Microsoft.Win32.RegistryHive]::LocalMachine; view = [Microsoft.Win32.RegistryView]::Registry32; tag = "HKLM32"; path = "HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall" }
    )
    foreach ($v in $views) {
        $base = $null
        $root = $null
        try {
            $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($v.hive, $v.view)
            $root = $base.OpenSubKey("SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall")
            if ($null -eq $root) { continue }
            foreach ($sub in $root.GetSubKeyNames()) {
                $k = $null
                try {
                    $k = $root.OpenSubKey($sub)
                    if ($null -eq $k) { continue }
                    $name = Get-RegValue $k "DisplayName"
                    if (-not ($name -is [string])) { continue }
                    if ((Get-RegNumber $k "SystemComponent") -eq 1) { continue }
                    if ((Get-RegValue $k "ParentKeyName") -or (Get-RegValue $k "ParentDisplayName")) { continue }
                    if ([string](Get-RegValue $k "ReleaseType") -match 'Update|Hotfix') { continue }
                    $out.Add(@{
                        key       = $v.tag + "\" + $sub
                        regPath   = $v.path + "\" + $sub
                        name      = $name
                        publisher = Get-RegValue $k "Publisher"
                        version   = Get-RegValue $k "DisplayVersion"
                        sizeKb    = Get-RegNumber $k "EstimatedSize"
                        location  = Get-RegValue $k "InstallLocation"
                        icon      = Get-RegValue $k "DisplayIcon"
                    })
                } catch {
                } finally {
                    if ($null -ne $k) { $k.Close() }
                }
            }
        } catch {
        } finally {
            if ($null -ne $root) { $root.Close() }
            if ($null -ne $base) { $base.Close() }
        }
    }
    return , $out
}

function Convert-DesktopEntry($Entry) {
    $location = $null
    if ($Entry.location) {
        $l = ([Environment]::ExpandEnvironmentVariables([string]$Entry.location)).Trim().Trim('"').TrimEnd('\')
        if ($l -and [System.IO.Directory]::Exists($l)) { $location = $l }
    }
    $iconPath = $null
    $iconIndex = 0
    if ($Entry.icon) {
        $s = ([Environment]::ExpandEnvironmentVariables([string]$Entry.icon)).Trim()
        $m = [regex]::Match($s, '^(.*?),\s*(-?\d+)$')
        if ($m.Success) {
            $s = $m.Groups[1].Value
            $iconIndex = [int]$m.Groups[2].Value
        }
        $s = $s.Trim().Trim('"')
        if ($s -and [System.IO.File]::Exists($s)) { $iconPath = $s }
    }
    $bytes = $null
    if ($null -ne $Entry.sizeKb) {
        try { if ([int64]$Entry.sizeKb -gt 0) { $bytes = [int64]$Entry.sizeKb * 1024 } } catch {}
    }
    return @{
        id             = "d" + (Get-ShortHash ("desktop|" + $Entry.key))
        source         = "desktop"
        name           = [string]$Entry.name
        publisher      = $(if ($Entry.publisher) { [string]$Entry.publisher } else { $null })
        version        = $(if ($null -ne $Entry.version) { [string]$Entry.version } else { $null })
        installedBytes = $bytes
        location       = $location
        regKey         = [string]$Entry.regPath
        pfn            = $null
        iconPath       = $iconPath
        iconIndex      = $iconIndex
        logo           = $null
        executables    = @()
    }
}

# Microsoft Store apps: packages registered for this user that have an app entry. Frameworks,
# resource packages and Windows system packages are left out.
function Read-StorePackages {
    $out = New-Object 'System.Collections.Generic.List[object]'
    if ($TestRoot) {
        $fixture = Read-JsonFile (Join-Path $TestRoot "apps\inventory.json")
        foreach ($s in @(Get-Prop $fixture "store" @())) {
            $out.Add(@{
                pfn         = [string](Get-Prop $s "pfn" "")
                name        = [string](Get-Prop $s "name" "")
                publisher   = Get-Prop $s "publisher" $null
                version     = Get-Prop $s "version" $null
                location    = Get-Prop $s "location" $null
                executables = @(Get-Prop $s "executables" @())
                logo        = Get-Prop $s "logo" $null
                plate       = Get-Prop $s "plate" $null
            })
        }
        return , $out
    }
    $packages = $null
    try {
        $null = [Windows.Management.Deployment.PackageManager, Windows.Management.Deployment, ContentType = WindowsRuntime]
        $manager = New-Object Windows.Management.Deployment.PackageManager
        $packages = @($manager.FindPackagesForUser(""))
    } catch {
        $packages = $null
    }
    if ($null -eq $packages) { return , $out }
    foreach ($p in $packages) {
        try {
            if ($p.IsFramework -or $p.IsResourcePackage -or $p.IsBundle) { continue }
            $sig = ""
            try { $sig = [string]$p.SignatureKind } catch {}
            if ($sig -eq "System" -or $sig -eq "None") { continue }
            $loc = $null
            try { $loc = $p.InstalledLocation.Path } catch {}
            if (-not $loc -or -not [System.IO.Directory]::Exists($loc)) { continue }
            $manifestPath = Join-Path $loc "AppxManifest.xml"
            if (-not [System.IO.File]::Exists($manifestPath)) { continue }
            $xml = New-Object System.Xml.XmlDocument
            $xml.Load($manifestPath)
            # A package without an app entry is an extension or a service, not an app.
            $entries = @($xml.DocumentElement.Applications.Application | Where-Object { $null -ne $_ })
            if (-not $entries.Count) { continue }
            $exes = @()
            $logo = $null
            $plate = $null
            foreach ($a in $entries) {
                $exe = [string]$a.Executable
                if ($exe) { $exes += [System.IO.Path]::GetFileName($exe) }
                $visual = $a.VisualElements
                if (-not $logo -and $null -ne $visual) {
                    $logo = [string]$visual.Square44x44Logo
                    if (-not $logo) { $logo = [string]$visual.Logo }
                    # The tile colour Windows shows the logo on.
                    $plate = [string]$visual.BackgroundColor
                }
            }
            if (-not $logo) { $logo = [string]$xml.DocumentElement.Properties.Logo }
            $display = $null
            try { $display = [string]$p.DisplayName } catch {}
            if (-not $display -or $display.StartsWith("ms-resource:")) { $display = [string]$p.Id.Name }
            $publisher = $null
            try { $publisher = [string]$p.PublisherDisplayName } catch {}
            if ($publisher -and $publisher.StartsWith("ms-resource:")) { $publisher = $null }
            $ver = $p.Id.Version
            $out.Add(@{
                pfn         = [string]$p.Id.FamilyName
                name        = $display
                publisher   = $publisher
                version     = ("{0}.{1}.{2}.{3}" -f $ver.Major, $ver.Minor, $ver.Build, $ver.Revision)
                location    = $loc
                executables = $exes
                logo        = $logo
                plate       = $plate
            })
        } catch {}
    }
    return , $out
}

function Convert-StorePackage($Package) {
    return @{
        id             = "s" + (Get-ShortHash ("store|" + $Package.pfn))
        source         = "store"
        name           = [string]$Package.name
        publisher      = $(if ($Package.publisher) { [string]$Package.publisher } else { $null })
        version        = $(if ($null -ne $Package.version) { [string]$Package.version } else { $null })
        installedBytes = $null
        location       = $(if ($Package.location) { [string]$Package.location } else { $null })
        regKey         = $null
        pfn            = $Package.pfn
        iconPath       = $null
        iconIndex      = 0
        logo           = $Package.logo
        plate          = $Package.plate
        executables    = @($Package.executables)
    }
}

function Get-InstalledApps([bool]$IncludeStore = $true) {
    $list = New-Object 'System.Collections.Generic.List[object]'
    $seen = @{}
    foreach ($e in (Read-UninstallEntries)) {
        $a = Convert-DesktopEntry $e
        if (-not $a.name) { continue }
        # The same program can be recorded in more than one registry view.
        $sig = (Get-Simple $a.name) + "|" + (Get-Simple ([string]$a.version)) + "|" + (Get-Simple ([string]$a.publisher))
        if ($seen.ContainsKey($sig) -or $seen.ContainsKey($a.id)) { continue }
        $seen[$sig] = $true
        $seen[$a.id] = $true
        $list.Add($a)
    }
    if ($IncludeStore) {
        foreach ($p in (Read-StorePackages)) {
            if (-not $p.pfn -or -not $p.name) { continue }
            $a = Convert-StorePackage $p
            if ($seen.ContainsKey($a.id)) { continue }
            $seen[$a.id] = $true
            $list.Add($a)
        }
    }
    return , @($list | Sort-Object -Property @{ Expression = { $_.name } })
}

# The app's own .exe files: from the Store manifest, the uninstall record's icon, and files in
# the install folder whose names match the app. Shared names such as Update.exe are left out.
function Get-AppExeFiles($App) {
    $files = New-Object 'System.Collections.Generic.List[string]'
    if ($App.source -ne "desktop" -or -not $App.location) { return , $files.ToArray() }
    $simple = Get-Simple $App.name
    if ($simple.Length -lt 3) { return , $files.ToArray() }
    $dirs = @($App.location)
    try {
        # Squirrel installs keep the program in app-<version> folders.
        $versions = @([System.IO.Directory]::GetDirectories($App.location, "app-*") | Sort-Object -Descending)
        if ($versions.Count) { $dirs += $versions[0] }
    } catch {}
    foreach ($d in $dirs) {
        $found = @()
        try { $found = [System.IO.Directory]::GetFiles($d, "*.exe") } catch {}
        foreach ($f in $found) {
            $base = [System.IO.Path]::GetFileNameWithoutExtension($f)
            $b = Get-Simple $base
            if ($b.Length -lt 3 -or $base.ToLowerInvariant() -in $SharedExeNames) { continue }
            if ($simple.Contains($b) -or $b.Contains($simple)) { $files.Add($f) }
        }
    }
    return , $files.ToArray()
}

function Get-AppExeNames($App) {
    $names = New-Object 'System.Collections.Generic.List[string]'
    $candidates = @()
    foreach ($e in @($App.executables)) { if ($e) { $candidates += [string]$e } }
    if ($App.iconPath) { $candidates += [System.IO.Path]::GetFileName($App.iconPath) }
    foreach ($f in (Get-AppExeFiles $App)) { $candidates += [System.IO.Path]::GetFileName($f) }
    foreach ($c in $candidates) {
        if (-not $c.EndsWith(".exe", [StringComparison]::OrdinalIgnoreCase) -or -not (Test-PlainName $c)) { continue }
        $base = [System.IO.Path]::GetFileNameWithoutExtension($c).ToLowerInvariant()
        if ($base -in $SharedExeNames -or $base -match '^unins\d+$') { continue }
        $dup = $false
        foreach ($n in $names) { if ($n -ieq $c) { $dup = $true; break } }
        if (-not $dup -and $names.Count -lt 8) { $names.Add($c) }
    }
    return , $names.ToArray()
}

# ---------------------------------------------------------------- app icons

$AppIconSource = @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace WinCleaner
{
    public static class AppIcons
    {
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern uint PrivateExtractIcons(string file, int index, int cx, int cy, IntPtr[] icons, uint[] ids, uint count, uint flags);

        [DllImport("user32.dll")]
        static extern bool DestroyIcon(IntPtr icon);

        // Saves the icon at index in an .exe, .dll or .ico file as a square PNG.
        public static bool SaveFromFile(string file, int index, int size, string target)
        {
            IntPtr[] handles = new IntPtr[1];
            uint[] ids = new uint[1];
            uint n = PrivateExtractIcons(file, index, size, size, handles, ids, 1, 0);
            if (n == 0 || n == 0xFFFFFFFF || handles[0] == IntPtr.Zero) return false;
            try
            {
                using (Icon icon = Icon.FromHandle(handles[0]))
                using (Bitmap bmp = icon.ToBitmap())
                {
                    return SaveScaled(bmp, size, target);
                }
            }
            finally
            {
                DestroyIcon(handles[0]);
            }
        }

        // plate is "#RRGGBB" for Store logos: a white single-colour logo is drawn on that colour,
        // the way Windows shows it on a tile. Any other logo is saved as it is.
        public static bool SaveFromImage(string file, int size, string target, string plate)
        {
            using (Image img = Image.FromFile(file))
            {
                if (!string.IsNullOrEmpty(plate))
                {
                    using (Bitmap bmp = new Bitmap(img))
                    {
                        Rectangle box;
                        if (IsLightGlyph(bmp, out box)) return SavePlated(bmp, box, size, target, ParseHex(plate));
                    }
                }
                return SaveScaled(img, size, target);
            }
        }

        // Mostly transparent, and nearly every opaque pixel white or close to it.
        static bool IsLightGlyph(Bitmap bmp, out Rectangle box)
        {
            int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
            long total = 0, clear = 0, opaque = 0, light = 0;
            for (int y = 0; y < bmp.Height; y++)
            {
                for (int x = 0; x < bmp.Width; x++)
                {
                    Color c = bmp.GetPixel(x, y);
                    total++;
                    if (c.A < 32) { clear++; continue; }
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                    if (c.A < 128) continue;
                    opaque++;
                    if (Math.Min(c.R, Math.Min(c.G, c.B)) >= 224) light++;
                }
            }
            box = maxX < 0 ? Rectangle.Empty : new Rectangle(minX, minY, maxX - minX + 1, maxY - minY + 1);
            return opaque > 0 && light * 100 >= opaque * 92 && clear * 100 >= total * 15;
        }

        static Color ParseHex(string hex)
        {
            string h = hex.TrimStart('#');
            if (h.Length == 8) h = h.Substring(2);
            int v = Convert.ToInt32(h, 16);
            return Color.FromArgb(255, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF);
        }

        // A rounded tile in the plate colour with the logo centred at 62% of its size.
        static bool SavePlated(Bitmap src, Rectangle box, int size, string target, Color plate)
        {
            using (Bitmap dst = new Bitmap(size, size, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(dst))
                {
                    g.Clear(Color.Transparent);
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    float d = size * 0.32f;
                    using (GraphicsPath path = new GraphicsPath())
                    using (SolidBrush brush = new SolidBrush(plate))
                    {
                        path.AddArc(0, 0, d, d, 180, 90);
                        path.AddArc(size - d, 0, d, d, 270, 90);
                        path.AddArc(size - d, size - d, d, d, 0, 90);
                        path.AddArc(0, size - d, d, d, 90, 90);
                        path.CloseFigure();
                        g.FillPath(brush, path);
                    }
                    float inner = size * 0.62f;
                    float scale = Math.Min(inner / box.Width, inner / box.Height);
                    float w = box.Width * scale;
                    float h = box.Height * scale;
                    g.DrawImage(src, new RectangleF((size - w) / 2f, (size - h) / 2f, w, h), new RectangleF(box.X, box.Y, box.Width, box.Height), GraphicsUnit.Pixel);
                }
                return SavePng(dst, target);
            }
        }

        static bool SavePng(Bitmap dst, string target)
        {
            string tmp = target + ".tmp";
            dst.Save(tmp, ImageFormat.Png);
            if (System.IO.File.Exists(target)) System.IO.File.Delete(target);
            System.IO.File.Move(tmp, target);
            return true;
        }

        static bool SaveScaled(Image src, int size, string target)
        {
            if (src.Width <= 0 || src.Height <= 0) return false;
            using (Bitmap dst = new Bitmap(size, size, PixelFormat.Format32bppArgb))
            {
                using (Graphics g = Graphics.FromImage(dst))
                {
                    g.Clear(Color.Transparent);
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    float scale = Math.Min((float)size / src.Width, (float)size / src.Height);
                    float w = src.Width * scale;
                    float h = src.Height * scale;
                    g.DrawImage(src, (size - w) / 2f, (size - h) / 2f, w, h);
                }
                return SavePng(dst, target);
            }
        }
    }
}
'@

$script:IconsReady = $null
function Initialize-AppIcons {
    if ($null -ne $script:IconsReady) { return $script:IconsReady }
    try {
        Add-Type -AssemblyName System.Drawing
        if (-not ("WinCleaner.AppIcons" -as [type])) {
            Add-Type -TypeDefinition $AppIconSource -Language CSharp -ReferencedAssemblies System.Drawing -ErrorAction Stop
        }
        [void][System.IO.Directory]::CreateDirectory($IconsDir)
        $script:IconsReady = $true
    } catch {
        $script:IconsReady = $false
    }
    return $script:IconsReady
}

# Store logos come in scale and target-size variants; the unplated ones suit both themes.
function Find-PackageLogo([string]$Root, [string]$Relative) {
    if (-not $Root -or -not $Relative) { return $null }
    $rel = $Relative.Replace('/', '\')
    $dir = Join-PathSafe $Root ([System.IO.Path]::GetDirectoryName($rel))
    if (-not $dir -or -not [System.IO.Directory]::Exists($dir)) { return $null }
    $base = [System.IO.Path]::GetFileNameWithoutExtension($rel)
    $ext = [System.IO.Path]::GetExtension($rel)
    foreach ($q in @("targetsize-64_altform-unplated", "targetsize-48_altform-unplated", "targetsize-64", "targetsize-48", "targetsize-32_altform-unplated", "targetsize-32", "scale-200", "scale-150", "scale-100", "scale-400")) {
        $f = Join-PathSafe $dir ($base + "." + $q + $ext)
        if ($f -and [System.IO.File]::Exists($f)) { return $f }
    }
    $exact = Join-PathSafe $Root $rel
    if ($exact -and [System.IO.File]::Exists($exact)) { return $exact }
    try {
        $any = [System.IO.Directory]::GetFiles($dir, $base + ".*" + $ext)
        if ($any.Length) { return $any[0] }
    } catch {}
    return $null
}

function Get-AppIconSource($App) {
    if ($App.source -eq "store") {
        $logo = Find-PackageLogo $App.location $App.logo
        if ($logo) { return @{ path = $logo; index = 0; kind = "image" } }
        return $null
    }
    if ($App.iconPath) {
        $ext = [System.IO.Path]::GetExtension($App.iconPath).ToLowerInvariant()
        if ($ext -in @(".png", ".jpg", ".jpeg", ".bmp", ".gif")) { return @{ path = $App.iconPath; index = 0; kind = "image" } }
        return @{ path = $App.iconPath; index = [int]$App.iconIndex; kind = "file" }
    }
    $exe = Get-AppExeFiles $App
    if ($exe.Count) { return @{ path = $exe[0]; index = 0; kind = "file" } }
    return $null
}

# Windows shows a white Store logo on the package's tile colour, or on the accent colour when
# the package has none. The colour has to be dark enough for the white logo.
function Get-HexLight([string]$Hex) {
    $h = $Hex.TrimStart('#')
    if ($h.Length -eq 8) { $h = $h.Substring(2) }
    $r = [Convert]::ToInt32($h.Substring(0, 2), 16)
    $g = [Convert]::ToInt32($h.Substring(2, 2), 16)
    $b = [Convert]::ToInt32($h.Substring(4, 2), 16)
    return ((0.2126 * $r + 0.7152 * $g + 0.0722 * $b) / 255)
}

$script:AccentHex = $null
function Get-AccentHex {
    if ($script:AccentHex) { return $script:AccentHex }
    $hex = "#0078D4"
    if (-not $TestRoot) {
        try {
            $v = [Microsoft.Win32.Registry]::GetValue("HKEY_CURRENT_USER\Software\Microsoft\Windows\DWM", "AccentColor", $null)
            if ($null -ne $v) {
                # Stored as 0xAABBGGRR.
                $b = [BitConverter]::GetBytes([int64]$v)
                $hex = "#{0:X2}{1:X2}{2:X2}" -f $b[0], $b[1], $b[2]
            }
        } catch {}
    }
    $script:AccentHex = $hex
    return $hex
}

function Get-PlateColor($App) {
    $c = [string]$App.plate
    if ($c -match '^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$' -and (Get-HexLight $c) -le 0.6) { return $c.ToUpperInvariant() }
    $a = Get-AccentHex
    if ((Get-HexLight $a) -le 0.6) { return $a }
    return "#005FB8"
}

function Get-IconFileName($App, $Source) {
    $stamp = ""
    try { $stamp = [System.IO.File]::GetLastWriteTimeUtc($Source.path).Ticks.ToString() } catch {}
    $key = $Source.path + "|" + $Source.index + "|" + $stamp
    # A Store logo's file follows the tile colour it may be drawn on.
    if ($App.source -eq "store") { $key += "|plate " + (Get-PlateColor $App) }
    return $App.id + "-" + (Get-ShortHash $key 8) + ".png"
}

# The icon file an earlier app scan saved, found without extracting anything.
function Get-CachedIcon($App) {
    $src = Get-AppIconSource $App
    if ($null -eq $src) { return $null }
    $name = Get-IconFileName $App $src
    if ([System.IO.File]::Exists((Join-Path $IconsDir $name))) { return $name }
    # Until the next app check saves the current file, the earlier one still shows the app.
    try {
        $old = [System.IO.Directory]::GetFiles($IconsDir, $App.id + "-*.png")
        if ($old.Length) { return [System.IO.Path]::GetFileName($old[0]) }
    } catch {}
    return $null
}

function Save-AppIcon($App) {
    $src = Get-AppIconSource $App
    if ($null -eq $src) { return $null }
    $name = Get-IconFileName $App $src
    $target = Join-Path $IconsDir $name
    if ([System.IO.File]::Exists($target)) { return $name }
    if (-not (Initialize-AppIcons)) { return $null }
    $ok = $false
    try {
        if ($src.kind -eq "file") { $ok = [WinCleaner.AppIcons]::SaveFromFile($src.path, [int]$src.index, 64, $target) }
        else {
            $plate = $(if ($App.source -eq "store") { Get-PlateColor $App } else { "" })
            $ok = [WinCleaner.AppIcons]::SaveFromImage($src.path, 64, $target, $plate)
        }
    } catch {
        $ok = $false
    }
    if (-not $ok) { return $null }
    # An app that changed its icon keeps only the new file.
    try {
        foreach ($old in [System.IO.Directory]::GetFiles($IconsDir, $App.id + "-*.png")) {
            if (-not $old.Equals($target, [StringComparison]::OrdinalIgnoreCase)) { [System.IO.File]::Delete($old) }
        }
    } catch {}
    return $name
}

# ---------------------------------------------------------------- app folder rules

# A folder record is one folder ("dir"), the subfolders of a folder that match a pattern
# ("dirs", such as one app's crash reports), or the files of a folder that match ("files").
function New-FolderSet {
    return @{ list = (New-Object 'System.Collections.Generic.List[object]'); seen = @{} }
}

# $Source names where a folder comes from when the app's rule does not say it.
function Add-AppFolder($Set, [string]$Category, [string]$Path, [string]$Source = "") {
    if (-not $Path) { return }
    $p = $Path.TrimEnd('\')
    $id = $p.ToLowerInvariant()
    if ($Set.seen.ContainsKey($id) -or -not [System.IO.Directory]::Exists($p)) { return }
    $Set.seen[$id] = $true
    $rec = [ordered]@{ category = $Category; path = $p; pattern = $null; kind = "dir" }
    if ($Source) { $rec.src = $Source }
    $Set.list.Add($rec)
}

# Pattern records are kept only while something matches, so every listed record is real.
function Add-AppPattern($Set, [string]$Category, [string]$Dir, [string]$Pattern, [string]$Kind) {
    if (-not $Dir) { return }
    $p = $Dir.TrimEnd('\')
    $id = ($p + "|" + $Pattern).ToLowerInvariant()
    if ($Set.seen.ContainsKey($id) -or -not [System.IO.Directory]::Exists($p)) { return }
    $has = $false
    try {
        # GetEnumerator on the call itself: through a variable PowerShell would expand the list.
        if ($Kind -eq "dirs") { $en = [System.IO.Directory]::EnumerateDirectories($p, $Pattern).GetEnumerator() }
        else { $en = [System.IO.Directory]::EnumerateFiles($p, $Pattern).GetEnumerator() }
        try { $has = $en.MoveNext() } finally { $en.Dispose() }
    } catch {
        $has = $false
    }
    if (-not $has) { return }
    $Set.seen[$id] = $true
    $Set.list.Add([ordered]@{ category = $Category; path = $p; pattern = $Pattern; kind = $Kind })
}

function Test-ChromiumBase([string]$Dir) {
    if (-not $Dir -or -not [System.IO.Directory]::Exists($Dir)) { return $false }
    return ([System.IO.File]::Exists((Join-Path $Dir "Local State")) -or [System.IO.File]::Exists((Join-Path $Dir "Preferences")))
}

# Electron keeps its profile in the user-data folder itself; Chromium and WebView2 keep it in
# Default and Profile N subfolders, with the shader caches one level up.
function Get-ChromiumProfileDirs([string]$Base) {
    $def = Join-Path $Base "Default"
    if (-not ([System.IO.File]::Exists((Join-Path $def "Preferences")) -or [System.IO.Directory]::Exists((Join-Path $def "Cache")))) {
        return , @($Base)
    }
    $dirs = @($def)
    try {
        foreach ($d in @([System.IO.Directory]::GetDirectories($Base, "Profile *") | Sort-Object)) {
            if ([System.IO.File]::Exists((Join-Path $d "Preferences"))) { $dirs += $d }
        }
    } catch {}
    return , $dirs
}

function Add-ChromiumCacheFolders($Set, [string]$Base) {
    if (-not $Base -or -not [System.IO.Directory]::Exists($Base)) { return }
    $profiles = Get-ChromiumProfileDirs $Base
    foreach ($p in $profiles) {
        foreach ($d in $ChromiumCacheDirs) { Add-AppFolder $Set "cache" (Join-Path $p $d) }
    }
    if ($profiles[0] -ne $Base) {
        foreach ($d in $ChromiumCacheDirs) { Add-AppFolder $Set "cache" (Join-Path $Base $d) }
    }
}

function Add-ChromiumFolders($Set, [string]$Base, [bool]$WithData) {
    Add-ChromiumCacheFolders $Set $Base
    Add-AppFolder $Set "logs" (Join-Path $Base "logs")
    foreach ($d in $CrashpadDirs) { Add-AppFolder $Set "crash" (Join-Path $Base ("Crashpad\" + $d)) }
    if ($WithData) {
        foreach ($p in (Get-ChromiumProfileDirs $Base)) {
            foreach ($d in $ChromiumDataDirs) { Add-AppFolder $Set "data" (Join-Path $p $d) }
        }
    }
}

# Chromium user-data folders a few levels inside a folder that belongs to one app.
function Find-ChromiumBases([string]$Root, [int]$Depth) {
    $found = New-Object 'System.Collections.Generic.List[string]'
    if (-not $Root -or -not [System.IO.Directory]::Exists($Root)) { return , $found.ToArray() }
    $queue = New-Object 'System.Collections.Generic.Queue[object]'
    $queue.Enqueue(@($Root, 0))
    $visited = 0
    while ($queue.Count -gt 0 -and $visited -lt 400) {
        $item = $queue.Dequeue()
        $dir = [string]$item[0]
        $level = [int]$item[1]
        $visited++
        if ($level -gt 0 -and (Test-ChromiumBase $dir)) {
            $found.Add($dir)
            continue
        }
        if ($level -ge $Depth) { continue }
        $subs = @()
        try { $subs = (New-Object System.IO.DirectoryInfo($dir)).GetDirectories() } catch {}
        foreach ($s in $subs) {
            if ((([int]$s.Attributes) -band 0x400) -ne 0) { continue }
            $queue.Enqueue(@($s.FullName, ($level + 1)))
        }
    }
    return , $found.ToArray()
}

function Find-NamedFolders([string]$Root, [string]$Name, [int]$Depth) {
    $found = New-Object 'System.Collections.Generic.List[string]'
    if (-not $Root -or -not [System.IO.Directory]::Exists($Root)) { return , $found.ToArray() }
    $queue = New-Object 'System.Collections.Generic.Queue[object]'
    $queue.Enqueue(@($Root, 0))
    $visited = 0
    while ($queue.Count -gt 0 -and $visited -lt 400) {
        $item = $queue.Dequeue()
        $dir = [string]$item[0]
        $level = [int]$item[1]
        $visited++
        if ($level -ge $Depth) { continue }
        $subs = @()
        try { $subs = (New-Object System.IO.DirectoryInfo($dir)).GetDirectories() } catch {}
        foreach ($s in $subs) {
            if ((([int]$s.Attributes) -band 0x400) -ne 0) { continue }
            if ($s.Name -ieq $Name) {
                $found.Add($s.FullName)
                continue
            }
            $queue.Enqueue(@($s.FullName, ($level + 1)))
        }
    }
    return , $found.ToArray()
}

# Browser profiles belong to Browser cache, temp files to User temp and WinCleaner's own window
# profile to WinCleaner, so an app folder rule never reaches into them.
$ExcludedAppRoots = @(
    @(
        (Join-Path $Paths.browserLocal "Microsoft\Edge\User Data"),
        (Join-Path $Paths.browserLocal "Google\Chrome\User Data"),
        (Join-Path $Paths.browserLocal "Mozilla\Firefox"),
        (Join-Path $Paths.browserRoaming "Mozilla\Firefox"),
        (Join-Path $BaseDir ".webview2-profile"),
        (Join-Path $BaseDir ".edge-profile"),
        (Join-Path $BaseDir ".chrome-profile"),
        (Join-Path $BaseDir ".brave-profile"),
        $Paths.userTemp
    ) | Where-Object { $_ }
)

function Test-ExcludedAppPath([string]$Path) {
    foreach ($r in $ExcludedAppRoots) {
        if ((Test-PathInside $Path $r) -or (Test-PathInside $r $Path)) { return $true }
    }
    return $false
}

# The subfolder of $Parent called $Name, with the folder's own spelling, or $null.
function Get-RealDir([string]$Parent, [string]$Name) {
    if (-not $Parent -or -not $Name -or -not [System.IO.Directory]::Exists($Parent)) { return $null }
    try {
        $m = [System.IO.Directory]::GetDirectories($Parent, $Name)
        if ($m.Length -ge 1) { return $m[0] }
    } catch {}
    return $null
}

# Top-level AppData folders by simplified name, so "open-whispr" is found for OpenWhispr. A
# reverse-domain name such as ai.unsloth.studio, which Tauri and WebView2 apps use, is also
# found without its first one or two parts (unsloth-studio.exe).
$script:DirIndex = @{}
function Get-DirIndex([string]$Root) {
    if ($script:DirIndex.ContainsKey($Root)) { return $script:DirIndex[$Root] }
    $map = @{}
    $dirs = @()
    try { $dirs = (New-Object System.IO.DirectoryInfo($Root)).GetDirectories() } catch {}
    foreach ($d in $dirs) {
        if ((([int]$d.Attributes) -band 0x400) -ne 0) { continue }
        $keys = @(Get-Simple $d.Name)
        if ($d.Name -match '^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){2,}$') {
            $parts = $d.Name.Split('.')
            $keys += Get-Simple (($parts | Select-Object -Skip 1) -join '')
            # com.vendor.app.desktop also as app.desktop, never as a single trailing word.
            if ($parts.Length -ge 4) { $keys += Get-Simple (($parts | Select-Object -Skip 2) -join '') }
        }
        foreach ($k in ($keys | Select-Object -Unique)) {
            if ($k.Length -lt 4) { continue }
            if (-not $map.ContainsKey($k)) { $map[$k] = New-Object 'System.Collections.Generic.List[string]' }
            $map[$k].Add($d.FullName)
        }
    }
    $script:DirIndex[$Root] = $map
    return $map
}

function Find-SimilarDirs([string]$Root, [string]$Name) {
    $k = Get-Simple $Name
    if ($k.Length -lt 4) { return , @() }
    $map = Get-DirIndex $Root
    if ($map.ContainsKey($k)) { return , $map[$k].ToArray() }
    return , @()
}

# The folders a desktop app was installed in: its recorded install folder and its icon's
# folder. Installer caches hold the setup program, not the app.
function Get-AppInstallDirs($App) {
    $dirs = New-Object 'System.Collections.Generic.List[string]'
    if ($App.source -ne "desktop") { return , $dirs.ToArray() }
    $cands = @()
    if ($App.location) { $cands += [string]$App.location }
    if ($App.iconPath) {
        $d = [System.IO.Path]::GetDirectoryName([string]$App.iconPath)
        if ($d -and $d -notmatch '\\(Package Cache|Installer)(\\|$)') { $cands += $d }
    }
    foreach ($c in $cands) {
        $c = $c.TrimEnd('\')
        if (-not $c -or -not [System.IO.Directory]::Exists($c)) { continue }
        $dup = $false
        foreach ($x in $dirs) { if ($x -ieq $c) { $dup = $true; break } }
        if (-not $dup) { $dirs.Add($c) }
    }
    return , $dirs.ToArray()
}

# An install folder's path below Program Files or AppData\Local\Programs, without a trailing
# Application folder: Chromium-based programs keep their profile at that path in AppData.
function Get-InstallRelPaths($App) {
    $out = New-Object 'System.Collections.Generic.List[string]'
    foreach ($d in (Get-AppInstallDirs $App)) {
        foreach ($r in $ProgramRoots) {
            if ($d.Length -le $r.Length + 1 -or -not (Test-PathInside $d $r)) { continue }
            $rel = $d.Substring($r.Length + 1)
            if ([System.IO.Path]::GetFileName($rel) -ieq "Application") { $rel = [System.IO.Path]::GetDirectoryName($rel) }
            if ($rel -and (Get-Simple $rel) -notin $GenericDirNames) {
                $dup = $false
                foreach ($x in $out) { if ($x -ieq $rel) { $dup = $true; break } }
                if (-not $dup) { $out.Add($rel) }
            }
            break
        }
    }
    return , $out.ToArray()
}

# electron-builder apps name the folder their updates download to in resources\app-update.yml.
# Only a folder of its own, named "<app>-updater" as electron-builder does, is accepted.
function Get-UpdaterDirs($App) {
    $out = @()
    foreach ($d in (Get-AppInstallDirs $App)) {
        $yml = Join-Path $d "resources\app-update.yml"
        if (-not [System.IO.File]::Exists($yml)) { continue }
        $lines = @()
        try { $lines = [System.IO.File]::ReadAllLines($yml) } catch {}
        foreach ($l in $lines) {
            $m = [regex]::Match($l, '^\s*updaterCacheDirName:\s*["'']?([^"''#]+?)["'']?\s*$')
            if (-not $m.Success) { continue }
            $n = $m.Groups[1].Value.Trim()
            if ($n -match '^[A-Za-z0-9][A-Za-z0-9._ -]*-updater$' -and (Test-PlainName $n)) { $out += (Join-Path $AppRoots.local $n) }
        }
    }
    return , $out
}

function Get-AppDirNames($App) {
    $names = New-Object 'System.Collections.Generic.List[string]'
    $candidates = @(
        [string]$App.name,
        [regex]::Replace([string]$App.name, '\s*\((x64|x86|64-bit|32-bit|user|machine)\)\s*$', '', 'IgnoreCase'),
        [regex]::Replace([string]$App.name, '\s+v?\d+(\.\d+)+.*$', '')
    )
    if ($App.location) { $candidates += [System.IO.Path]::GetFileName($App.location) }
    foreach ($e in (Get-AppExeNames $App)) {
        $candidates += [System.IO.Path]::GetFileNameWithoutExtension($e)
        # WebView2 apps can keep their profile in a folder named after the .exe file.
        $candidates += $e
    }
    # A publisher whose name starts the app's name, such as BitBrowser for BitBrowser Global.
    if ($App.publisher) {
        $pub = ([string]$App.publisher).Trim().TrimEnd('.')
        $ps = Get-Simple $pub
        if ($ps.Length -ge 4 -and (Get-Simple ([string]$App.name)).StartsWith($ps)) { $candidates += $pub }
    }
    foreach ($c in $candidates) {
        if (-not $c) { continue }
        $n = ([string]$c).Trim().TrimEnd('.')
        if ($n.Length -lt 3 -or -not (Test-PlainName $n)) { continue }
        if ((Get-Simple $n) -in $GenericDirNames) { continue }
        $dup = $false
        foreach ($x in $names) { if ($x -ieq $n) { $dup = $true; break } }
        if (-not $dup) { $names.Add($n) }
    }
    return , $names.ToArray()
}

# Desktop apps: Chromium-style user-data folders (Electron, WebView2, CEF) and a logs folder in
# the app's own AppData folder, found by the app's name, its install path or its .exe names,
# plus the update downloads folder its updater names.
function Add-DesktopGenericFolders($App, $Set, [bool]$WithData) {
    $publishers = @()
    if ($App.publisher) {
        $pub = ([string]$App.publisher).Trim().TrimEnd('.')
        if (Test-PlainName $pub) { $publishers += $pub }
        $first = ($pub -split '[\s,]+')[0]
        if ($first -and $first.Length -ge 3 -and (Test-PlainName $first) -and $first -ne $pub) { $publishers += $first }
    }
    $folders = New-Object 'System.Collections.Generic.List[string]'
    foreach ($n in (Get-AppDirNames $App)) {
        foreach ($root in @($AppRoots.roaming, $AppRoots.local)) {
            $folders.Add((Get-RealDir $root $n))
            foreach ($s in (Find-SimilarDirs $root $n)) { $folders.Add($s) }
            foreach ($p in $publishers) { $folders.Add((Get-RealDir (Get-RealDir $root $p) $n)) }
        }
    }
    foreach ($rel in (Get-InstallRelPaths $App)) {
        foreach ($root in @($AppRoots.local, $AppRoots.roaming)) { $folders.Add((Join-PathSafe $root $rel)) }
    }
    # WebView2's own default: a folder named after the .exe, next to it.
    foreach ($d in (Get-AppInstallDirs $App)) {
        foreach ($e in (Get-AppExeNames $App)) { $folders.Add((Join-PathSafe $d ($e + ".WebView2"))) }
    }
    $done = @{}
    foreach ($c in $folders) {
        if (-not $c) { continue }
        $k = $c.TrimEnd('\').ToLowerInvariant()
        if ($done.ContainsKey($k)) { continue }
        $done[$k] = $true
        if (-not [System.IO.Directory]::Exists($c) -or (Test-ExcludedAppPath $c)) { continue }
        foreach ($b in @($c, (Join-Path $c "User Data"), (Join-Path $c "EBWebView"), (Join-Path $c "CefCache"))) {
            if (Test-ChromiumBase $b) { Add-ChromiumFolders $Set $b $WithData }
        }
        Add-AppFolder $Set "logs" (Join-Path $c "logs")
    }
    foreach ($u in (Get-UpdaterDirs $App)) { Add-AppFolder $Set "cache" $u "updater" }
}

# Store apps: the package's own temp and web cache folders, and the Chromium or WebView2
# user-data folders and logs folders inside its package data. App data is the package data.
function Add-StoreFolders($App, $Set, [bool]$WithData) {
    if (-not $App.pfn) { return }
    $r = Join-PathSafe $AppRoots.packages $App.pfn
    if (-not $r -or -not [System.IO.Directory]::Exists($r)) { return }
    Add-AppFolder $Set "temp" (Join-Path $r "TempState")
    Add-AppFolder $Set "temp" (Join-Path $r "AC\Temp")
    Add-AppFolder $Set "cache" (Join-Path $r "AC\INetCache")
    foreach ($top in @("LocalCache", "LocalState")) {
        $t = Join-Path $r $top
        foreach ($b in (Find-ChromiumBases $t 4)) { Add-ChromiumFolders $Set $b $false }
        foreach ($l in (Find-NamedFolders $t "logs" 3)) { Add-AppFolder $Set "logs" $l }
    }
    if ($WithData) {
        foreach ($d in @("LocalState", "RoamingState", "Settings", "LocalCache")) { Add-AppFolder $Set "data" (Join-Path $r $d) }
    }
}

# Windows Error Reporting keeps crash and hang reports per executable, for this user and for the
# whole PC, and crash dumps are files named after the executable.
function Add-CrashReportFolders($App, $Set) {
    $wer = @(
        (Join-Path $AppRoots.local "Microsoft\Windows\WER\ReportArchive"),
        (Join-Path $AppRoots.local "Microsoft\Windows\WER\ReportQueue"),
        (Join-Path $AppRoots.programData "Microsoft\Windows\WER\ReportArchive"),
        (Join-Path $AppRoots.programData "Microsoft\Windows\WER\ReportQueue")
    )
    foreach ($exe in (Get-AppExeNames $App)) {
        foreach ($w in $wer) {
            Add-AppPattern $Set "crash" $w ("AppCrash_" + $exe + "_*") "dirs"
            Add-AppPattern $Set "crash" $w ("AppHang_" + $exe + "_*") "dirs"
        }
        Add-AppPattern $Set "crash" (Join-Path $AppRoots.local "CrashDumps") ($exe + ".*.dmp") "files"
    }
}

# A setting from a "name = value" line of a config file, or $null.
function Get-ConfigValue([string]$File, [string]$Pattern) {
    if (-not $File -or -not [System.IO.File]::Exists($File)) { return $null }
    try {
        foreach ($l in [System.IO.File]::ReadAllLines($File)) {
            $m = [regex]::Match($l, '^\s*(' + $Pattern + ')\s*=\s*(.+?)\s*$', 'IgnoreCase')
            if ($m.Success) { return [Environment]::ExpandEnvironmentVariables($m.Groups[2].Value.Trim('"')).TrimEnd('\') }
        }
    } catch {}
    return $null
}

# npm's cache folder: the npm_config_cache setting, the cache line of the user's .npmrc, or
# npm's default in AppData\Local. Only npm's own subfolders of it are ever listed.
function Get-NpmCacheDir {
    if (-not $TestRoot) {
        if ($env:npm_config_cache) { return ([string]$env:npm_config_cache).Trim('"').TrimEnd('\') }
        $v = Get-ConfigValue (Join-Path $ProfileDir ".npmrc") "cache"
        if ($v) { return $v }
    }
    return (Join-Path $AppRoots.local "npm-cache")
}

# pip's cache folder: PIP_CACHE_DIR, cache-dir in pip.ini, or pip's default in AppData\Local.
function Get-PipCacheDir {
    if (-not $TestRoot) {
        if ($env:PIP_CACHE_DIR) { return ([string]$env:PIP_CACHE_DIR).Trim('"').TrimEnd('\') }
        foreach ($ini in @((Join-Path $AppRoots.roaming "pip\pip.ini"), (Join-Path $ProfileDir "pip\pip.ini"))) {
            $v = Get-ConfigValue $ini "cache[-_]dir"
            if ($v) { return $v }
        }
    }
    $d = Get-RealDir (Join-Path $AppRoots.local "pip") "cache"
    if ($d) { return $d }
    return (Join-Path $AppRoots.local "pip\Cache")
}

# Telegram Desktop's folders holding tdata: AppData\Roaming\Telegram Desktop, a portable copy's
# install folder, or for the Store version the package's virtualized Roaming folder.
function Get-TelegramBases($App) {
    $out = @()
    $cands = @()
    if ($App.source -eq "store") {
        $roam = Join-PathSafe (Join-PathSafe $AppRoots.packages $App.pfn) "LocalCache\Roaming"
        if ($roam -and [System.IO.Directory]::Exists($roam)) {
            try { $cands = [System.IO.Directory]::GetDirectories($roam) } catch {}
        }
    } else {
        $cands = @((Join-Path $AppRoots.roaming "Telegram Desktop")) + @(Get-AppInstallDirs $App)
    }
    foreach ($d in $cands) {
        if ($d -and [System.IO.Directory]::Exists((Join-Path $d "tdata")) -and $out -notcontains $d) { $out += $d }
    }
    return , $out
}

function Get-SteamFolder($App) {
    $candidates = @($App.location)
    if ($App.iconPath) { $candidates += [System.IO.Path]::GetDirectoryName($App.iconPath) }
    foreach ($c in $candidates) {
        if ($c -and [System.IO.File]::Exists((Join-Path $c "steam.exe"))) { return $c.TrimEnd('\') }
    }
    return $null
}

# Hand-checked rules for apps whose folders the generic layouts do not describe. Game saves,
# scene collections, offline downloads and chat files are never part of a cleanup category.
function Add-CuratedFolders($App, $Set, [bool]$WithData) {
    $name = [string]$App.name
    $pub = [string]$App.publisher
    $desktop = ($App.source -eq "desktop")
    if ($desktop -and $name -match '^Steam$' -and $pub -match 'Valve') {
        $s = Get-SteamFolder $App
        if ($s) {
            Add-AppFolder $Set "cache" (Join-Path $s "appcache\httpcache")
            Add-AppFolder $Set "cache" (Join-Path $s "appcache\librarycache")
            Add-AppFolder $Set "logs" (Join-Path $s "logs")
            Add-AppFolder $Set "crash" (Join-Path $s "dumps")
        }
        # The client's web views: their cache folders only, never cookies or site storage.
        Add-ChromiumCacheFolders $Set (Join-Path $AppRoots.local "Steam\htmlcache")
        return @{ rule = "steam"; processes = @("steam.exe", "steamwebhelper.exe") }
    }
    if ($desktop -and $name -match '^Epic Games Launcher$' -and $pub -match 'Epic Games') {
        $saved = Join-Path $AppRoots.local "EpicGamesLauncher\Saved"
        Add-AppPattern $Set "cache" $saved "webcache*" "dirs"
        Add-AppFolder $Set "logs" (Join-Path $saved "Logs")
        if ($WithData) { Add-AppFolder $Set "data" (Join-Path $saved "Config") }
        return @{ rule = "epic"; processes = @("EpicGamesLauncher.exe", "EpicWebHelper.exe") }
    }
    if ($desktop -and $name -match '^Battle\.net$' -and $pub -match 'Blizzard') {
        $b = Join-Path $AppRoots.local "Battle.net"
        Add-AppFolder $Set "cache" (Join-Path $b "Cache")
        Add-AppFolder $Set "logs" (Join-Path $b "Logs")
        return @{ rule = "battlenet"; processes = @("Battle.net.exe") }
    }
    if ($desktop -and $name -match '^OBS Studio$' -and $pub -match 'OBS') {
        $o = Join-Path $AppRoots.roaming "obs-studio"
        Add-AppFolder $Set "logs" (Join-Path $o "logs")
        Add-AppFolder $Set "logs" (Join-Path $o "profiler_data")
        Add-AppFolder $Set "crash" (Join-Path $o "crashes")
        Add-ChromiumCacheFolders $Set (Join-Path $o "plugin_config\obs-browser")
        if ($WithData) { Add-AppFolder $Set "data" (Join-Path $o "basic") }
        return @{ rule = "obs"; processes = @("obs64.exe", "obs32.exe") }
    }
    if (($desktop -and $name -match '^Spotify$' -and $pub -match 'Spotify') -or ($App.source -eq "store" -and [string]$App.pfn -match '^SpotifyAB\.SpotifyMusic_')) {
        # Spotify's Storage and Data folders can hold offline downloads, so only the cache
        # folders of its web views count as cache.
        if ($desktop) {
            Add-ChromiumCacheFolders $Set (Join-Path $AppRoots.local "Spotify\Browser")
            if ($WithData) { Add-AppFolder $Set "data" (Join-Path $AppRoots.roaming "Spotify\Users") }
        } else {
            $r = Join-PathSafe $AppRoots.packages $App.pfn
            if ($r) {
                Add-ChromiumCacheFolders $Set (Join-Path $r "LocalCache\Spotify\Browser")
                Add-AppFolder $Set "temp" (Join-Path $r "TempState")
                if ($WithData) { Add-AppFolder $Set "data" (Join-Path $r "LocalState\Spotify") }
            }
        }
        return @{ rule = "spotify"; processes = @("Spotify.exe") }
    }
    # The meeting client only; Zoom's add-ins such as the Outlook plugin are other programs.
    if ($desktop -and $name -match '^Zoom( Workplace| Meetings)?( \(\d\d-bit\))?$' -and $pub -match 'Zoom Video') {
        $z = Join-Path $AppRoots.roaming "Zoom"
        Add-AppFolder $Set "logs" (Join-Path $z "logs")
        $data = Join-Path $z "data"
        try {
            foreach ($d in [System.IO.Directory]::GetDirectories($data, "*@xmpp.zoom.us")) { Add-AppFolder $Set "temp" (Join-Path $d "tmp") }
        } catch {}
        if ($WithData) { Add-AppFolder $Set "data" $data }
        return @{ rule = "zoom"; processes = @("Zoom.exe") }
    }
    # Each account's cache and media cache, and the bots' WebView2 cache. The rest of tdata is
    # the sign-in, settings and chats, so it is app data.
    if (($desktop -and $name -match '^Telegram Desktop\b' -and $pub -match 'Telegram') -or ($App.source -eq "store" -and [string]$App.pfn -match '^TelegramMessengerLLP\.TelegramDesktop_')) {
        if (-not $desktop) { Add-StoreFolders $App $Set $WithData }
        foreach ($base in (Get-TelegramBases $App)) {
            $tdata = Join-Path $base "tdata"
            $accounts = @()
            try { $accounts = @([System.IO.Directory]::GetDirectories($tdata, "user_data*") | Sort-Object) } catch {}
            foreach ($u in $accounts) {
                Add-AppFolder $Set "cache" (Join-Path $u "cache")
                Add-AppFolder $Set "cache" (Join-Path $u "media_cache")
                $wv = Join-Path $u "wvbots\EBWebView"
                if (Test-ChromiumBase $wv) { Add-ChromiumFolders $Set $wv $false }
            }
            Add-AppPattern $Set "logs" $base "log*.txt" "files"
            if ($desktop -and $WithData) { Add-AppFolder $Set "data" $tdata }
        }
        return @{ rule = "telegram"; processes = @("Telegram.exe") }
    }
    # NVIDIA App and its overlay are CEF programs: a Chromium profile in CefCache and their own
    # log files next to it. Account, backend and highlight folders are not listed.
    if ($desktop -and $name -match '^NVIDIA App( v?[\d.]+)?$' -and $pub -match 'NVIDIA') {
        $nv = Join-Path $AppRoots.local "NVIDIA Corporation"
        foreach ($part in @("NVIDIA App", "NVIDIA Overlay")) {
            $d = Join-Path $nv $part
            $b = Join-Path $d "CefCache"
            if (Test-ChromiumBase $b) { Add-ChromiumFolders $Set $b $WithData }
            Add-AppPattern $Set "logs" $d "*.log" "files"
            Add-AppPattern $Set "logs" $d "*.log.bak" "files"
        }
        return @{ rule = "nvidia"; processes = @("NVIDIA App.exe", "NVIDIA Overlay.exe") }
    }
    # npm's download cache, npx's package cache, prebuilt binaries and npm's debug logs.
    if ($desktop -and $name -match '^Node\.js$' -and $pub -match 'Node\.js') {
        $nc = Get-NpmCacheDir
        if ($nc) {
            foreach ($d in @("_cacache", "_npx", "_prebuilds")) { Add-AppFolder $Set "cache" (Join-Path $nc $d) }
            Add-AppFolder $Set "logs" (Join-Path $nc "_logs")
        }
        return @{ rule = "npm"; processes = @("node.exe") }
    }
    # pip's HTTP and wheel caches, shared by every Python on the PC.
    if (($desktop -and $name -match '^Python \d+\.\d+(\.\d+)*( \((32|64)-bit\))?$' -and $pub -match 'Python Software Foundation') -or ($App.source -eq "store" -and [string]$App.pfn -match '^PythonSoftwareFoundation\.Python\.')) {
        if ($desktop) {
            $pc = Get-PipCacheDir
        } else {
            Add-StoreFolders $App $Set $WithData
            $pc = Join-PathSafe (Join-PathSafe $AppRoots.packages $App.pfn) "LocalCache\Local\pip\cache"
        }
        if ($pc) { foreach ($d in @("http", "http-v2", "wheels")) { Add-AppFolder $Set "cache" (Join-Path $pc $d) } }
        return @{ rule = "pip"; processes = @("python.exe", "pythonw.exe", "pip.exe") }
    }
    return $null
}

# Chrome, Edge and Firefox profiles are cleaned by the Browser cache location, so these apps
# list no profile folders of their own. Returns the browser's id there, or $null.
function Get-BrowserCover($App) {
    $name = [string]$App.name
    $pub = [string]$App.publisher
    if ($App.source -eq "desktop") {
        if ($name -match '^Google Chrome$' -and $pub -match 'Google') { return "chrome" }
        if ($name -match '^Microsoft Edge$' -and $pub -match 'Microsoft') { return "edge" }
        if ($name -match '^Mozilla Firefox\b' -and $pub -match 'Mozilla') { return "firefox" }
    } elseif ([string]$App.pfn -match '^Microsoft\.MicrosoftEdge(\.Stable)?_') {
        return "edge"
    }
    return $null
}

# Every folder record of one app by category. App data records are only listed -WithData.
function Get-AppFolders($App, [bool]$WithData = $true) {
    $set = New-FolderSet
    $curated = Add-CuratedFolders $App $set $WithData
    if ($null -eq $curated) {
        if ($App.source -eq "store") { Add-StoreFolders $App $set $WithData } else { Add-DesktopGenericFolders $App $set $WithData }
    }
    Add-CrashReportFolders $App $set
    $records = @($set.list | Where-Object { -not (Test-ExcludedAppPath $_.path) })
    $rule = if ($null -ne $curated) { $curated.rule } elseif ($App.source -eq "store") { "store" } else { "generic" }
    $processes = if ($null -ne $curated) { $curated.processes } else { Get-AppExeNames $App }
    return @{ rule = $rule; records = $records; processes = $processes; browser = (Get-BrowserCover $App) }
}

# ---------------------------------------------------------------- app folder sizes

# The folders a record covers: the folder itself, or its matching subfolders (never links).
function Get-RecordRoots($Rec) {
    if ($Rec.kind -ne "dirs") { return , @($Rec.path) }
    $out = @()
    try {
        foreach ($d in (New-Object System.IO.DirectoryInfo($Rec.path)).GetDirectories($Rec.pattern)) {
            if ((([int]$d.Attributes) -band 0x400) -eq 0) { $out += $d.FullName }
        }
    } catch {}
    return , $out
}

# What app data leaves to a category record, in its size and in a reset: the folders the record
# covers, or for a file pattern only the matching files, never the folder that holds them.
function Get-RecordSkipPaths($Rec) {
    if ($Rec.kind -ne "files") {
        $roots = Get-RecordRoots $Rec
        return , @($roots)
    }
    $out = @()
    try {
        foreach ($fi in (New-Object System.IO.DirectoryInfo($Rec.path)).GetFiles($Rec.pattern)) {
            if ((([int]$fi.Attributes) -band 0x400) -eq 0) { $out += $fi.FullName }
        }
    } catch {}
    return , $out
}

function Test-CanDelete([string]$Path) {
    try {
        $acl = [System.IO.Directory]::GetAccessControl($Path)
        $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        $sids = @{}
        $sids[$Identity.User.Value] = $true
        foreach ($g in $Identity.Groups) { $sids[$g.Value] = $true }
        $mask = [int]([System.Security.AccessControl.FileSystemRights]::Delete -bor [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles)
        $allowed = $false
        foreach ($r in $rules) {
            if (-not $sids.ContainsKey($r.IdentityReference.Value)) { continue }
            if ((([int]$r.FileSystemRights) -band $mask) -eq 0) { continue }
            if ($r.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) { return $false }
            $allowed = $true
        }
        return $allowed
    } catch {
        return $false
    }
}

# ok, admin (Admin mode would help) or denied, judged from the folder's permissions. A run
# still records the real result of every file it deletes.
function Get-FolderAccess([string]$Path) {
    $inProfile = (Test-PathInside $Path $ProfileDir) -and -not $TestRoot
    if (-not (Test-Readable $Path)) {
        if ($IsAdmin -or $inProfile) { return "denied" }
        return "admin"
    }
    if ($inProfile -or (Test-CanDelete $Path)) { return "ok" }
    if ($IsAdmin) { return "denied" }
    return "admin"
}

function Measure-Tree([string]$Root, $Skip, [int]$LimitMs = 0) {
    $bytes = [int64]0
    $files = 0
    $start = [Environment]::TickCount
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        if (Test-StopRequested) { break }
        if ($LimitMs -gt 0 -and ([Environment]::TickCount - $start) -gt $LimitMs) { return @{ bytes = $null; files = $null } }
        $dir = $stack.Pop()
        $entries = $null
        try { $entries = (New-Object System.IO.DirectoryInfo($dir)).GetFileSystemInfos() } catch { continue }
        foreach ($e in $entries) {
            $a = [int]$e.Attributes
            if (($a -band 0x400) -ne 0) { continue }
            if (($a -band 0x10) -ne 0) {
                if ($null -ne $Skip -and $Skip.Contains($e.FullName.ToLowerInvariant())) { continue }
                $stack.Push($e.FullName)
            } else {
                if ($null -ne $Skip -and $Skip.Contains($e.FullName.ToLowerInvariant())) { continue }
                $bytes += $e.Length
                $files++
            }
        }
    }
    return @{ bytes = $bytes; files = $files }
}

function Measure-AppRecord($Rec, $Skip) {
    $access = Get-FolderAccess $Rec.path
    if (-not (Test-Readable $Rec.path)) { return @{ bytes = $null; files = $null; access = $access } }
    $bytes = [int64]0
    $files = 0
    if ($Rec.kind -eq "files") {
        try {
            foreach ($fi in (New-Object System.IO.DirectoryInfo($Rec.path)).GetFiles($Rec.pattern)) {
                if ((([int]$fi.Attributes) -band 0x400) -ne 0) { continue }
                $bytes += $fi.Length
                $files++
            }
        } catch {
            return @{ bytes = $null; files = $null; access = $access }
        }
    } else {
        foreach ($root in (Get-RecordRoots $Rec)) {
            if ($null -ne $Skip -and $Skip.Contains($root.ToLowerInvariant())) { continue }
            $m = Measure-Tree $root $Skip
            $bytes += $m.bytes
            $files += $m.files
        }
    }
    return @{ bytes = $bytes; files = $files; access = $access }
}

function Get-RunningSet {
    $set = @{}
    if ($TestRoot) {
        # Test runs never depend on what happens to be running on this PC.
        foreach ($n in ([string]$env:WINCLEANER_TEST_RUNNING -split ',')) {
            if ($n.Trim()) { $set[[System.IO.Path]::GetFileNameWithoutExtension($n.Trim()).ToLowerInvariant()] = $true }
        }
        return $set
    }
    try { foreach ($p in [System.Diagnostics.Process]::GetProcesses()) { $set[$p.ProcessName.ToLowerInvariant()] = $true } } catch {}
    return $set
}

function Test-AppRunning($Processes, $Running) {
    foreach ($p in @($Processes)) {
        if (-not $p) { continue }
        if ($Running.ContainsKey([System.IO.Path]::GetFileNameWithoutExtension([string]$p).ToLowerInvariant())) { return $true }
    }
    return $false
}

function New-SizeBucket {
    return [ordered]@{ bytes = [int64]0; files = 0; unknown = 0; folders = (New-Object 'System.Collections.Generic.List[object]') }
}

# One app's folders and app data, measured. App data leaves out the category folders inside
# it, so no file is counted twice.
function Write-AppScan($App, $Running) {
    $f = Get-AppFolders $App $true
    $cats = [ordered]@{}
    foreach ($c in $AppCategories) { $cats[$c] = New-SizeBucket }
    $data = New-SizeBucket
    $skip = New-Object 'System.Collections.Generic.HashSet[string]'
    foreach ($r in $f.records) {
        if ($r.category -eq "data") { continue }
        foreach ($x in (Get-RecordSkipPaths $r)) { [void]$skip.Add($x.ToLowerInvariant()) }
    }
    foreach ($r in $f.records) {
        if (Test-StopRequested) { return }
        $isData = ($r.category -eq "data")
        $m = Measure-AppRecord $r $(if ($isData) { $skip } else { $null })
        $bucket = if ($isData) { $data } else { $cats[$r.category] }
        $rec = [ordered]@{ path = $r.path; pattern = $r.pattern; kind = $r.kind; bytes = $m.bytes; files = $m.files; access = $m.access }
        if ($r.src) { $rec.src = $r.src }
        $bucket.folders.Add($rec)
        if ($null -eq $m.bytes) {
            $bucket.unknown++
        } else {
            $bucket.bytes += $m.bytes
            $bucket.files += $m.files
        }
    }
    $installed = $App.installedBytes
    if ($null -eq $installed -and $App.source -eq "store" -and $App.location) {
        $m = Measure-Tree $App.location $null 4000
        if ($null -ne $m.bytes) { $installed = $m.bytes }
    }
    $line = [ordered]@{
        type           = "app"
        id             = $App.id
        rule           = $f.rule
        running        = (Test-AppRunning $f.processes $Running)
        installedBytes = $installed
        checkedAt      = (Get-NowMs)
        cats           = $cats
        data           = $data
    }
    if ($f.browser) { $line.browser = $f.browser }
    Write-Line (ConvertTo-Body $line)
}

# ---------------------------------------------------------------- app locations

# The name of the location that already cleans this record's folder, or $null.
function Find-RecordClaim($Rec, $Dirs, $Patterns) {
    foreach ($d in $Dirs) {
        if (Test-PathInside $Rec.path $d.path) { return $d.label }
        if ($Rec.kind -eq "dir" -and (Test-PathInside $d.path $Rec.path)) { return $d.label }
    }
    if ($Rec.kind -ne "dir") {
        $k = ($Rec.path + "|" + $Rec.pattern).ToLowerInvariant()
        if ($Patterns.ContainsKey($k)) { return $Patterns[$k] }
        return $null
    }
    foreach ($k in $Patterns.Keys) {
        if (Test-PathInside $k.Substring(0, $k.LastIndexOf('|')) $Rec.path) { return $Patterns[$k] }
    }
    return $null
}

# Apps saved in Installed apps become cleanup locations named app-<id>, after the built-in
# ones. A folder a built-in location or an earlier app already covers is not cleaned twice.
function Get-AppTargets($Fixed) {
    $out = New-Object 'System.Collections.Generic.List[object]'
    $cfgApps = Get-Prop $Config "apps" $null
    if ($null -eq $cfgApps) { return , $out.ToArray() }
    $entries = @()
    foreach ($p in $cfgApps.PSObject.Properties) {
        if ($p.Name -match $AppIdPattern -and $null -ne $p.Value) {
            $entries += @{ id = $p.Name; cfg = $p.Value; name = [string](Get-Prop $p.Value "name" "") }
        }
    }
    if (-not $entries.Count) { return , $out.ToArray() }
    $needStore = (@($entries | Where-Object { $_.id.StartsWith("s") }).Count -gt 0)
    $byId = @{}
    foreach ($a in (Get-InstalledApps $needStore)) { $byId[$a.id] = $a }
    $claimedDirs = New-Object 'System.Collections.Generic.List[object]'
    $claimedPatterns = @{}
    foreach ($t in $Fixed) {
        foreach ($p in @($t.paths)) { if ($p) { $claimedDirs.Add(@{ path = [string]$p; label = $t.label }) } }
    }
    $running = Get-RunningSet
    foreach ($e in @($entries | Sort-Object -Property @{ Expression = { $_.name } })) {
        $cfg = $e.cfg
        $catCfg = Get-Prop $cfg "categories" $null
        $cats = [ordered]@{}
        foreach ($c in $AppCategories) { $cats[$c] = [bool](Get-Prop $catCfg $c $false) }
        $app = $byId[$e.id]
        $t = [ordered]@{
            key        = "app-" + $e.id
            label      = $(if ($null -ne $app) { $app.name } elseif ($e.name) { $e.name } else { "App" })
            kind       = "app"
            appId      = $e.id
            included   = [bool](Get-Prop $cfg "enabled" $true)
            eligible   = $true
            reason     = $null
            exists     = $true
            paths      = @()
            records    = @()
            covered    = @()
            categories = $cats
            icon       = $null
            running    = $false
        }
        if ($null -eq $app) {
            $t.eligible = $false
            $t.exists = $false
            $t.reason = "notInstalled"
            $out.Add($t)
            continue
        }
        $t.icon = Get-CachedIcon $app
        $f = Get-AppFolders $app $false
        $t.running = Test-AppRunning $f.processes $running
        $recs = @()
        $covered = @()
        foreach ($r in $f.records) {
            if ($r.category -eq "data" -or -not $cats[$r.category]) { continue }
            $by = Find-RecordClaim $r $claimedDirs $claimedPatterns
            if ($by) {
                $covered += [ordered]@{ category = $r.category; path = $r.path; pattern = $r.pattern; by = $by }
                continue
            }
            $recs += $r
        }
        foreach ($r in $recs) {
            if ($r.kind -eq "dir") { $claimedDirs.Add(@{ path = $r.path; label = $t.label }) }
            else { $claimedPatterns[($r.path + "|" + $r.pattern).ToLowerInvariant()] = $t.label }
        }
        $t.records = @($recs)
        $t.covered = @($covered)
        $t.paths = @($recs | ForEach-Object { $_.path } | Select-Object -Unique)
        if (-not $recs.Count) {
            $t.eligible = $false
            $t.reason = $(if (@($cats.Values | Where-Object { $_ }).Count) { "noFolders" } else { "noCategories" })
        }
        $out.Add($t)
    }
    return , $out.ToArray()
}

# The one-time reset of an app: its app-data folders, without the category folders inside them.
function Get-ResetTarget([string]$Id) {
    $t = [ordered]@{
        key      = "reset-" + $Id
        label    = "App data"
        kind     = "reset"
        appId    = $Id
        included = $true
        eligible = $true
        reason   = $null
        exists   = $true
        paths    = @()
        records  = @()
        skip     = @()
        icon     = $null
        running  = $false
    }
    $app = $null
    foreach ($a in (Get-InstalledApps ($Id.StartsWith("s")))) {
        if ($a.id -eq $Id) {
            $app = $a
            break
        }
    }
    if ($null -eq $app) {
        $t.eligible = $false
        $t.exists = $false
        $t.reason = "notInstalled"
        return $t
    }
    $t.label = $app.name
    $t.icon = Get-CachedIcon $app
    $f = Get-AppFolders $app $true
    $t.running = Test-AppRunning $f.processes (Get-RunningSet)
    $skip = @()
    foreach ($r in $f.records) {
        if ($r.category -eq "data") { continue }
        foreach ($x in (Get-RecordSkipPaths $r)) { $skip += $x }
    }
    $t.records = @($f.records | Where-Object { $_.category -eq "data" })
    $t.paths = @($t.records | ForEach-Object { $_.path })
    $t.skip = $skip
    if (-not $t.records.Count) {
        $t.eligible = $false
        $t.reason = "noData"
    }
    return $t
}

function Get-Targets {
    $list = @()
    foreach ($key in $TargetOrder) {
        $t = [ordered]@{
            key      = $key
            label    = $TargetLabels[$key]
            included = (Test-Included $key)
            eligible = $true
            reason   = $null
            exists   = $true
            paths    = @()
        }
        switch ($key) {
            { $_ -in @("userTemp", "windowsTemp", "prefetch") } {
                $p = $Paths[$key]
                $t.paths = @($p)
                if (-not [System.IO.Directory]::Exists($p)) {
                    $t.exists = $false
                } elseif (-not (Test-Readable $p)) {
                    $t.eligible = $false
                    # The user's own temp folder never needs administrator rights.
                    $t.reason = $(if ($IsAdmin -or $key -eq "userTemp") { "denied" } else { "admin" })
                }
            }
            "windowsUpdate" {
                $p = $Paths.windowsUpdate
                $t.paths = @($p)
                if (-not $IsAdmin) {
                    $t.eligible = $false
                    $t.reason = "admin"
                } elseif (-not [System.IO.Directory]::Exists($p)) {
                    $t.exists = $false
                } elseif (-not (Test-Readable $p)) {
                    $t.eligible = $false
                    $t.reason = "denied"
                }
            }
            "recycleBin" {
                $bins = Get-RecycleBins
                $t.paths = @($bins)
                $t.exists = ($bins.Length -gt 0)
                $t.ask = $RecycleAsk
            }
            "browserCache" {
                $browsers = Get-Browsers
                $items = [ordered]@{
                    cache     = [bool](Get-Prop $BrowserItemConfig "cache" $true)
                    codeCache = [bool](Get-Prop $BrowserItemConfig "codeCache" $true)
                }
                $cachePaths = @()
                foreach ($b in $browsers) {
                    foreach ($pr in $b.profiles) {
                        if (-not $pr.included) { continue }
                        foreach ($dir in $pr.dirs) {
                            if ($items[$dir.item]) { $cachePaths += $dir.path }
                        }
                    }
                }
                $t.browsers = @($browsers)
                $t.items = $items
                $t.paths = @($cachePaths)
                if (-not (@($browsers | Where-Object { $_.installed }).Count)) {
                    $t.eligible = $false
                    $t.reason = "noBrowser"
                }
            }
        }
        $list += $t
    }
    foreach ($t in (Get-AppTargets $list)) { $list += $t }
    return , @($list)
}

if ($Action -eq "detect") {
    $out = [ordered]@{
        ok      = $true
        isAdmin = $IsAdmin
        user    = $env:USERNAME
        targets = (Get-Targets)
    }
    $out | ConvertTo-Json -Compress -Depth 10
    exit 0
}

# ---------------------------------------------------------------- run state

$script:Seq = 0
$script:Ops = 0
$script:Writer = $null
$script:StreamOn = [bool]$Stream
$script:StopRequested = $false

if (-not $RunId) {
    $RunId = (Get-Date).ToString("yyyyMMdd-HHmmss") + "-" + ([guid]::NewGuid().ToString("N").Substring(0, 4))
}
[void][System.IO.Directory]::CreateDirectory($LogsDir)
$LogName = if ($Action -eq "clean" -or $Action -eq "reset") { "wincleaner-" + $RunId + ".log" } else { "last-scan.log" }
$LogPath = Join-Path $LogsDir $LogName
$script:StopPath = Join-Path $LogsDir ($RunId + ".stop")

$script:LastFlush = [Environment]::TickCount
$script:ListTick = [Environment]::TickCount

# The log is flushed at least once a second and after every non-record line, so a live run
# keeps touching its log file (the server treats a silent log as an interrupted run).
function Write-Line([string]$Body) {
    $script:Seq++
    $line = '{"seq":' + $script:Seq + ',' + $Body + '}'
    if ($null -ne $script:Writer) {
        try {
            $script:Writer.WriteLine($line)
            $now = [Environment]::TickCount
            if (-not $Body.StartsWith('"type":"rec"') -or ($now - $script:LastFlush) -ge 1000) {
                $script:Writer.Flush()
                $script:LastFlush = $now
            }
        } catch {}
    }
    if ($script:StreamOn) {
        try { [Console]::Out.WriteLine($line) } catch { $script:StreamOn = $false }
    }
}

function Write-Record([string]$Key, [string]$Path, $Size, [string]$Result, $Info, [string]$Extra) {
    $sz = if ($null -eq $Size) { 'null' } else { [string]$Size }
    $body = '"type":"rec","ts":' + (Get-NowMs) + ',"target":"' + $Key + '","path":' + (ConvertTo-JsonString $Path) + ',"size":' + $sz + ',"result":"' + $Result + '"'
    if ($null -ne $Info) {
        $body += ',"code":' + (ConvertTo-JsonString $Info.code) + ',"msg":' + (ConvertTo-JsonString $Info.message)
    }
    if ($Extra) { $body += $Extra }
    Write-Line $body
}

# Checks a cleanup folder before it is listed. Returns its real path, or $null after
# recording why it is skipped.
function Open-CleanRoot([string]$Key, [string]$Root, $Stat, [string]$Extra) {
    if (-not [System.IO.Directory]::Exists($Root)) { return $null }
    $r = Resolve-CleanRoot $Key $Root
    if ($r.ok) { return $r.final }
    $Stat.failed++
    Write-Record $Key $Root $null "failed" @{ code = "UNSAFE"; message = $r.message } (',"loc":true' + $Extra)
    return $null
}

function Test-StopRequested {
    $script:Ops++
    if (-not $script:StopRequested -and ($script:Ops % 50) -eq 0) {
        if ([System.IO.File]::Exists($script:StopPath)) { $script:StopRequested = $true }
    }
    return $script:StopRequested
}

function New-Stats {
    return @{
        found = 0; foundBytes = [int64]0; deleted = 0; freed = [int64]0
        in_use = 0; denied = 0; failed = 0; missing = 0
        processed = 0; planFiles = 0; planBytes = [int64]0
    }
}

function Get-StatsBody($Stat) {
    return '"found":' + $Stat.found + ',"foundBytes":' + $Stat.foundBytes + ',"deleted":' + $Stat.deleted + ',"freed":' + $Stat.freed + ',"inUse":' + $Stat.in_use + ',"denied":' + $Stat.denied + ',"failed":' + $Stat.failed + ',"missing":' + $Stat.missing + ',"processed":' + $Stat.processed
}

# ---------------------------------------------------------------- installed apps scan

# Lists installed apps, then measures each app's cleanup folders and app data. Nothing is
# deleted, so this takes no run lock and writes no run log; -AppIds limits the measuring.
if ($Action -eq "apps") {
    $only = @{}
    foreach ($x in ($AppIds -split ',')) {
        $x = $x.Trim()
        if ($x -match $AppIdPattern) { $only[$x] = $true }
    }
    Write-Line (ConvertTo-Body ([ordered]@{ type = "start"; action = "apps"; runId = $RunId; startedAt = (Get-NowMs); isAdmin = $IsAdmin }))
    $appsState = "completed"
    $appsError = $null
    try {
        $apps = Get-InstalledApps $true
        $inventory = New-Object 'System.Collections.Generic.List[object]'
        foreach ($a in $apps) {
            $icon = $null
            try { $icon = Save-AppIcon $a } catch {}
            $inventory.Add([ordered]@{
                id             = $a.id
                name           = $a.name
                publisher      = $a.publisher
                version        = $a.version
                installedBytes = $a.installedBytes
                source         = $a.source
                icon           = $icon
                location       = $a.location
                regKey         = $(if ($a.regKey) { $a.regKey } else { $null })
                pfn            = $a.pfn
            })
        }
        Write-Line (ConvertTo-Body ([ordered]@{ type = "inventory"; count = $inventory.Count; apps = $inventory }))
        $order = @($apps)
        if ($FirstAppId) { $order = @($apps | Where-Object { $_.id -eq $FirstAppId }) + @($apps | Where-Object { $_.id -ne $FirstAppId }) }
        # -InventoryOnly: Update center needs the app list and the icons, not the folder sizes.
        if ($InventoryOnly) { $order = @() }
        $running = $(if ($order.Count) { Get-RunningSet } else { $null })
        foreach ($a in $order) {
            if (Test-StopRequested) { break }
            if ($only.Count -and -not $only.ContainsKey($a.id)) { continue }
            Write-Line ('"type":"checking","id":"' + $a.id + '"')
            Write-AppScan $a $running
        }
        if ($script:StopRequested) { $appsState = "stopped" }
    } catch {
        $appsState = "failed"
        $appsError = $_.Exception.Message
    }
    Write-Line ('"type":"end","state":"' + $appsState + '","endedAt":' + (Get-NowMs) + ',"error":' + (ConvertTo-JsonString $appsError))
    try { if ([System.IO.File]::Exists($script:StopPath)) { [System.IO.File]::Delete($script:StopPath) } } catch {}
    exit 0
}

# ---------------------------------------------------------------- folder targets

# Walks a folder tree without following junctions or symbolic links. With $Collect the
# files are gathered for deletion; without it every file is recorded as found.
# WinCleaner's own folder and its data folder (settings, history, logs) are never scanned or
# cleaned, even when a portable copy was extracted inside a cleanup location such as Temp.
$script:OwnDirs = $null
function Get-OwnDirs {
    if ($null -ne $script:OwnDirs) { return , $script:OwnDirs }
    $set = New-Object 'System.Collections.Generic.HashSet[string]'
    # Test fixtures may live inside the source folder; their data folder still counts.
    $dirs = @($DataDir)
    if (-not ($TestRoot -and (Test-PathInside $TestRoot $BaseDir))) { $dirs += $BaseDir }
    # While Update center installs app updates, winget's downloads and installers in
    # %TEMP%\WinGet stay. cache\app-updates.lock names the WinCleaner process running them and
    # is rewritten every 15 seconds; a lock without a beat for 2 minutes is left over.
    $updLock = Read-JsonFile (Join-Path $DataDir "cache\app-updates.lock")
    $beat = if ($updLock -and $updLock.beatAt) { [int64]$updLock.beatAt } elseif ($updLock) { [int64]$updLock.startedAt } else { 0 }
    if ($updLock -and $updLock.pid -and ((Get-NowMs) - $beat) -lt 120000 -and (Get-Process -Id ([int]$updLock.pid) -ErrorAction SilentlyContinue)) {
        $dirs += (Join-Path ([System.IO.Path]::GetTempPath()) "WinGet")
    }
    foreach ($d in $dirs) {
        if (-not $d) { continue }
        try { $full = [System.IO.Path]::GetFullPath($d).TrimEnd('\') } catch { continue }
        [void]$set.Add($full.ToLowerInvariant())
        [void]$set.Add((Resolve-LongPath $full).ToLowerInvariant())
        if ($script:SafeIO) {
            $f = [WinCleaner.SafeIO]::FinalDirectory($full)
            if ($f) { [void]$set.Add($f.TrimEnd('\').ToLowerInvariant()) }
        }
    }
    $script:OwnDirs = $set
    return , $set
}

function Test-OwnDir([string]$Path) {
    foreach ($o in (Get-OwnDirs)) {
        if (Test-PathInside $Path $o) { return $true }
    }
    return $false
}

function Invoke-FolderWalk([string]$Key, [string]$Root, $Stat, [string]$Extra, $Collect, $DirList, $SkipDirs) {
    if (-not [System.IO.Directory]::Exists($Root)) { return }
    if (Test-OwnDir $Root) { return }
    $ownDirs = Get-OwnDirs
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        if (Test-StopRequested) { return }
        $dir = $stack.Pop()
        try {
            $entries = (New-Object System.IO.DirectoryInfo($dir)).GetFileSystemInfos()
        } catch {
            $info = Get-ErrorInfo $_
            $res = if ($info.result -eq "denied") { "denied" } else { "failed" }
            $Stat[$res]++
            Write-Record $Key $dir $null $res $info (',"loc":true' + $Extra)
            continue
        }
        if ($null -ne $DirList -and $dir -ne $Root) { $DirList.Add($dir) }
        foreach ($e in $entries) {
            $a = [int]$e.Attributes
            if (($a -band 0x400) -ne 0) { continue }
            if (($a -band 0x10) -ne 0) {
                # Folders another category owns stay out of an app data reset.
                if ($null -ne $SkipDirs -and $SkipDirs.Contains($e.FullName.ToLowerInvariant())) { continue }
                if ($ownDirs.Contains($e.FullName.TrimEnd('\').ToLowerInvariant())) { continue }
                $stack.Push($e.FullName)
                continue
            }
            # So do files a category matches by name, such as Telegram's log.txt.
            if ($null -ne $SkipDirs -and $SkipDirs.Contains($e.FullName.ToLowerInvariant())) { continue }
            $len = $e.Length
            if ($null -ne $Collect) {
                $Collect.Add($e)
                $Stat.planFiles++
                $Stat.planBytes += $len
                if (([Environment]::TickCount - $script:ListTick) -ge 2000) {
                    $script:ListTick = [Environment]::TickCount
                    Write-Line ('"type":"listing","target":"' + $Key + '","files":' + $Stat.planFiles + ',"bytes":' + $Stat.planBytes)
                }
            } else {
                $Stat.found++
                $Stat.foundBytes += $len
                $Stat.processed++
                Write-Record $Key $e.FullName $len "found" $null $Extra
                if (Test-StopRequested) { return }
            }
        }
    }
}

function Remove-Collected([string]$Key, $Files, $Stat, [string]$Extra, [string]$SafeRoot) {
    foreach ($e in $Files) {
        if (Test-StopRequested) { return }
        $p = $e.FullName
        $len = $e.Length
        $r = Remove-OneFile $p ([int]$e.Attributes) $SafeRoot
        $res = $r.result
        $info = if ($res -eq "deleted" -or $res -eq "missing") { $null } else { $r }
        $Stat[$res]++
        $Stat.processed++
        if ($res -eq "deleted") { $Stat.freed += $len }
        Write-Record $Key $p $len $res $info $Extra
    }
}

function Remove-EmptyDirs($DirList) {
    $sorted = @($DirList | Sort-Object -Property Length -Descending)
    foreach ($d in $sorted) {
        try { [System.IO.Directory]::Delete($d, $false) } catch {}
    }
}

# ---------------------------------------------------------------- app locations and resets

# The cleanup roots of one app folder record: the folder itself, each matching subfolder, or
# the folder that holds the matching files. With -Collect the files are gathered for deletion
# (one group per root); without it every file is recorded as found. Records carry their category.
function Get-AppRecordGroups([string]$Key, $Rec, $Stat, $Skip, [bool]$Collect) {
    $groups = @()
    $extra = ',"cat":' + (ConvertTo-JsonString $Rec.category)
    if ($Rec.kind -eq "files") {
        $root = Open-CleanRoot $Key $Rec.path $Stat $extra
        if (-not $root) { return , $groups }
        $files = New-Object 'System.Collections.Generic.List[object]'
        try {
            foreach ($fi in (New-Object System.IO.DirectoryInfo($Rec.path)).GetFiles($Rec.pattern)) {
                if ((([int]$fi.Attributes) -band 0x400) -ne 0) { continue }
                if ($Collect) {
                    $files.Add($fi)
                    $Stat.planFiles++
                    $Stat.planBytes += $fi.Length
                } else {
                    $Stat.found++
                    $Stat.foundBytes += $fi.Length
                    $Stat.processed++
                    Write-Record $Key $fi.FullName $fi.Length "found" $null $extra
                }
            }
        } catch {
            $info = Get-ErrorInfo $_
            $res = if ($info.result -eq "denied") { "denied" } else { "failed" }
            $Stat[$res]++
            Write-Record $Key $Rec.path $null $res $info (',"loc":true' + $extra)
        }
        if ($Collect) { $groups += @{ files = $files; dirs = (New-Object 'System.Collections.Generic.List[string]'); extra = $extra; root = $root } }
        return , $groups
    }
    foreach ($p in (Get-RecordRoots $Rec)) {
        if (Test-StopRequested) { break }
        $root = Open-CleanRoot $Key $p $Stat $extra
        if (-not $root) { continue }
        if (-not $Collect) {
            Invoke-FolderWalk $Key $p $Stat $extra $null $null $Skip
            continue
        }
        $files = New-Object 'System.Collections.Generic.List[object]'
        $dirs = New-Object 'System.Collections.Generic.List[string]'
        Invoke-FolderWalk $Key $p $Stat $extra $files $dirs $Skip
        # A matched report folder goes too once its files are gone; a listed folder stays.
        if ($Rec.kind -eq "dirs") { $dirs.Add($p) }
        $groups += @{ files = $files; dirs = $dirs; extra = $extra; root = $root }
    }
    return , $groups
}

# ---------------------------------------------------------------- recycle bin

function Read-RecycleInfo([string]$Path) {
    try {
        if (-not [System.IO.File]::Exists($Path)) { return $null }
        $b = [System.IO.File]::ReadAllBytes($Path)
        if ($b.Length -lt 24) { return $null }
        $version = [BitConverter]::ToInt64($b, 0)
        $ft = [BitConverter]::ToInt64($b, 16)
        $name = $null
        if ($version -eq 2 -and $b.Length -ge 28) {
            $chars = [BitConverter]::ToInt32($b, 24)
            $count = [Math]::Max(0, [Math]::Min(($chars - 1) * 2, $b.Length - 28))
            $name = [System.Text.Encoding]::Unicode.GetString($b, 28, $count)
        } elseif ($version -eq 1) {
            $name = [System.Text.Encoding]::Unicode.GetString($b, 24, [Math]::Min(520, $b.Length - 24)).TrimEnd([char]0)
        }
        $deleted = $null
        try {
            $epoch = New-Object DateTime(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
            $deleted = [int64]([DateTime]::FromFileTimeUtc($ft) - $epoch).TotalMilliseconds
        } catch {}
        return @{ path = $name; deletedAt = $deleted }
    } catch {
        return $null
    }
}

function Get-TreeSize([string]$Root) {
    $bytes = [int64]0
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        if (Test-StopRequested) { break }
        $dir = $stack.Pop()
        try { $entries = (New-Object System.IO.DirectoryInfo($dir)).GetFileSystemInfos() } catch { continue }
        foreach ($e in $entries) {
            $a = [int]$e.Attributes
            if (($a -band 0x400) -ne 0) { continue }
            if (($a -band 0x10) -ne 0) { $stack.Push($e.FullName) } else { $bytes += $e.Length }
        }
    }
    return $bytes
}

# Deletes a deleted folder from the Recycle Bin. Every file goes through Remove-OneFile, so
# nothing outside $SafeRoot (the bin's real path) can be reached through a swapped junction.
function Remove-Tree([string]$Root, [string]$SafeRoot) {
    $freed = [int64]0
    $first = $null
    $stopped = $false
    $dirs = New-Object 'System.Collections.Generic.List[string]'
    $stack = New-Object 'System.Collections.Generic.Stack[string]'
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        if (Test-StopRequested) { $stopped = $true; break }
        $dir = $stack.Pop()
        $dirs.Add($dir)
        try {
            $entries = (New-Object System.IO.DirectoryInfo($dir)).GetFileSystemInfos()
        } catch {
            if ($null -eq $first) { $first = Get-ErrorInfo $_ }
            continue
        }
        foreach ($e in $entries) {
            $a = [int]$e.Attributes
            if (($a -band 0x10) -ne 0) {
                if (($a -band 0x400) -ne 0) {
                    # Remove the link itself, never its target.
                    try { [System.IO.Directory]::Delete($e.FullName, $false) } catch { if ($null -eq $first) { $first = Get-ErrorInfo $_ } }
                } else {
                    $stack.Push($e.FullName)
                }
                continue
            }
            $len = $e.Length
            $r = Remove-OneFile $e.FullName $a $SafeRoot
            if ($r.result -eq "deleted") { $freed += $len }
            elseif ($r.result -ne "missing" -and $null -eq $first) { $first = $r }
        }
    }
    if ($stopped) {
        return @{ freed = $freed; info = @{ result = "failed"; code = "STOPPED"; message = "The run stopped before this folder was fully removed" } }
    }
    $sorted = @($dirs | Sort-Object -Property Length -Descending)
    foreach ($d in $sorted) {
        try { [System.IO.Directory]::Delete($d, $false) } catch { if ($null -eq $first) { $first = Get-ErrorInfo $_ } }
    }
    return @{ freed = $freed; info = $first }
}

function Get-RecycleItems([string[]]$Bins, $Stat) {
    $items = New-Object 'System.Collections.Generic.List[object]'
    foreach ($bin in $Bins) {
        if (Test-StopRequested) { break }
        $root = Open-CleanRoot "recycleBin" $bin $Stat ""
        if (-not $root) { continue }
        try {
            $entries = (New-Object System.IO.DirectoryInfo($bin)).GetFileSystemInfos('$R*')
        } catch {
            $info = Get-ErrorInfo $_
            $res = if ($info.result -eq "denied") { "denied" } else { "failed" }
            $Stat[$res]++
            Write-Record "recycleBin" $bin $null $res $info ',"loc":true'
            continue
        }
        foreach ($r in $entries) {
            if (Test-StopRequested) { break }
            $attrs = [int]$r.Attributes
            $isDir = ($attrs -band 0x10) -ne 0
            # A link in the bin is removed as a link; its target is never listed or deleted.
            $isLink = ($attrs -band 0x400) -ne 0
            $iPath = Join-Path $bin ('$I' + $r.Name.Substring(2))
            $meta = Read-RecycleInfo $iPath
            $size = [int64]0
            if (-not $isLink) { $size = if ($isDir) { Get-TreeSize $r.FullName } else { $r.Length } }
            $extra = ""
            if ($null -ne $meta -and $meta.path) { $extra += ',"orig":' + (ConvertTo-JsonString $meta.path) }
            if ($null -ne $meta -and $null -ne $meta.deletedAt) { $extra += ',"deletedAt":' + $meta.deletedAt }
            if ($isDir) { $extra += ',"dir":true' }
            $items.Add(@{ entry = $r; isDir = $isDir; isLink = $isLink; size = $size; iPath = $iPath; extra = $extra; bin = $bin; root = $root })
            $Stat.planFiles++
            $Stat.planBytes += $size
        }
    }
    return , $items
}

function Remove-RecycleItems($Items, $Stat) {
    foreach ($it in $Items) {
        if (Test-StopRequested) { return }
        $r = $it.entry
        $res = "deleted"
        $info = $null
        $freed = [int64]0
        $extra = $it.extra
        if ($it.isLink -and $it.isDir) {
            try { [System.IO.Directory]::Delete($r.FullName, $false) } catch { $info = Get-ErrorInfo $_; $res = $info.result }
        } elseif ($it.isDir) {
            $rt = Remove-Tree $r.FullName $it.root
            $freed = $rt.freed
            if ($null -ne $rt.info) { $info = $rt.info; $res = $info.result }
        } else {
            $one = Remove-OneFile $r.FullName ([int]$r.Attributes) $it.root
            $res = $one.result
            if ($res -eq "deleted") { $freed = $it.size }
            elseif ($res -ne "missing") { $info = $one }
        }
        if ($res -eq "deleted" -or $res -eq "missing") {
            [void](Remove-OneFile $it.iPath 0 $it.root)
        } elseif ($freed -gt 0) {
            $extra += ',"freed":' + $freed
        }
        if ($res -eq "missing") { $info = $null }
        $Stat[$res]++
        $Stat.processed++
        $Stat.freed += $freed
        Write-Record "recycleBin" $r.FullName $it.size $res $info $extra
    }
    # Metadata files whose deleted item is already gone.
    $binRoots = @{}
    foreach ($it in $Items) { $binRoots[$it.bin] = $it.root }
    foreach ($bin in @($binRoots.Keys)) {
        try {
            foreach ($i in [System.IO.Directory]::GetFiles($bin, '$I*')) {
                $r = Join-Path $bin ('$R' + [System.IO.Path]::GetFileName($i).Substring(2))
                if (-not [System.IO.File]::Exists($r) -and -not [System.IO.Directory]::Exists($r)) {
                    [void](Remove-OneFile $i 0 $binRoots[$bin])
                }
            }
        } catch {}
    }
}

# ---------------------------------------------------------------- history

# An unreadable history.json is kept as history.json.corrupt-<time> and a new history starts,
# so one damaged file never stops later runs from being recorded.
function Read-History {
    if (-not [System.IO.File]::Exists($HistoryPath)) { return , @() }
    $raw = [System.IO.File]::ReadAllText($HistoryPath)
    if (-not $raw -or -not $raw.Trim()) { return , @() }
    $h = $null
    try { $h = $raw | ConvertFrom-Json -ErrorAction Stop } catch { $h = $null }
    if ($null -eq $h) {
        try { [System.IO.File]::Move($HistoryPath, $HistoryPath + ".corrupt-" + (Get-Date).ToString("yyyyMMdd-HHmmss")) } catch {}
        return , @()
    }
    return , @($h)
}

function Save-History($Entries) {
    $json = ConvertTo-Json -InputObject @($Entries) -Depth 10
    Write-FileAtomic $HistoryPath $json
}

function Update-History($Entry, [bool]$IsStart) {
    $history = Read-History
    $kept = New-Object 'System.Collections.Generic.List[object]'
    $kept.Add($Entry)
    foreach ($e in $history) {
        $id = Get-Prop $e "runId" $null
        if ($id -and $id -eq $Entry.runId) { continue }
        if ($IsStart -and (Get-Prop $e "state" "") -eq "running") {
            # This run holds the run lock, so any other "running" entry was interrupted.
            $e.state = "interrupted"
        }
        $kept.Add($e)
    }
    $final = New-Object 'System.Collections.Generic.List[object]'
    for ($i = 0; $i -lt $kept.Count; $i++) {
        if ($i -lt $HistoryLimit) {
            $final.Add($kept[$i])
        } else {
            # Only WinCleaner's own log names are deleted, whatever history.json says.
            $old = [System.IO.Path]::GetFileName([string](Get-Prop $kept[$i] "logFile" ""))
            if ($old -match '^wincleaner-[A-Za-z0-9_-]{1,80}\.log$') { try { [System.IO.File]::Delete((Join-Path $LogsDir $old)) } catch {} }
        }
    }
    Save-History $final.ToArray()
}

function New-HistoryEntry([string]$State, $Targets, $StatsByKey, $Totals, $StartedAt, $EndedAt, $ErrorText) {
    $snapshot = @()
    foreach ($t in $Targets) {
        $s = $StatsByKey[$t.key]
        $snap = [ordered]@{
            key           = $t.key
            label         = $t.label
            included      = $t.included
            eligible      = $t.eligible
            reason        = $t.reason
            paths         = @($t.paths)
            enabled       = $t.included
            accessible    = $t.eligible
            deletedFiles  = $s.deleted
            skippedLocked = $s.in_use
            freedBytes    = $s.freed
            inUse         = $s.in_use
            denied        = $s.denied
            failed        = $s.failed
            missing       = $s.missing
            files         = $s.planFiles
            state         = $s.state
        }
        if ($t.key -eq "browserCache") {
            $names = @()
            foreach ($b in $t.browsers) {
                foreach ($pr in $b.profiles) { if ($pr.included) { $names += ($b.name + ", " + $pr.name) } }
            }
            $snap.profiles = @($names)
        }
        if ($t.kind) {
            $snap.kind = $t.kind
            $snap.appId = $t.appId
            $snap.icon = $t.icon
            if ($t.kind -eq "app") { $snap.categories = $t.categories }
        }
        $snapshot += $snap
    }
    $entry = [ordered]@{
        runId         = $RunId
        action        = $Action
        mode          = $Mode.ToLower()
        state         = $State
        timestamp     = ([DateTimeOffset]::FromUnixTimeMilliseconds($StartedAt).LocalDateTime).ToString("yyyy-MM-dd HH:mm:ss")
        startedAt     = $StartedAt
        endedAt       = $EndedAt
        isAdmin       = $IsAdmin
        logFile       = $LogName
        records       = $script:Seq
        freedBytes    = $Totals.freed
        deletedFiles  = $Totals.deleted
        skippedLocked = $Totals.in_use
        inUse         = $Totals.in_use
        denied        = $Totals.denied
        failed        = $Totals.failed
        missing       = $Totals.missing
        plannedFiles  = $Totals.planFiles
        error         = $ErrorText
        targets       = @($snapshot)
    }
    if ($Action -eq "reset" -and @($Targets).Count) {
        $entry.appId = $Targets[0].appId
        $entry.appName = $Targets[0].label
        $entry.appIcon = $Targets[0].icon
    }
    return $entry
}

# ---------------------------------------------------------------- sounds and notification

function Get-SoundFile([string]$EventName) {
    if (-not $Sounds.enabled -or -not $Sounds[$EventName]) { return $null }
    $f = Join-Path $SoundsDir ($Sounds.style + "\" + $EventName + ".wav")
    if ([System.IO.File]::Exists($f)) { return $f }
    return $null
}

function Start-SoundProcess([string]$File) {
    $player = Join-Path $PSScriptRoot "play-sound.ps1"
    if (-not $File -or -not [System.IO.File]::Exists($player)) { return }
    $argText = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -STA -File " + (Format-Arg $player) + " -File " + (Format-Arg $File) + " -Volume " + $Sounds.volume.ToString([System.Globalization.CultureInfo]::InvariantCulture)
    try { Start-Process -FilePath "powershell.exe" -ArgumentList $argText -WindowStyle Hidden } catch {}
}

function Send-Notification([string]$State, $Totals, $Targets, $StatsByKey) {
    $eventName = if ($State -eq "failed") { "error" } else { "done" }
    $soundFile = Get-SoundFile $eventName
    $toastScript = Join-Path $PSScriptRoot "toast.ps1"
    $toastOn = [bool](Get-Prop $Config "toastEnabled" $true)
    if ($toastOn -and [System.IO.File]::Exists($toastScript)) {
        $names = @()
        foreach ($t in $Targets) {
            if ($StatsByKey[$t.key].state -eq "done") { $names += $t.label }
        }
        $argText = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -STA -File " + (Format-Arg $toastScript) +
            " -FreedBytes " + $Totals.freed + " -DeletedFiles " + $Totals.deleted +
            " -InUse " + $Totals.in_use + " -Denied " + $Totals.denied + " -Failed " + $Totals.failed +
            " -State " + $State + " -RunId " + (Format-Arg $RunId) + " -DataDir " + (Format-Arg $DataDir) +
            " -Targets " + (Format-Arg (($names -join ", "))) +
            " -Volume " + $Sounds.volume.ToString([System.Globalization.CultureInfo]::InvariantCulture)
        if ($soundFile) { $argText += " -SoundFile " + (Format-Arg $soundFile) }
        try { Start-Process -FilePath "powershell.exe" -ArgumentList $argText -WindowStyle Hidden } catch {}
    } elseif ($soundFile) {
        Start-SoundProcess $soundFile
    }
}

# ---------------------------------------------------------------- run

# An app data reset only runs on its own, for one app, started by hand after the user confirmed
# it. Scheduled runs and Clean now never reach this point with -Action reset.
if ($Action -eq "reset" -and (-not $AppId -or -not $ConfirmReset -or $Mode -ne "Manual")) {
    Write-Line ('"type":"end","runId":' + (ConvertTo-JsonString $RunId) + ',"state":"failed","endedAt":' + (Get-NowMs) + ',"error":"An app data reset needs one app and a confirmation."')
    exit 2
}

$MutexName = if ($TestRoot) { "Local\WinCleanerRunTest" } else { "Local\WinCleanerRun" }
$Mutex = $null
try { $Mutex = New-Object System.Threading.Mutex($false, $MutexName) } catch { $Mutex = $null }
$owned = $false
if ($null -ne $Mutex) {
    try { $owned = $Mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $owned = $true }
    catch { $owned = $false }
}
# No mutex at all means another (for example elevated) run holds it and this one cannot open it.
if (-not $owned) {
    Write-Line ('"type":"end","runId":' + (ConvertTo-JsonString $RunId) + ',"state":"failed","endedAt":' + (Get-NowMs) + ',"error":"Another WinCleaner run is in progress."')
    exit 3
}

# The stop file is not cleared here: a Stop sent while this engine was starting must count.
try {
    $fs = New-Object System.IO.FileStream($LogPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    $script:Writer = New-Object System.IO.StreamWriter($fs, $Utf8)
    $script:Writer.AutoFlush = $false
} catch {
    $script:Writer = $null
}
if ($null -eq $script:Writer) {
    # Without a log there is no record of what was deleted, so nothing is deleted.
    Write-Line ('"type":"end","runId":' + (ConvertTo-JsonString $RunId) + ',"state":"failed","endedAt":' + (Get-NowMs) + ',"error":' + (ConvertTo-JsonString ("The log file could not be created: " + $LogPath)))
    try { $Mutex.ReleaseMutex() } catch {}
    exit 1
}

Initialize-SafeIO

$StartedAt = Get-NowMs
$IsReset = ($Action -eq "reset")
if ($IsReset) { $Targets = @(Get-ResetTarget $AppId) } else { $Targets = Get-Targets }
$StatsByKey = @{}
foreach ($t in $Targets) { $StatsByKey[$t.key] = New-Stats }
$Totals = New-Stats
$RunState = "completed"
$ErrorText = $null
# A reset deletes like a clean run and is recorded in Run history the same way.
$IsClean = ($Action -eq "clean" -or $IsReset)

$startEvent = [ordered]@{
    type      = "start"
    runId     = $RunId
    action    = $Action
    mode      = $Mode.ToLower()
    startedAt = $StartedAt
    isAdmin   = $IsAdmin
    user      = $env:USERNAME
    logFile   = $LogName
    targets   = $Targets
}
Write-Line (ConvertTo-Body $startEvent)

if ($IsClean) {
    try { Update-History (New-HistoryEntry "running" $Targets $StatsByKey $Totals $StartedAt $null $null) $true } catch {}
    if ($Mode -eq "Auto" -and -not $NoNotify) { Start-SoundProcess (Get-SoundFile "clean") }
}

try {
    # Decide which targets take part; every target gets one state event.
    $work = @()
    foreach ($t in $Targets) {
        $s = $StatsByKey[$t.key]
        $reason = $null
        if (-not $t.eligible) {
            $s.state = "skipped"
            $reason = $t.reason
        } elseif ($IsClean -and -not $t.included) {
            $s.state = "excluded"
        } elseif ($IsClean -and $t.key -eq "recycleBin" -and $RecycleAsk -and -not $ConfirmRecycleBin) {
            $s.state = "skipped"
            $reason = "confirm"
        } else {
            $s.state = "waiting"
            $work += $t
        }
        Write-Line ('"type":"target","key":"' + $t.key + '","state":"' + $s.state + '","included":' + ([string]$t.included).ToLower() + ',"reason":' + (ConvertTo-JsonString $reason))
    }

    if ($IsClean) {
        # Phase 1: list the files of every included target so counts are known up front.
        $plans = @{}
        foreach ($t in $work) {
            if ($script:StopRequested) { break }
            $s = $StatsByKey[$t.key]
            $groups = @()
            if ($t.key -eq "recycleBin") {
                $groups += @{ recycle = (Get-RecycleItems @($t.paths) $s) }
            } elseif ($t.key -eq "browserCache") {
                foreach ($b in $t.browsers) {
                    foreach ($pr in $b.profiles) {
                        if (-not $pr.included) { continue }
                        foreach ($dir in $pr.dirs) {
                            if (-not $t.items[$dir.item]) { continue }
                            $extra = ',"scope":' + (ConvertTo-JsonString $pr.key)
                            $root = Open-CleanRoot $t.key $dir.path $s $extra
                            if (-not $root) { continue }
                            $files = New-Object 'System.Collections.Generic.List[object]'
                            $dirs = New-Object 'System.Collections.Generic.List[string]'
                            Invoke-FolderWalk $t.key $dir.path $s $extra $files $dirs
                            $groups += @{ files = $files; dirs = $dirs; extra = $extra; root = $root }
                        }
                    }
                }
            } elseif ($t.kind -eq "app" -or $t.kind -eq "reset") {
                # A reset leaves the cache, log, crash and temp folders inside app data alone.
                $skip = $null
                if ($t.kind -eq "reset") {
                    $skip = New-Object 'System.Collections.Generic.HashSet[string]'
                    foreach ($x in @($t.skip)) { if ($x) { [void]$skip.Add(([string]$x).TrimEnd('\').ToLowerInvariant()) } }
                }
                foreach ($rec in @($t.records)) {
                    if ($script:StopRequested) { break }
                    $groups += Get-AppRecordGroups $t.key $rec $s $skip $true
                }
            } else {
                foreach ($p in $t.paths) {
                    $root = Open-CleanRoot $t.key $p $s ""
                    if (-not $root) { continue }
                    $files = New-Object 'System.Collections.Generic.List[object]'
                    $dirs = New-Object 'System.Collections.Generic.List[string]'
                    Invoke-FolderWalk $t.key $p $s "" $files $dirs
                    $groups += @{ files = $files; dirs = $dirs; extra = ""; root = $root }
                }
            }
            $plans[$t.key] = $groups
        }
        $planParts = @()
        foreach ($t in $work) {
            $s = $StatsByKey[$t.key]
            $Totals.planFiles += $s.planFiles
            $Totals.planBytes += $s.planBytes
            $planParts += ('"' + $t.key + '":{"files":' + $s.planFiles + ',"bytes":' + $s.planBytes + '}')
        }
        Write-Line ('"type":"plan","files":' + $Totals.planFiles + ',"bytes":' + $Totals.planBytes + ',"targets":{' + ($planParts -join ",") + '}')

        # Phase 2: delete.
        foreach ($t in $work) {
            $s = $StatsByKey[$t.key]
            if ($script:StopRequested) { $s.state = "stopped"; continue }
            Write-Line ('"type":"target","key":"' + $t.key + '","state":"active"')
            $s.state = "active"
            foreach ($g in $plans[$t.key]) {
                if ($g.ContainsKey("recycle")) {
                    Remove-RecycleItems $g.recycle $s
                } else {
                    Remove-Collected $t.key $g.files $s $g.extra $g.root
                    if (-not $script:StopRequested) { Remove-EmptyDirs $g.dirs }
                }
            }
            $s.state = if ($script:StopRequested) { "stopped" } else { "done" }
            Write-Line ('"type":"target","key":"' + $t.key + '","state":"' + $s.state + '",' + (Get-StatsBody $s))
        }
    } else {
        foreach ($t in $work) {
            $s = $StatsByKey[$t.key]
            if ($script:StopRequested) { $s.state = "stopped"; continue }
            Write-Line ('"type":"target","key":"' + $t.key + '","state":"active"')
            $s.state = "active"
            if ($t.key -eq "recycleBin") {
                $items = Get-RecycleItems @($t.paths) $s
                foreach ($it in $items) {
                    if (Test-StopRequested) { break }
                    $s.found++
                    $s.foundBytes += $it.size
                    $s.processed++
                    Write-Record "recycleBin" $it.entry.FullName $it.size "found" $null $it.extra
                }
            } elseif ($t.key -eq "browserCache") {
                foreach ($b in $t.browsers) {
                    foreach ($pr in $b.profiles) {
                        if (-not $pr.included) { continue }
                        foreach ($dir in $pr.dirs) {
                            if (-not $t.items[$dir.item]) { continue }
                            $extra = ',"scope":' + (ConvertTo-JsonString $pr.key)
                            if (Open-CleanRoot $t.key $dir.path $s $extra) { Invoke-FolderWalk $t.key $dir.path $s $extra $null $null }
                        }
                    }
                }
            } elseif ($t.kind -eq "app") {
                foreach ($rec in @($t.records)) {
                    if ($script:StopRequested) { break }
                    [void](Get-AppRecordGroups $t.key $rec $s $null $false)
                }
            } else {
                foreach ($p in $t.paths) {
                    if (Open-CleanRoot $t.key $p $s "") { Invoke-FolderWalk $t.key $p $s "" $null $null }
                }
            }
            $s.state = if ($script:StopRequested) { "stopped" } else { "done" }
            Write-Line ('"type":"target","key":"' + $t.key + '","state":"' + $s.state + '",' + (Get-StatsBody $s))
        }
    }
    if ($script:StopRequested) { $RunState = "stopped" }
} catch {
    $RunState = "failed"
    $ErrorText = $_.Exception.Message
}

foreach ($t in $Targets) {
    $s = $StatsByKey[$t.key]
    foreach ($k in @("found", "foundBytes", "deleted", "freed", "in_use", "denied", "failed", "missing", "processed")) {
        $Totals[$k] += $s[$k]
    }
}
$EndedAt = Get-NowMs
Write-Line ('"type":"end","state":"' + $RunState + '","endedAt":' + $EndedAt + ',"durationMs":' + ($EndedAt - $StartedAt) + ',"error":' + (ConvertTo-JsonString $ErrorText) + ',"totals":{' + (Get-StatsBody $Totals) + ',"planFiles":' + $Totals.planFiles + ',"planBytes":' + $Totals.planBytes + '}')

try { $script:Writer.Flush(); $script:Writer.Dispose() } catch {}
$script:Writer = $null
try { if ([System.IO.File]::Exists($script:StopPath)) { [System.IO.File]::Delete($script:StopPath) } } catch {}

if ($IsClean) {
    try { Update-History (New-HistoryEntry $RunState $Targets $StatsByKey $Totals $StartedAt $EndedAt $ErrorText) $false } catch {}
    if ($Mode -eq "Auto" -and -not $NoNotify) { Send-Notification $RunState $Totals $Targets $StatsByKey }
}

try { $Mutex.ReleaseMutex() } catch {}
if ($RunState -eq "failed") { exit 1 }
exit 0
