// Builds the WinCleaner release for Windows x64 into dist/:
//   WinCleaner/                                 the packaged app (WinCleaner.exe with its window, ui, lib, scripts, sounds)
//   WinCleaner-<version>-portable-win-x64.zip   that folder, zipped
//   WinCleaner-Setup-<version>.exe              the installer
//   SHA256SUMS.txt
// WinCleaner.exe is a Node.js single executable application: the Node.js runtime with server.js
// inside it, so the release runs on PCs without Node.js.
//
// Run on Windows with x64 Node.js 25.5 or newer:  npm run build:release
// dist/ is replaced on every build. The first build downloads rcedit (icon and version info of
// WinCleaner.exe), the WebView2 SDK (for WinCleaner's window), Microsoft's WebView2 Runtime
// installer (run by Setup on PCs without it) and the Inno Setup compiler into build/.tools.
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { buildWindow, sdkLicense } = require("../lib/window-build.js");

const ROOT = path.resolve(__dirname, "..");
const TOOLS = path.join(__dirname, ".tools");
const WORK = path.join(__dirname, ".work");
const DIST = path.join(ROOT, "dist");
const APP = path.join(DIST, "WinCleaner");
const ICON = path.join(__dirname, "wincleaner.ico");
const TAR = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");

const { version: VERSION, author: AUTHOR } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const RCEDIT_URL = "https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe";
const INNO_VERSION = "7.1.1";
const INNO_URL = `https://api.nuget.org/v3-flatcontainer/tools.innosetup/${INNO_VERSION}/tools.innosetup.${INNO_VERSION}.nupkg`;
// Microsoft's Evergreen Bootstrapper: a small installer that downloads the WebView2 Runtime.
const WEBVIEW2_SETUP_URL = "https://go.microsoft.com/fwlink/p/?LinkId=2124703";

// What the packaged app needs next to WinCleaner.exe; developer scripts stay out.
const APP_DIRS = ["ui", "sounds", "lib"];
const APP_SCRIPTS = ["clean-engine.ps1", "register-schedule.ps1", "toast.ps1", "play-sound.ps1", "uninstall.ps1"];
const APP_FILES = ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"];

const ZIP_PATH = path.join(DIST, `WinCleaner-${VERSION}-portable-win-x64.zip`);
const SETUP_PATH = path.join(DIST, `WinCleaner-Setup-${VERSION}.exe`);

const step = (text) => console.log(`- ${text}`);
const mb = (file) => `${(fs.statSync(file).size / 1048576).toFixed(1)} MB`;

function checkHost() {
  if (process.platform !== "win32") throw new Error("The release can only be built on Windows.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 25 || (major === 25 && minor < 5)) {
    throw new Error(`Building WinCleaner.exe needs Node.js 25.5 or newer; this is ${process.version}.`);
  }
  if (process.arch !== "x64") throw new Error(`Build with x64 Node.js; this one is ${process.arch}.`);
}

/** Downloads url to file once; later builds reuse the file. */
async function download(url, file) {
  if (fs.existsSync(file)) return file;
  step(`Downloading ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed (${res.status} ${res.statusText}): ${url}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${file}.part`, file);
  return file;
}

// ---------------------------------------------------------------- Windows executable headers

function peHeader(buf) {
  if (buf.readUInt16LE(0) !== 0x5a4d) throw new Error("Not a Windows executable.");
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x4550) throw new Error("PE signature not found.");
  const opt = pe + 24;
  const pe32plus = buf.readUInt16LE(opt) === 0x20b;
  return {
    checksum: opt + 64,
    subsystem: opt + 68,
    // Data directory 4 is the certificate table (the Authenticode signature).
    certificates: opt + (pe32plus ? 112 : 96) + 4 * 8,
  };
}

/** Removes node.exe's signature, which would no longer match once WinCleaner is added to it. */
function stripSignature(file) {
  const buf = fs.readFileSync(file);
  const { checksum, certificates } = peHeader(buf);
  const offset = buf.readUInt32LE(certificates);
  const size = buf.readUInt32LE(certificates + 4);
  if (!offset || !size) return;
  buf.writeUInt32LE(0, certificates);
  buf.writeUInt32LE(0, certificates + 4);
  buf.writeUInt32LE(0, checksum);
  const end = offset + size;
  // The certificate table is normally the last thing in the file; drop its bytes as well.
  const trimmed = end <= buf.length && buf.length - end < 8 ? buf.subarray(0, offset) : buf;
  fs.writeFileSync(file, trimmed);
}

/** Marks the executable as a windowed program, so opening it shows no console window. */
function setWindowedSubsystem(file) {
  const fd = fs.openSync(file, "r+");
  try {
    const head = Buffer.alloc(4096);
    fs.readSync(fd, head, 0, head.length, 0);
    const value = Buffer.alloc(2);
    value.writeUInt16LE(2); // IMAGE_SUBSYSTEM_WINDOWS_GUI
    fs.writeSync(fd, value, 0, 2, peHeader(head).subsystem);
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------- build steps

async function buildExe() {
  const rcedit = await download(RCEDIT_URL, path.join(TOOLS, "rcedit-x64.exe"));
  fs.mkdirSync(WORK, { recursive: true });
  const base = path.join(WORK, "node-base.exe");
  fs.copyFileSync(process.execPath, base);
  stripSignature(base);

  step("Setting the icon and version info of WinCleaner.exe");
  const strings = {
    FileDescription: "WinCleaner",
    ProductName: "WinCleaner",
    CompanyName: AUTHOR,
    LegalCopyright: `Copyright (C) 2026 ${AUTHOR}`,
    OriginalFilename: "WinCleaner.exe",
    InternalName: "WinCleaner",
  };
  execFileSync(
    rcedit,
    [
      base,
      "--set-icon", ICON,
      "--set-file-version", VERSION,
      "--set-product-version", VERSION,
      ...Object.entries(strings).flatMap(([key, value]) => ["--set-version-string", key, value]),
    ],
    { stdio: "inherit" }
  );

  step(`Building WinCleaner.exe with Node.js ${process.version}`);
  const exe = path.join(APP, "WinCleaner.exe");
  const config = path.join(WORK, "sea-config.json");
  // server.js reads its version from this asset; package.json is not part of the downloads.
  const versionFile = path.join(WORK, "version.txt");
  fs.writeFileSync(versionFile, VERSION);
  fs.writeFileSync(
    config,
    JSON.stringify(
      {
        main: path.join(ROOT, "server.js"),
        executable: base,
        output: exe,
        disableExperimentalSEAWarning: true,
        assets: { version: versionFile },
      },
      null,
      2
    )
  );
  execFileSync(process.execPath, ["--build-sea", config], { stdio: "inherit", cwd: WORK });
  setWindowedSubsystem(exe);
}

async function copyAppFiles() {
  step("Copying ui, sounds and scripts");
  for (const dir of APP_DIRS) fs.cpSync(path.join(ROOT, dir), path.join(APP, dir), { recursive: true });
  fs.mkdirSync(path.join(APP, "scripts"), { recursive: true });
  for (const name of APP_SCRIPTS) fs.copyFileSync(path.join(ROOT, "scripts", name), path.join(APP, "scripts", name));
  for (const name of APP_FILES) fs.copyFileSync(path.join(ROOT, name), path.join(APP, name));
  // WinCleaner.exe contains Node.js, so its license travels with it.
  const nodeLicense = await download(
    `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`,
    path.join(TOOLS, `node-${process.version}-LICENSE.txt`)
  );
  fs.mkdirSync(path.join(APP, "licenses"), { recursive: true });
  fs.copyFileSync(nodeLicense, path.join(APP, "licenses", "Node.js-LICENSE.txt"));
  fs.copyFileSync(await sdkLicense(TOOLS, step), path.join(APP, "licenses", "WebView2-SDK-LICENSE.txt"));
}

async function buildAppWindow() {
  const out = path.join(APP, "window");
  await buildWindow({ root: ROOT, outDir: out, toolsDir: TOOLS, version: VERSION, author: AUTHOR, log: step });
  fs.rmSync(path.join(out, "build-stamp.txt"), { force: true });
}

function buildZip() {
  step(`Zipping ${path.basename(ZIP_PATH)}`);
  execFileSync(TAR, ["-a", "-c", "-f", ZIP_PATH, "-C", DIST, "WinCleaner"], { stdio: "inherit" });
}

async function innoCompiler() {
  if (process.env.ISCC) return process.env.ISCC;
  const dir = path.join(TOOLS, `innosetup-${INNO_VERSION}`);
  const iscc = path.join(dir, "tools", "ISCC.exe");
  if (!fs.existsSync(iscc)) {
    const pkg = await download(INNO_URL, path.join(TOOLS, `innosetup-${INNO_VERSION}.nupkg`));
    fs.mkdirSync(dir, { recursive: true });
    execFileSync(TAR, ["-x", "-f", pkg, "-C", dir], { stdio: "inherit" });
  }
  if (!fs.existsSync(iscc)) throw new Error(`ISCC.exe was not found in ${dir}.`);
  return iscc;
}

async function buildInstaller() {
  const iscc = await innoCompiler();
  const webview2Setup = await download(WEBVIEW2_SETUP_URL, path.join(TOOLS, "MicrosoftEdgeWebview2Setup.exe"));
  step(`Compiling ${path.basename(SETUP_PATH)}`);
  execFileSync(
    iscc,
    [
      "/Qp",
      `/DAppVersion=${VERSION}`,
      `/DAppPublisher=${AUTHOR}`,
      `/DSourceDir=${APP}`,
      `/DOutputDir=${DIST}`,
      `/DWebView2Setup=${webview2Setup}`,
      path.join(__dirname, "installer.iss"),
    ],
    { stdio: "inherit" }
  );
  if (!fs.existsSync(SETUP_PATH)) throw new Error(`The installer was not created at ${SETUP_PATH}.`);
}

function writeChecksums(files) {
  const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const lines = files.map((file) => `${sha256(file)}  ${path.basename(file)}`);
  fs.writeFileSync(path.join(DIST, "SHA256SUMS.txt"), lines.join("\n") + "\n");
}

async function main() {
  checkHost();
  console.log(`Building WinCleaner ${VERSION}`);
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(APP, { recursive: true });

  await buildExe();
  await buildAppWindow();
  await copyAppFiles();
  buildZip();
  await buildInstaller();
  writeChecksums([SETUP_PATH, ZIP_PATH]);
  fs.rmSync(WORK, { recursive: true, force: true });

  console.log(`\nWinCleaner ${VERSION} is in ${DIST}`);
  for (const file of [SETUP_PATH, ZIP_PATH]) console.log(`  ${path.basename(file)}  ${mb(file)}`);
}

main().catch((err) => {
  console.error(`\nThe build stopped: ${err.message}`);
  process.exit(1);
});
