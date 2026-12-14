; WinCleaner installer, compiled with Inno Setup 7 by build/build-release.js, which sets
; AppVersion, AppPublisher, SourceDir (the packaged app folder) and OutputDir.

#ifndef AppVersion
  #error Build the installer with "npm run build:release".
#endif

#define AppName "WinCleaner"
#define AppExe "WinCleaner.exe"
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

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; Settings, run history, logs and caches that WinCleaner wrote while it ran.
Type: files; Name: "{app}\config.json*"
Type: files; Name: "{app}\history.json*"
Type: files; Name: "{app}\.wincleaner-instance.json*"
Type: filesandordirs; Name: "{app}\logs"
Type: filesandordirs; Name: "{app}\cache"
Type: filesandordirs; Name: "{app}\.edge-profile"
Type: dirifempty; Name: "{app}"

[Code]
const
  NeedsAdminExitCode = 5;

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
