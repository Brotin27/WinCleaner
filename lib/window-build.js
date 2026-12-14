// Builds WinCleaner's desktop window (window/WinCleanerWindow.cs) into WinCleanerWindow.exe with
// the C# compiler that comes with Windows, next to the WebView2 SDK files it needs. Used by
// build/build-release.js for the downloads, and by server.js the first time a source copy opens.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const WEBVIEW2_SDK = "1.0.4402.50";
const SDK_URL = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${WEBVIEW2_SDK}/microsoft.web.webview2.${WEBVIEW2_SDK}.nupkg`;
const SDK_FILES = {
  "lib/net462/Microsoft.Web.WebView2.Core.dll": "Microsoft.Web.WebView2.Core.dll",
  "lib/net462/Microsoft.Web.WebView2.WinForms.dll": "Microsoft.Web.WebView2.WinForms.dll",
  "runtimes/win-x64/native/WebView2Loader.dll": "WebView2Loader.dll",
};
const SDK_LICENSE = "LICENSE.txt";

const EXE_NAME = "WinCleanerWindow.exe";
const TAR = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
const WINDIR = process.env.SystemRoot || process.env.windir || "C:\\Windows";
const CSC_CANDIDATES = [
  path.join(WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  path.join(WINDIR, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
];

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)} failed: ${String(stdout || stderr || err.message).trim()}`));
      else resolve(String(stdout));
    });
  });
}

/** Downloads url to file once; later builds reuse the file. */
async function download(url, file, log) {
  if (fs.existsSync(file)) return file;
  log(`Downloading ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed (${res.status} ${res.statusText}): ${url}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
  return file;
}

/** The WebView2 SDK files from NuGet, extracted into toolsDir. */
async function sdkFolder(toolsDir, log) {
  const dir = path.join(toolsDir, `webview2-${WEBVIEW2_SDK}`);
  const wanted = [...Object.keys(SDK_FILES), SDK_LICENSE];
  if (wanted.every((f) => fs.existsSync(path.join(dir, f)))) return dir;
  const pkg = await download(SDK_URL, path.join(toolsDir, `webview2-${WEBVIEW2_SDK}.nupkg`), log);
  fs.mkdirSync(dir, { recursive: true });
  await run(TAR, ["-x", "-f", pkg, "-C", dir, ...wanted]);
  for (const f of wanted) if (!fs.existsSync(path.join(dir, f))) throw new Error(`${f} is missing from the WebView2 SDK package.`);
  return dir;
}

/** What the window is built from; a different value means it has to be built again. */
function sourceStamp(windowDir, version) {
  const hash = crypto.createHash("sha256");
  for (const name of ["WinCleanerWindow.cs", "app.manifest", "WinCleanerWindow.exe.config"]) {
    hash.update(fs.readFileSync(path.join(windowDir, name)));
  }
  hash.update(`${version}|${WEBVIEW2_SDK}`);
  return hash.digest("hex");
}

function assemblyInfo(version, author) {
  const v = /^\d+\.\d+\.\d+$/.test(version) ? `${version}.0` : "1.0.0.0";
  const q = (s) => JSON.stringify(String(s));
  return [
    "using System.Reflection;",
    `[assembly: AssemblyTitle("WinCleaner")]`,
    `[assembly: AssemblyProduct("WinCleaner")]`,
    `[assembly: AssemblyCompany(${q(author)})]`,
    `[assembly: AssemblyCopyright(${q(`Copyright (C) 2026 ${author}`)})]`,
    `[assembly: AssemblyVersion("${v}")]`,
    `[assembly: AssemblyFileVersion("${v}")]`,
    `[assembly: AssemblyInformationalVersion(${q(version)})]`,
    "",
  ].join("\n");
}

/**
 * Builds WinCleanerWindow.exe into outDir unless an up-to-date build is already there.
 * root is the WinCleaner source folder (with window/ and build/wincleaner.ico).
 * Returns the path of WinCleanerWindow.exe.
 */
async function buildWindow({ root, outDir, toolsDir, version, author = "Brotin Halder", log = () => {} }) {
  const windowDir = path.join(root, "window");
  const exe = path.join(outDir, EXE_NAME);
  const stampFile = path.join(outDir, "build-stamp.txt");
  const stamp = sourceStamp(windowDir, version);
  const files = [EXE_NAME, `${EXE_NAME}.config`, ...Object.values(SDK_FILES)];
  if (files.every((f) => fs.existsSync(path.join(outDir, f))) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8").trim() === stamp) {
    return exe;
  }

  const csc = CSC_CANDIDATES.find((f) => fs.existsSync(f));
  if (!csc) throw new Error("The C# compiler of the .NET Framework 4 (csc.exe) was not found in Windows.");
  const sdk = await sdkFolder(toolsDir, log);

  log(`Building ${EXE_NAME}`);
  fs.mkdirSync(outDir, { recursive: true });
  for (const [from, to] of Object.entries(SDK_FILES)) fs.copyFileSync(path.join(sdk, from), path.join(outDir, to));
  fs.copyFileSync(path.join(windowDir, "WinCleanerWindow.exe.config"), path.join(outDir, `${EXE_NAME}.config`));

  const obj = path.join(toolsDir, "window-obj");
  fs.mkdirSync(obj, { recursive: true });
  const info = path.join(obj, "AssemblyInfo.cs");
  fs.writeFileSync(info, assemblyInfo(version, author));
  const tmpExe = path.join(obj, EXE_NAME);
  await run(csc, [
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/langversion:5",
    `/out:${tmpExe}`,
    `/win32icon:${path.join(root, "build", "wincleaner.ico")}`,
    `/win32manifest:${path.join(windowDir, "app.manifest")}`,
    "/r:System.dll",
    "/r:System.Drawing.dll",
    "/r:System.Windows.Forms.dll",
    `/r:${path.join(outDir, "Microsoft.Web.WebView2.Core.dll")}`,
    `/r:${path.join(outDir, "Microsoft.Web.WebView2.WinForms.dll")}`,
    path.join(windowDir, "WinCleanerWindow.cs"),
    info,
  ]);
  fs.copyFileSync(tmpExe, exe);
  fs.writeFileSync(stampFile, stamp + "\n");
  return exe;
}

/** The WebView2 SDK license, which travels with the DLLs in the downloads. */
async function sdkLicense(toolsDir, log = () => {}) {
  return path.join(await sdkFolder(toolsDir, log), SDK_LICENSE);
}

module.exports = { buildWindow, sdkLicense, EXE_NAME, WEBVIEW2_SDK };
