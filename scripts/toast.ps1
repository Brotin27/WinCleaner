param(
    [int64]$FreedBytes = 0,
    [int]$DeletedFiles = 0,
    [int]$InUse = 0,
    [int]$Denied = 0,
    [int]$Failed = 0,
    [string]$State = "completed",
    [string]$RunId = "",
    [string]$Targets = "",
    [string]$SoundFile = "",
    [double]$Volume = 0.6,
    [string]$DataDir = "",
    [switch]$Preview
)
# Corner notification shown after a scheduled cleanup. Follows the Windows app theme,
# plays the chosen event sound at the master volume and opens the run's log when clicked.

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

$BaseDir = Split-Path -Parent $PSScriptRoot
# The packaged app opens through WinCleaner.exe; a copy run from source through the VBScript launcher.
$Launcher = Join-Path $BaseDir "WinCleaner.exe"
if (-not (Test-Path -LiteralPath $Launcher)) { $Launcher = Join-Path $BaseDir "Launch-WinCleaner.vbs" }
if (-not $DataDir) { $DataDir = $BaseDir }

function Format-Bytes([int64]$Bytes) {
    if ($Bytes -ge 1GB) { return "{0:N2} GB" -f ($Bytes / 1GB) }
    if ($Bytes -ge 1MB) { return "{0:N1} MB" -f ($Bytes / 1MB) }
    if ($Bytes -ge 1KB) { return "{0:N0} KB" -f ($Bytes / 1KB) }
    return "$Bytes B"
}

$light = $true
try {
    $v = Get-ItemPropertyValue -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" -Name "AppsUseLightTheme" -ErrorAction Stop
    $light = ($v -ne 0)
} catch {}

if ($light) {
    $c = @{ card = "#FFFFFF"; edge = "#00FFFFFF"; label = "#1D1D1F"; secondary = "#B83C3C43"; accent = "#007AFF"; fill = "#1F767680"; shadow = "0.16" }
} else {
    $c = @{ card = "#2C2C2E"; edge = "#1FFFFFFF"; label = "#F5F5F7"; secondary = "#A3EBEBF5"; accent = "#0A84FF"; fill = "#3D767680"; shadow = "0.5" }
}

if ($State -eq "failed") {
    $body = "Cleanup could not finish"
} elseif ($State -eq "stopped") {
    $body = "Cleanup stopped after $("{0:N0}" -f $DeletedFiles) files"
} elseif ($DeletedFiles -gt 0) {
    $body = "Freed $(Format-Bytes $FreedBytes) across $("{0:N0}" -f $DeletedFiles) files"
} elseif (($InUse + $Denied + $Failed) -gt 0) {
    $body = "No files could be removed"
} else {
    $body = "No temporary files needed removal"
}

$exceptions = @()
if ($InUse -gt 0) { $exceptions += ("{0:N0} in use" -f $InUse) }
if ($Denied -gt 0) { $exceptions += ("{0:N0} denied" -f $Denied) }
if ($Failed -gt 0) { $exceptions += ("{0:N0} failed" -f $Failed) }
$detail = $Targets
if ($exceptions.Count -gt 0) {
    $detail = if ($detail) { "$detail ($($exceptions -join ', '))" } else { $exceptions -join ", " }
}
if (-not $detail) { $detail = "No locations were cleaned" }

$title = if ($Preview) { "WinCleaner scheduled run (preview)" } else { "WinCleaner scheduled run" }

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="WinCleaner" Width="408" Height="160"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False" ResizeMode="NoResize" Opacity="0">
    <Grid Margin="24">
        <Border x:Name="Card" CornerRadius="18" Background="$($c.card)" BorderBrush="$($c.edge)" BorderThickness="0.5" Cursor="Hand">
            <Border.Effect>
                <DropShadowEffect Color="#000000" BlurRadius="30" ShadowDepth="8" Direction="270" Opacity="$($c.shadow)"/>
            </Border.Effect>
            <Grid>
                <Grid Margin="16,16,16,0" VerticalAlignment="Top">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="32"/>
                        <ColumnDefinition Width="12"/>
                        <ColumnDefinition Width="*"/>
                    </Grid.ColumnDefinitions>
                    <Grid Grid.Column="0" Width="32" Height="32" VerticalAlignment="Top" Margin="0,1,0,0">
                        <Rectangle Margin="1" RadiusX="7" RadiusY="7">
                            <Rectangle.Fill>
                                <LinearGradientBrush StartPoint="0,0" EndPoint="0,1">
                                    <GradientStop Color="#3395FF" Offset="0"/>
                                    <GradientStop Color="#0066E6" Offset="1"/>
                                </LinearGradientBrush>
                            </Rectangle.Fill>
                        </Rectangle>
                        <Canvas Width="32" Height="32">
                            <Path Fill="#FFFFFF" Data="M16,7 L24,11 L16,15 L8,11 Z"/>
                            <Path Stroke="#FFFFFF" StrokeThickness="2.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" Data="M8,14.5 L16,18.5 L24,14.5"/>
                            <Path Stroke="#FFFFFF" StrokeThickness="2.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round" StrokeLineJoin="Round" Data="M8,19.25 L16,23.25 L24,19.25"/>
                        </Canvas>
                    </Grid>
                    <StackPanel Grid.Column="2" Margin="0,1,0,0">
                        <TextBlock x:Name="TitleTxt" Margin="0,0,28,0" FontFamily="Segoe UI Variable Text, Segoe UI" FontSize="13" LineHeight="18" FontWeight="SemiBold" Foreground="$($c.label)" TextTrimming="CharacterEllipsis"/>
                        <TextBlock x:Name="BodyTxt" FontFamily="Segoe UI Variable Text, Segoe UI" FontSize="13" LineHeight="18" Foreground="$($c.label)" TextTrimming="CharacterEllipsis"/>
                        <TextBlock x:Name="DetailTxt" Margin="0,1,0,0" FontFamily="Segoe UI Variable Text, Segoe UI" FontSize="13" LineHeight="18" Foreground="$($c.secondary)" TextTrimming="CharacterEllipsis"/>
                    </StackPanel>
                </Grid>
                <Border x:Name="CloseBtn" Width="22" Height="22" CornerRadius="11" Background="$($c.fill)" HorizontalAlignment="Right" VerticalAlignment="Top" Margin="0,12,12,0" Cursor="Arrow">
                    <Path Stroke="$($c.secondary)" StrokeThickness="1.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round" HorizontalAlignment="Center" VerticalAlignment="Center" Data="M0,0 L7,7 M7,0 L0,7"/>
                </Border>
                <Border Height="3" CornerRadius="1.5" Background="$($c.fill)" VerticalAlignment="Bottom" Margin="16,0,16,14" ClipToBounds="True">
                    <Rectangle x:Name="TimerBar" Height="3" RadiusX="1.5" RadiusY="1.5" HorizontalAlignment="Left" Width="328" Fill="$($c.accent)"/>
                </Border>
            </Grid>
        </Border>
    </Grid>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)
$window.FindName("TitleTxt").Text = $title
$window.FindName("BodyTxt").Text = $body
$window.FindName("DetailTxt").Text = $detail
$card = $window.FindName("Card")
$closeBtn = $window.FindName("CloseBtn")
$timerBar = $window.FindName("TimerBar")

$script:closing = $false
$script:player = $null

# The work area is already in WPF units, so the toast sits in the corner at any display scale.
$area = [System.Windows.SystemParameters]::WorkArea
$window.Left = $area.Right - $window.Width
$window.Top = $area.Bottom - $window.Height

function Close-Toast {
    if ($script:closing) { return }
    $script:closing = $true
    $fade = New-Object System.Windows.Media.Animation.DoubleAnimation(1.0, 0.0, [TimeSpan]::FromMilliseconds(220))
    $fade.Add_Completed({ $window.Close() })
    $window.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $fade)
}

$closeBtn.Add_MouseLeftButtonUp({
    param($s, $e)
    $e.Handled = $true
    Close-Toast
})
$card.Add_MouseLeftButtonUp({
    if (Test-Path -LiteralPath $Launcher) {
        # The scheduled task runs with administrator rights and so does this toast. WinCleaner is
        # opened through Explorer, which starts it as the signed-in user; the run to show is
        # handed over in a small request file.
        if ($RunId) {
            try {
                $logs = Join-Path $DataDir "logs"
                [void][System.IO.Directory]::CreateDirectory($logs)
                [System.IO.File]::WriteAllText((Join-Path $logs "open-run.request"), $RunId)
            } catch {}
        }
        try { Start-Process -FilePath "explorer.exe" -ArgumentList ('"' + $Launcher + '"') } catch {}
    }
    Close-Toast
})

# Lets the sound finish when the toast is closed early, for at most three seconds.
function Wait-Sound {
    if (-not $script:player) { return }
    $frame = New-Object System.Windows.Threading.DispatcherFrame
    $deadline = [DateTime]::UtcNow.AddSeconds(3)
    $timer = New-Object System.Windows.Threading.DispatcherTimer
    $timer.Interval = [TimeSpan]::FromMilliseconds(100)
    $timer.Add_Tick({
        param($sender)
        $done = $true
        try {
            $p = $script:player
            $done = (-not $p.NaturalDuration.HasTimeSpan) -or ($p.Position -ge $p.NaturalDuration.TimeSpan)
        } catch {}
        if ($done -or [DateTime]::UtcNow -gt $deadline) {
            $sender.Stop()
            $frame.Continue = $false
        }
    })
    $timer.Start()
    [System.Windows.Threading.Dispatcher]::PushFrame($frame)
}

$window.Add_Loaded({
    if ($SoundFile -and (Test-Path -LiteralPath $SoundFile)) {
        try {
            $script:player = New-Object System.Windows.Media.MediaPlayer
            $script:player.Volume = [Math]::Max(0.0, [Math]::Min(1.0, $Volume))
            $script:player.Open([Uri]$SoundFile)
            $script:player.Play()
        } catch {}
    }

    $fadeIn = New-Object System.Windows.Media.Animation.DoubleAnimation(0.0, 1.0, [TimeSpan]::FromMilliseconds(220))
    $window.BeginAnimation([System.Windows.UIElement]::OpacityProperty, $fadeIn)

    $seconds = 6.0
    $bar = New-Object System.Windows.Media.Animation.DoubleAnimation(328.0, 0.0, [TimeSpan]::FromSeconds($seconds))
    $timerBar.BeginAnimation([System.Windows.FrameworkElement]::WidthProperty, $bar)

    # The tick runs after this handler has returned, so the timer comes in as the sender.
    $timer = New-Object System.Windows.Threading.DispatcherTimer
    $timer.Interval = [TimeSpan]::FromSeconds($seconds)
    $timer.Add_Tick({
        param($sender)
        $sender.Stop()
        Close-Toast
    })
    $timer.Start()
})

$null = $window.ShowDialog()
if ($script:player) {
    try { Wait-Sound } catch {}
    try { $script:player.Close() } catch {}
}
