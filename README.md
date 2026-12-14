# WinCleaner

WinCleaner frees disk space on Windows. It deletes temporary files and caches from the locations you choose, by hand or on a schedule, and keeps a per-file log of every run.

![WinCleaner Cleanup screen: six cleanup locations with their sizes and switches, and the per-file log of Browser cache](docs/social-preview/cleanup-screen.png)

## Download

Download the latest version from **[Releases](https://github.com/Brotin27/WinCleaner/releases/latest)**. Neither download needs Node.js or anything else installed.

| Download | What it is |
| --- | --- |
| `WinCleaner-Setup-<version>.exe` | Installer. Installs WinCleaner for your Windows account with Start menu and desktop shortcuts; uninstall it from Settings → Apps. |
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
- **Microsoft Edge and Windows PowerShell 5.1.** Both come with Windows 10 and 11. Without Edge, WinCleaner opens in your default browser instead of its own window.
- **Administrator approval is optional.** Without it, WinCleaner cleans everything your account is allowed to delete. Admin mode or the scheduled task adds Windows temp, Prefetch and Windows Update cache.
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
- **Schedule.** Turn on Enable automatic cleanup, choose Startup and daily, Every startup, Daily at a fixed time or Every 4 hours, and press Save and apply schedule. Windows asks for administrator approval once, so that scheduled runs can also clean Windows temp, Prefetch and Windows Update cache. With **Corner toast popup** on, a popup in the corner of the screen shows the space freed after each scheduled run.
- **Run history.** Every scan, cleanup and reset with its file count, freed space and exceptions. Open a run to see what happened to each file.
- **Admin mode** (top right). After a Windows approval prompt, cleaning continues with administrator rights. The window and your unsaved choices stay as they are.

## How WinCleaner protects your files

- A scan never deletes anything. Files are deleted only by Clean now, a scheduled run or a confirmed app data reset.
- Only the locations and app categories you turned on are cleaned.
- WinCleaner's own folder, with its settings, history and logs, is never cleaned, even if you extracted the portable copy into your temp folder.
- Files that another program is using are left in place and logged as In use. WinCleaner never closes apps or stops Windows services.
- Browser cleanup removes cache folders only. Sign-ins, cookies, history, passwords and settings stay.
- Deleted files are removed permanently; they do not go to the Recycle Bin.
- Everything stays on your PC. The window talks to a local server at `127.0.0.1` that only accepts requests carrying a token created for that session. WinCleaner does not connect to the internet.

## Where WinCleaner keeps its data

Everything is in the WinCleaner folder: `%LOCALAPPDATA%\Programs\WinCleaner` for the installer, and the folder you extracted for the portable or source copy.

| File or folder | Contents |
| --- | --- |
| `config.json` | Your settings |
| `history.json` | Run history (the last 50 runs) |
| `logs\` | One log per run, listing every file |
| `cache\` | The Installed apps list and app icons |
| `.edge-profile\` | Data of the Edge window WinCleaner opens |

They are created on first use and are not part of the downloads. Delete them to reset WinCleaner.

## Update

- **Installer:** download and open the new Setup. Your settings and history stay.
- **Portable:** extract the new ZIP over your WinCleaner folder, replacing the files. Your settings and history stay, because they are not in the ZIP.
- **From source:** run `git pull`.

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
| WinCleaner opens in a browser tab | Microsoft Edge is not installed. WinCleaner works the same in the tab; close the tab to exit. |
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

Running WinCleaner needs no build step and no npm dependencies: `server.js` uses only Node.js built-in modules, and the window is plain HTML, CSS and JavaScript modules.

| Path | Purpose |
| --- | --- |
| `Launch-WinCleaner.vbs` | Starts a source copy without a console window |
| `server.js` | Local server: serves the window, runs the engine, handles Admin mode and the schedule |
| `scripts/clean-engine.ps1` | Scans and cleans; writes run logs and history |
| `scripts/register-schedule.ps1` | Creates or removes the `WinCleaner_AutoClean` scheduled task |
| `scripts/toast.ps1`, `scripts/play-sound.ps1` | Corner toast popup and sounds after scheduled runs |
| `scripts/uninstall.ps1` | Run by the uninstaller: closes WinCleaner and removes its scheduled task |
| `ui/` | The window |
| `sounds/` | Event sounds in three styles |
| `build/build-release.js` | Builds the release downloads into `dist/` |
| `build/installer.iss` | The installer script (Inno Setup 7) |
| `build/wincleaner.ico`, `build/wizard-*.png` | Icon of WinCleaner.exe and the installer, and the installer images, drawn from `ui/assets/wincleaner-icon.svg` |
| `docs/social-preview/` | The README screenshot (`cleanup-screen.png`, taken with `--test-root`) and the repository's social preview image (`social-preview.png`, a 1280 x 640 screenshot of `index.html`) |

| Command | What it does |
| --- | --- |
| `node server.js` | Starts WinCleaner and opens its window |
| `node server.js --no-launch --port=18733` | Starts only the server and prints its URL and API token |
| `node server.js --data-dir=D:\wc-data` | Keeps settings, history, logs and cache in another folder |
| `node server.js --test-root=D:\wc-fixtures` | Points every cleanup location at a test folder; the scheduled task is never changed |
| `npm run build:release` | Builds WinCleaner.exe, the portable ZIP, the installer and `SHA256SUMS.txt` into `dist/` |
| `node scripts/build-icons.js` | Rebuilds `ui/icons.svg` from lucide-static (needs internet) |
| `node scripts/generate-sounds.js` | Renders the files in `sounds/` again |

`npm run build:release` runs on Windows with x64 Node.js 25.5 or newer. WinCleaner.exe is a [Node.js single executable application](https://nodejs.org/api/single-executable-applications.html): a copy of the Node.js runtime that builds it, with `server.js` inside. The first build downloads [rcedit](https://github.com/electron/rcedit) 2.0.0, which sets the icon and version info of WinCleaner.exe, and the [Inno Setup](https://jrsoftware.org/isinfo.php) 7.1.1 compiler into `build/.tools`.

## License

Copyright (C) 2026 Brotin Halder

WinCleaner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License version 3 as published by the Free Software Foundation.

WinCleaner is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

Additional permission under GNU GPL version 3 section 7: if you modify WinCleaner, or any covered work, by combining it with GSAP (`ui/vendor/gsap.min.js`), containing parts covered by the terms of the GSAP Standard License, the licensors of WinCleaner grant you additional permission to convey the resulting work.

The icons, GSAP and the Node.js runtime inside WinCleaner.exe keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
