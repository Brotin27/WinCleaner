# WinCleaner

WinCleaner frees disk space on Windows. It deletes temporary files and caches from the locations you choose, by hand or on a schedule, and keeps a per-file log of every run.

## What it can clean

| Location | What is deleted | Administrator approval |
| --- | --- | --- |
| User temp | Files in your `%TEMP%` folder | Not needed |
| Windows temp | Files in `C:\Windows\Temp` | Needed for files your account cannot delete |
| Prefetch | Files in `C:\Windows\Prefetch` | Needed |
| Recycle Bin | Everything in your Recycle Bin. WinCleaner asks first unless you turn that off. | Not needed |
| Browser cache | Cache folders of the Microsoft Edge, Google Chrome and Mozilla Firefox profiles you choose | Not needed |
| Windows Update cache | Downloaded update files in `C:\Windows\SoftwareDistribution\Download` | Needed |
| Installed apps | The Cache, Logs, Crash reports and Temp files folders of the apps you add | Only for folders that need it |

## Requirements

- **Windows 10 or Windows 11.**
- **Node.js 18 or newer.** Install the LTS version from [nodejs.org](https://nodejs.org). This is the only thing you need to install; WinCleaner has no other dependencies.
- **Windows PowerShell 5.1 and Microsoft Edge.** Both come with Windows 10 and 11. Without Edge, WinCleaner opens in your default browser instead of its own window.
- **Administrator approval is optional.** Without it, WinCleaner cleans everything your account is allowed to delete. Admin mode or the scheduled task adds Windows temp, Prefetch and Windows Update cache.

## Install

1. Install Node.js (LTS) from [nodejs.org](https://nodejs.org) with the default options.
2. Download WinCleaner: on this page choose **Code → Download ZIP**.
3. Right-click the downloaded ZIP, choose **Properties**, tick **Unblock** and press **OK**. Without this, Windows shows a security warning every time you open WinCleaner.
4. Extract the ZIP into a folder that belongs to your account, for example `Documents\WinCleaner`. Avoid `C:\Program Files`: WinCleaner saves its settings, history and logs in its own folder.
5. Double-click **Launch-WinCleaner.vbs**.

For a desktop icon, right-click `Launch-WinCleaner.vbs` and choose **Show more options → Send to → Desktop (create shortcut)**.

With Git:

```bat
git clone https://github.com/Brotin27/WinCleaner.git
cd WinCleaner
npm start
```

## Using WinCleaner

- **Cleanup.** Scan shows how much each location holds without deleting anything. Choose locations, then press Clean now.
- **Installed apps.** Search for an app to see its cleanup folders with their exact paths, sizes, file counts and access. Tick the categories you want and press Add to cleanup; they are then cleaned with every run. App data (settings, sign-ins, saved content) is never part of a cleanup: Review app data shows it, and Reset app data deletes it once, after a confirmation.
- **Schedule.** Turn on Enable automatic cleanup, choose Startup and daily, Every startup, Daily at a fixed time or Every 4 hours, and press Save and apply schedule. Windows asks for administrator approval once, so that scheduled runs can also clean Windows temp, Prefetch and Windows Update cache. After each scheduled run, a corner notification shows the space freed.
- **Run history.** Every scan, cleanup and reset with its file count, freed space and exceptions. Open a run to see what happened to each file.
- **Admin mode** (top right). After a Windows approval prompt, cleaning continues with administrator rights. The window and your unsaved choices stay as they are.

## How WinCleaner protects your files

- A scan never deletes anything. Files are deleted only by Clean now, a scheduled run or a confirmed app data reset.
- Only the locations and app categories you turned on are cleaned.
- Files that another program is using are left in place and logged as In use. WinCleaner never closes apps or stops Windows services.
- Browser cleanup removes cache folders only. Sign-ins, cookies, history, passwords and settings stay.
- Deleted files are removed permanently; they do not go to the Recycle Bin.
- Everything stays on your PC. The window talks to a local server at `127.0.0.1` that only accepts requests carrying a token created for that session. WinCleaner does not connect to the internet.

## Where WinCleaner keeps its data

Everything is in the WinCleaner folder:

| File or folder | Contents |
| --- | --- |
| `config.json` | Your settings |
| `history.json` | Run history (the last 50 runs) |
| `logs\` | One log per run, listing every file |
| `cache\` | The Installed apps list and app icons |
| `.edge-profile\` | Data of the Edge window WinCleaner opens |

They are created on first use and are not part of the download. Delete them to reset WinCleaner.

## Update

Download the new ZIP and extract it over your WinCleaner folder, replacing the files. Your settings and history stay, because they are not in the ZIP. With Git, run `git pull`.

## Uninstall

1. In **Schedule**, turn off **Enable automatic cleanup** and press **Save and apply schedule**. This removes the `WinCleaner_AutoClean` scheduled task.
2. Close WinCleaner and delete its folder.

If you deleted the folder first, remove the task from a Command Prompt opened as administrator:

```bat
schtasks /Delete /TN WinCleaner_AutoClean /F
```

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "WinCleaner needs Node.js, which was not found on this PC" | Install Node.js LTS from [nodejs.org](https://nodejs.org), then open WinCleaner again. If the message stays, restart Windows. |
| Nothing happens when you open `Launch-WinCleaner.vbs` | VBScript may be turned off on your Windows version. Turn it on in **Settings → System → Optional features → VBScript**, or open the WinCleaner folder, type `cmd` in the address bar, press Enter and run `node server.js`. |
| WinCleaner opens in a browser tab | Microsoft Edge is not installed. WinCleaner works the same in the tab; close the tab to exit. |
| A security warning appears every time | Unblock the ZIP before extracting it (Install, step 3), or right-click `Launch-WinCleaner.vbs`, choose **Properties** and tick **Unblock**. |

## For developers

WinCleaner has no build step and no npm dependencies: `server.js` uses only Node.js built-in modules, and the window is plain HTML, CSS and JavaScript modules.

| Path | Purpose |
| --- | --- |
| `Launch-WinCleaner.vbs` | Starts WinCleaner without a console window |
| `server.js` | Local server: serves the window, runs the engine, handles Admin mode and the schedule |
| `scripts/clean-engine.ps1` | Scans and cleans; writes run logs and history |
| `scripts/register-schedule.ps1` | Creates or removes the `WinCleaner_AutoClean` scheduled task |
| `scripts/toast.ps1`, `scripts/play-sound.ps1` | Corner notification and sounds after scheduled runs |
| `ui/` | The window |
| `sounds/` | Event sounds in three styles |

| Command | What it does |
| --- | --- |
| `node server.js` | Starts WinCleaner and opens its window |
| `node server.js --no-launch --port=18733` | Starts only the server and prints its URL and API token |
| `node server.js --data-dir=D:\wc-data` | Keeps settings, history, logs and cache in another folder |
| `node server.js --test-root=D:\wc-fixtures` | Points every cleanup location at a test folder; the scheduled task is never changed |
| `node scripts/build-icons.js` | Rebuilds `ui/icons.svg` from lucide-static (needs internet) |
| `node scripts/generate-sounds.js` | Renders the files in `sounds/` again |

## License

Copyright (C) 2026 Brotin Halder

WinCleaner is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License version 3 as published by the Free Software Foundation.

WinCleaner is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See [LICENSE](LICENSE) for the full text.

Additional permission under GNU GPL version 3 section 7: if you modify WinCleaner, or any covered work, by combining it with GSAP (`ui/vendor/gsap.min.js`), containing parts covered by the terms of the GSAP Standard License, the licensors of WinCleaner grant you additional permission to convey the resulting work.

The icons and GSAP keep their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
