# WinCleaner

WinCleaner frees disk space on Windows. It deletes temporary files and caches from the locations you choose, by hand or on a schedule, and keeps a per-file log of every run. It opens in its own desktop window and updates itself from GitHub Releases.

![WinCleaner's desktop window in dark mode: the Cleanup screen with six cleanup locations and their switches, the per-file log of Browser cache, and the update and schedule status in the sidebar](docs/wincleaner-window.png)

## Download

Download the latest version from **[Releases](https://github.com/Brotin27/WinCleaner/releases/latest)**. Neither download needs Node.js or anything else installed.

| Download | What it is |
| --- | --- |
| `WinCleaner-Setup-<version>.exe` | Installer. Installs WinCleaner for your Windows account with Start menu and desktop shortcuts, and the Microsoft Edge WebView2 Runtime if your PC does not have it; uninstall it from Settings → Apps. |
| `WinCleaner-<version>-portable-win-x64.zip` | Portable. No installation: extract the ZIP and open `WinCleaner.exe`. |

WinCleaner is not digitally signed, so the first time you open it Windows SmartScreen may show **Windows protected your PC**. Choose **More info → Run anyway**.

### Check your download

Each release has a `SHA256SUMS.txt` with the SHA-256 hash of both downloads. In PowerShell, in the folder with the download:

```powershell
Get-FileHash .\WinCleaner-Setup-1.0.0.exe -Algorithm SHA256
```

The `Hash` shown must match the line for that file in `SHA256SUMS.txt` (upper or lower case does not matter). If it does not, delete the file and download it again from [Releases](https://github.com/Brotin27/WinCleaner/releases/latest).

## What it can clean

| Location | What is deleted | Administrator approval |
| --- | --- | --- |
| User temp | Files in your `%TEMP%` folder | Not needed |
| Windows temp | Files in `C:\Windows\Temp` | Needed for files your account cannot delete |
| Prefetch | Files in `C:\Windows\Prefetch`. Windows builds them again as you use your apps, so each app may start a little slower the first time after a cleanup. | Needed |
| Recycle Bin | Everything in your Recycle Bin. WinCleaner asks first unless you turn that off. | Not needed |
| Browser cache | Cache folders of the Microsoft Edge, Google Chrome and Mozilla Firefox profiles you choose | Not needed |
| Windows Update cache | Downloaded update files in `C:\Windows\SoftwareDistribution\Download` | Needed |
| Installed apps | The Cache, Logs, Crash reports and Temp files folders of the apps you add | Only for folders that need it |

## Requirements

- **Windows 10 or Windows 11, 64-bit (x64).** WinCleaner.exe is built for x64. Windows 11 on ARM can run it through emulation, but WinCleaner has not been tested on ARM PCs.
- **Microsoft Edge WebView2 Runtime, .NET Framework 4.6.2 or newer and Windows PowerShell 5.1.** All three come with Windows 11 and updated Windows 10. WinCleaner's window uses WebView2, the web engine built into Windows; no browser opens. The installer adds WebView2 when it is missing (this needs internet once); the portable copy shows a link to download it.
- **Administrator approval is optional.** Without it, WinCleaner cleans everything your account is allowed to delete. Admin mode or the scheduled task adds Windows temp, Prefetch and Windows Update cache.
- **winget 1.6 or newer, only for Update center.** It comes with App Installer, which Windows 11 and updated Windows 10 include. When winget is missing or older, Update center links to App Installer in the Microsoft Store.
- **Node.js 18 or newer only to run from source.** The downloads in Releases already contain it.

## Install

### Installer

1. Download `WinCleaner-Setup-<version>.exe` from [Releases](https://github.com/Brotin27/WinCleaner/releases/latest) and open it.
2. If SmartScreen appears, choose **More info → Run anyway**.
3. Follow the steps. WinCleaner is installed for your account only, in `%LOCALAPPDATA%\Programs\WinCleaner`, without administrator approval.

### Portable

1. Download `WinCleaner-<version>-portable-win-x64.zip` from [Releases](https://github.com/Brotin27/WinCleaner/releases/latest).
2. Right-click the ZIP, choose **Properties**, tick **Unblock** and press **OK**. Without this, Windows shows a security warning every time you open WinCleaner.
3. Extract the ZIP into a folder that belongs to your account, for example `Documents\WinCleaner`. Avoid `C:\Program Files`: WinCleaner saves its settings, history and logs in its own folder.
4. Open **WinCleaner.exe** from the extracted folder, not from inside the ZIP.

### From source

1. Install Node.js (LTS) from [nodejs.org](https://nodejs.org).
2. Get the code with **Code → Download ZIP** (unblock and extract it as above), or with Git:

   ```bat
   git clone https://github.com/Brotin27/WinCleaner.git
   ```

3. Double-click **Launch-WinCleaner.vbs**, or run `npm start` in the folder.

## Using WinCleaner

- **Cleanup.** Scan shows how much each location holds without deleting anything. Choose locations, then press Clean now.
- **Installed apps.** Search for an app to see its cleanup folders with their exact paths, sizes, file counts and access. Tick the categories you want and press Add to cleanup; they are then cleaned with every run. App data (settings, sign-ins, saved content) is never part of a cleanup: Review app data shows it, and Reset app data deletes it once, after a confirmation.
- **Update center.** Lists the app updates that winget finds. winget runs hidden, so no console window opens. Update one app, the apps you tick, or everything with Update all. Apps install one at a time, and the top of the screen shows the app being installed and its download. Skip a version or ignore an app from the ⋯ menu of its row; Skipped and ignored brings them back. Recently updated keeps every session, with each app's old and new version and the reason for any failure. With Admin mode on, you approve once instead of once per installer.
- **Schedule.** Turn on Enable automatic cleanup, choose Startup and daily, Every startup, Daily at a fixed time or Every 4 hours, and press Save and apply schedule. Windows asks for administrator approval once, so that scheduled runs can also clean Windows temp, Prefetch and Windows Update cache. With **Corner toast popup** on, a popup in the corner of the screen shows the space freed after each scheduled run.
- **Run history.** Every scan, cleanup and reset with its file count, freed space and exceptions. Open a run to see what happened to each file.
- **Admin mode** (top right). After a Windows approval prompt, cleaning continues with administrator rights. The window and your unsaved choices stay as they are.
- **Updates** (bottom of the sidebar, and in **Schedule → Updates**). See [Update](#update).

## How WinCleaner protects your files

- A scan never deletes anything. Files are deleted only by Clean now, a scheduled run or a confirmed app data reset.
- Only the locations and app categories you turned on are cleaned.
- WinCleaner's own folder, with its settings, history and logs, is never cleaned, even if you extracted the portable copy into your temp folder.
- Files that another program is using are left in place and logged as In use. WinCleaner never closes apps or stops Windows services.
- While Update center installs app updates, cleanups leave winget's downloads in `%TEMP%\WinGet` alone, and Clean now and app data resets wait until the updates finish.
- Browser cleanup removes cache folders only. Sign-ins, cookies, history, passwords and settings stay.
- Deleted files are removed permanently; they do not go to the Recycle Bin.
- Everything stays on your PC. The window talks to a local server at `127.0.0.1` that only accepts requests carrying a token created for that session.
- WinCleaner itself never sends anything about your PC or your files. It connects to the internet for two things:
  - **Its own update check.** When WinCleaner opens, it asks GitHub (`api.github.com`) for the latest release and downloads a newer version from this repository's Releases. Turn off **Install updates automatically** in Schedule to stop the check.
  - **Update center.** winget (Microsoft's App Installer) contacts its sources, the winget community repository and the Microsoft Store, to find updates for the apps on this PC. It downloads installers from each publisher's servers, and WinCleaner asks the same server for the installer's size to show the download. Turn off **Check when WinCleaner opens** in Update center settings to check only when you press Check again.

## Where WinCleaner keeps its data

Everything is in the WinCleaner folder: `%LOCALAPPDATA%\Programs\WinCleaner` for the installer, and the folder you extracted for the portable or source copy.

| File or folder | Contents |
| --- | --- |
| `config.json` | Your settings |
| `history.json` | Run history (the last 50 runs) |
| `app-updates-history.json` | Update center sessions (the last 50), with each app's old and new version and result |
| `logs\` | One log per run, listing every file; `update.log` for updates of the portable copy |
| `cache\` | The Installed apps list, app icons, the last Update center check (`app-updates.json`) and a downloaded update until it is installed |
| `.webview2-profile\` | Data of WinCleaner's window, including its size and position |
| `window\bin\` | Source copy only: the window, built on its first start |

They are created on first use and are not part of the downloads. Delete them to reset WinCleaner.

## Update

With **Install updates automatically** on (Schedule → Updates, on by default), WinCleaner checks for a new version each time it opens:

1. A newer version is downloaded in the background from [Releases](https://github.com/Brotin27/WinCleaner/releases/latest) and checked against that release's `SHA256SUMS.txt`. A download that does not match is deleted.
2. The sidebar then shows **Version … ready** with **Restart now**.
3. **Restart now** installs it and opens WinCleaner again. Otherwise it is installed when you close WinCleaner, and the new version opens next time.

Your settings, history and logs stay. **Check now** in Schedule → Updates checks at any time, also with automatic updates off.

| Copy | How it updates |
| --- | --- |
| Installer | The new Setup runs silently. |
| Portable | The files in the WinCleaner folder are replaced with those from the new ZIP. |
| From source | WinCleaner only shows that a new version is available; run `git pull`. |

To update by hand instead, open the new Setup, or extract the new ZIP over your WinCleaner folder.

## Uninstall

- **Installer:** open **Settings → Apps → Installed apps**, find WinCleaner and choose **Uninstall**. This closes WinCleaner, removes its scheduled task and deletes its settings, history and logs. If the schedule was saved with administrator rights, Windows asks for approval to remove it.
- **Portable or from source:** in **Schedule**, turn off **Enable automatic cleanup** and press **Save and apply schedule**, which removes the `WinCleaner_AutoClean` scheduled task. Then close WinCleaner and delete its folder.

If you deleted the folder first, remove the task from a Command Prompt opened as administrator:

```bat
schtasks /Delete /TN WinCleaner_AutoClean /F
```

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "Windows protected your PC" | WinCleaner is not digitally signed. Choose **More info → Run anyway**. |
| "WinCleaner cannot find its ui and scripts folders" | WinCleaner.exe was opened without the folders that come with it, usually from inside the ZIP. Extract the whole ZIP and open WinCleaner.exe from the extracted folder. |
| Your antivirus blocks WinCleaner.exe | Some antivirus programs distrust new programs that are not signed. Allow WinCleaner.exe in your antivirus, or run WinCleaner from source. |
| WinCleaner opens in a browser tab | Version 1.0.0 opened in Edge or a browser tab. Install the latest version, which has its own window. |
| "WinCleaner needs the Microsoft Edge WebView2 Runtime" | Choose **OK**, install the Evergreen Runtime from the page that opens, then open WinCleaner again. The installer does this for you. |
| From source: WinCleaner opens in a browser window | The source copy builds its window on its first start, which needs internet once to download the WebView2 SDK. Connect to the internet and open WinCleaner again. |
| A security warning appears every time | Unblock the ZIP before extracting it (Portable, step 2), or right-click WinCleaner.exe, choose **Properties** and tick **Unblock**. |
| From source: "WinCleaner needs Node.js, which was not found on this PC" | Install Node.js LTS from [nodejs.org](https://nodejs.org), then open WinCleaner again. If the message stays, restart Windows. |
| From source: nothing happens when you open `Launch-WinCleaner.vbs` | VBScript may be turned off on your Windows version. Turn it on in **Settings → System → Optional features → VBScript**, run `npm start` in the folder, or use a download from Releases. |

## Report a problem

Open an issue at [github.com/Brotin27/WinCleaner/issues](https://github.com/Brotin27/WinCleaner/issues) and include:

- The WinCleaner version: right-click WinCleaner.exe, choose **Properties → Details** and see **Product version**. For a source copy, it is `version` in `package.json`.
- Your Windows version: press **Win+R**, type `winver` and press **Enter**.
- Whether you use the installer, the portable ZIP or a source copy.
- What you did, what you expected and what happened instead.
- For a scan or cleanup problem, the log of that run from the `logs` folder inside the WinCleaner folder (see [Where WinCleaner keeps its data](#where-wincleaner-keeps-its-data)). A cleanup or reset log is named after its start time, for example `wincleaner-20261214-120000-a1b2.log` for 14 December 2026 at 12:00:00; the latest scan is in `last-scan.log`. Logs list full file paths, which include your Windows account name; remove anything you do not want to share before you attach it.

## For developers

Running WinCleaner needs no npm dependencies: `server.js` uses only Node.js built-in modules, and the screens are plain HTML, CSS and JavaScript modules. The window around them is a small C# program; a source copy builds it on its first start with the C# compiler that comes with Windows (.NET Framework 4), after downloading the WebView2 SDK into `build/.tools`.

| Path | Purpose |
| --- | --- |
| `Launch-WinCleaner.vbs` | Starts a source copy without a console window |
| `server.js` | Local server: serves the screens, opens the window, runs the engine, handles Admin mode, the schedule, updates and Update center |
| `window/WinCleanerWindow.cs` | The desktop window (WebView2): no browser menus or shortcuts, links open in your browser, remembers its size |
| `lib/window-build.js` | Builds the window into `window/bin` (source copy) or the release |
| `lib/updater.js` | Update check, download, checksum and install |
| `lib/winget.js` | Runs winget hidden and reads its output: the upgrade table, download progress and exit codes |
| `lib/app-updates.js` | Update center state: the last check, the install queue, its lock and history |
| `scripts/clean-engine.ps1` | Scans and cleans; writes run logs and history |
| `scripts/register-schedule.ps1` | Creates or removes the `WinCleaner_AutoClean` scheduled task |
| `scripts/toast.ps1`, `scripts/play-sound.ps1` | Corner toast popup and sounds after scheduled runs |
| `scripts/uninstall.ps1` | Run by the uninstaller: closes WinCleaner and removes its scheduled task |
| `scripts/test-winget-parse.js` | Tests for the winget table parser and exit codes (`npm run test:winget`) |
| `ui/` | The window |
| `sounds/` | Event sounds in three styles |
| `build/build-release.js` | Builds the release downloads into `dist/` |
| `build/installer.iss` | The installer script (Inno Setup 7) |
| `build/wincleaner.ico`, `build/wizard-*.png` | Icon of WinCleaner.exe and the installer, and the installer images, drawn from `ui/assets/wincleaner-icon.svg` |
| `docs/wincleaner-window.png` | The README screenshot: the desktop window running with `--test-root` |
| `docs/social-preview/` | The repository's social preview image (`social-preview.png`, a 1280 x 640 screenshot of `index.html`, which shows `cleanup-screen.png`) |

| Command | What it does |
| --- | --- |
| `node server.js` | Starts WinCleaner and opens its window |
| `node server.js --no-launch --port=18733` | Starts only the server and prints its URL and API token |
| `node server.js --data-dir=D:\wc-data` | Keeps settings, history, logs and cache in another folder |
| `node server.js --test-root=D:\wc-fixtures` | Points every cleanup location at a test folder; the scheduled task is never changed, updates are not checked and winget is never run (see [Update center test files](#update-center-test-files)) |
| `node server.js --devtools` | Opens the window with the WebView2 developer tools (F12) and browser shortcuts |
| `WINCLEANER_UPDATE_FEED=<url>` | Environment variable: checks this URL instead of GitHub's latest release, to test updates |
| `npm run build:release` | Builds WinCleaner.exe, the portable ZIP, the installer and `SHA256SUMS.txt` into `dist/` |
| `node scripts/build-icons.js` | Rebuilds `ui/icons.svg` from lucide-static (needs internet) |
| `node scripts/generate-sounds.js` | Renders the files in `sounds/` again |
| `npm run test:winget` | Tests the winget table parser and exit codes |

`npm run build:release` runs on Windows with x64 Node.js 25.5 or newer. WinCleaner.exe is a [Node.js single executable application](https://nodejs.org/api/single-executable-applications.html): a copy of the Node.js runtime that builds it, with `server.js` inside; it loads `lib/` from its folder. The first build downloads into `build/.tools`: [rcedit](https://github.com/electron/rcedit) 2.0.0, which sets the icon and version info of WinCleaner.exe; the [WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2) for the window; Microsoft's WebView2 Runtime installer, which Setup runs on PCs without the runtime; and the [Inno Setup](https://jrsoftware.org/isinfo.php) 7.1.1 compiler.

To publish an update, raise `version` in `package.json`, run `npm run build:release` and attach `WinCleaner-Setup-<version>.exe`, `WinCleaner-<version>-portable-win-x64.zip` and `SHA256SUMS.txt` to a GitHub release tagged `v<version>`. Installed and portable copies pick it up the next time they open.

### Update center test files

With `--test-root`, files in `<test-root>\winget\` stand in for winget, and nothing is installed:

| File | Stands in for |
| --- | --- |
| `version.txt` | `winget --version`, for example `v1.12.460`. Without it, winget counts as not installed; below 1.6, as outdated |
| `upgrade.txt` | The output of `winget upgrade`; empty or missing means no updates |
| `upgrade-unknown.txt` | The output with **Include apps with unknown versions** on |
| `check-exit.txt` | An exit code, such as `0x80072EE7`, that makes the check fail |
| `export.json` | The output of `winget export`, which has the full ids that `winget upgrade` shortened with "…" |
| `results.json` | How each pretend update ends: `{ "<id>": { "exit": "0x8A150101", "mb": 80, "approval": 2, "stall": true } }`, with `"*"` for the rest. `approval` is in seconds; `stall` makes the installer stop making progress |

## License

Copyright (C) 2026 Brotin Halder

WinCleaner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License version 3 as published by the Free Software Foundation.

WinCleaner is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

Additional permission under GNU GPL version 3 section 7: if you modify WinCleaner, or any covered work, by combining it with GSAP (`ui/vendor/gsap.min.js`), containing parts covered by the terms of the GSAP Standard License, the licensors of WinCleaner grant you additional permission to convey the resulting work.

The icons, GSAP, the Node.js runtime inside WinCleaner.exe and the WebView2 SDK files of the window keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
