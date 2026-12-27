; WinCleaner installer, compiled with Inno Setup 7 by build/build-release.js, which sets
; AppVersion, AppPublisher, SourceDir (the packaged app folder), OutputDir and WebView2Setup
; (Microsoft's WebView2 Runtime installer, run only on PCs that do not have the runtime).
;
; WinCleaner's update check runs this Setup with /VERYSILENT; /RELAUNCH opens WinCleaner again.

#ifndef AppVersion
  #error Build the installer with "npm run build:release".
#endif

#define AppName "WinCleaner"
#define AppExe "WinCleaner.exe"
; The same id as the window (window/WinCleanerWindow.cs), so the taskbar shows the window under
; the WinCleaner shortcut and a pin opens WinCleaner.exe.
#define AppUserModelId "Brotin27.WinCleaner"
#define RepoUrl "https://github.com/Brotin27/WinCleaner"

[Setup]
AppId={{E55BF71A-5E7E-4135-9752-2387FF7B3566}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#RepoUrl}
AppSupportURL={#RepoUrl}/issues
AppUpdatesURL={#RepoUrl}/releases
AppCopyright=Copyright (C) 2026 {#AppPublisher}
VersionInfoVersion={#AppVersion}
VersionInfoDescription={#AppName} Setup
; Installs for the signed-in user only, without administrator approval, into a folder where
; WinCleaner can keep its settings, run history and logs.
PrivilegesRequired=lowest
DefaultDirName={autopf}\{#AppName}
DisableProgramGroupPage=yes
SetupArchitecture=x64
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename={#AppName}-Setup-{#AppVersion}
SetupIconFile=wincleaner.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
WizardStyle=modern dynamic windows11
WizardImageFile=wizard-image-164.png,wizard-image-328.png
WizardSmallImageFile=wizard-small-55.png,wizard-small-110.png
Compression=lzma2/max
SolidCompression=yes
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#WebView2Setup}"; DestDir: "{tmp}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: deleteafterinstall; Check: NeedsWebView2

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"; AppUserModelID: "{#AppUserModelId}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; AppUserModelID: "{#AppUserModelId}"; Tasks: desktopicon

[Run]
; WinCleaner's window needs the WebView2 Runtime, which Windows 11 and updated Windows 10 have.
Filename: "{tmp}\MicrosoftEdgeWebview2Setup.exe"; Parameters: "/silent /install"; StatusMsg: "Installing the Microsoft Edge WebView2 Runtime..."; Flags: waituntilterminated; Check: NeedsWebView2
Filename: "{app}\{#AppExe}"; Flags: nowait; Check: RelaunchRequested
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Settings, run history, logs and caches that WinCleaner wrote while it ran.
Type: files; Name: "{app}\config.json*"
Type: files; Name: "{app}\history.json*"
Type: files; Name: "{app}\app-updates-history.json*"
Type: files; Name: "{app}\.wincleaner-instance.json*"
Type: filesandordirs; Name: "{app}\logs"
Type: filesandordirs; Name: "{app}\cache"
Type: filesandordirs; Name: "{app}\.webview2-profile"
Type: filesandordirs; Name: "{app}\.edge-profile"
Type: filesandordirs; Name: "{app}\.chrome-profile"
Type: filesandordirs; Name: "{app}\.brave-profile"
Type: dirifempty; Name: "{app}"

[Code]
const
  NeedsAdminExitCode = 5;
  WebView2Key = 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

// The WebView2 Runtime version Windows has registered, for all users or for this user.
function WebView2Version(RootKey: Integer): String;
begin
  if not RegQueryStringValue(RootKey, WebView2Key, 'pv', Result) then
    Result := '';
  if Result = '0.0.0.0' then
    Result := '';
end;

function NeedsWebView2(): Boolean;
begin
  Result := (WebView2Version(HKLM32) = '') and (WebView2Version(HKLM64) = '') and (WebView2Version(HKCU) = '');
end;

// Set by WinCleaner's update check, which closed WinCleaner to update it.
function RelaunchRequested(): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), '/RELAUNCH') = 0 then
      Result := True;
end;

function UninstallScriptParams(): String;
begin
  Result := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\scripts\uninstall.ps1') + '"';
end;

// Closes this copy of WinCleaner and removes its scheduled task before its files are removed.
procedure RunUninstallScript();
var
  PowerShell: String;
  ResultCode: Integer;
begin
  if not FileExists(ExpandConstant('{app}\scripts\uninstall.ps1')) then
    Exit;
  PowerShell := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
  if Exec(PowerShell, UninstallScriptParams(), '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = NeedsAdminExitCode) then
    // The schedule was registered with administrator rights, so removing it needs them as well.
    ShellExec('runas', PowerShell, UninstallScriptParams(), '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    RunUninstallScript();
end;
