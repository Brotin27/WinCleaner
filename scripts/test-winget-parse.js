// Checks the winget output parser and the exit code mapping of lib/winget.js.
// Run: npm run test:winget
"use strict";

const assert = require("assert");
const { parseUpgradeOutput, describeExit, installerCodeFrom, sourceWarnings, cleanLine, textWidth } = require("../lib/winget.js");

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push([true, name]);
  } catch (e) {
    results.push([false, name, e]);
  }
}

/** An ASCII table as winget draws it: columns padded to their width, one space between them. */
function table(widths, header, rows) {
  const line = (cells) => cells.map((c, i) => (i < cells.length - 1 ? c.padEnd(widths[i]) : c)).join(" ");
  const out = [line(header), "-".repeat(widths.reduce((a, b) => a + b + 1, 0))];
  for (const r of rows) out.push(line(r));
  return out.join("\r\n");
}

const byId = (list) => Object.fromEntries(list.map((p) => [p.id, p]));

test("English output with two tables and footer lines", () => {
  const text = [
    table(
      [28, 27, 14, 14],
      ["Name", "Id", "Version", "Available", "Source"],
      [
        ["Google Chrome", "Google.Chrome", "131.0.6778.86", "131.0.6778.109", "winget"],
        ["Microsoft Visual Studio Code", "Microsoft.VisualStudioCode", "1.95.3", "1.96.0", "winget"],
        ["Notepad++ (64-bit x64)", "Notepad++.Notepad++", "8.7.1", "8.7.4", "winget"],
      ]
    ),
    "3 upgrades available.",
    "",
    "The following packages have an upgrade available, but require explicit targeting for upgrade:",
    table([8, 15, 8, 9], ["Name", "Id", "Version", "Available", "Source"], [["Discord", "Discord.Discord", "1.0.9013", "1.0.9015", "winget"]]),
    "1 upgrades available.",
    "",
  ].join("\r\n");
  const { packages, tables } = parseUpgradeOutput(text);
  assert.strictEqual(tables, 2);
  assert.strictEqual(packages.length, 4);
  const p = byId(packages);
  assert.deepStrictEqual(
    [p["Google.Chrome"].name, p["Google.Chrome"].installed, p["Google.Chrome"].available, p["Google.Chrome"].source],
    ["Google Chrome", "131.0.6778.86", "131.0.6778.109", "winget"]
  );
  assert.strictEqual(p["Google.Chrome"].key, "winget:Google.Chrome");
  assert.strictEqual(p["Microsoft.VisualStudioCode"].name, "Microsoft Visual Studio Code");
  assert.strictEqual(p["Notepad++.Notepad++"].name, "Notepad++ (64-bit x64)");
  assert.strictEqual(p["Google.Chrome"].explicit, false);
  assert.strictEqual(p["Discord.Discord"].explicit, true);
});

test("Unknown and < 1.2.3 versions", () => {
  const text = table(
    [10, 10, 9, 9],
    ["Name", "Id", "Version", "Available", "Source"],
    [
      ["Foo App", "Foo.App", "Unknown", "2.0.0", "winget"],
      ["Bar Tool", "Bar.Tool", "< 1.2.3", "1.2.5", "winget"],
    ]
  );
  const p = byId(parseUpgradeOutput(text).packages);
  assert.strictEqual(p["Foo.App"].installed, "Unknown");
  assert.strictEqual(p["Foo.App"].unknownVersion, true);
  assert.strictEqual(p["Bar.Tool"].installed, "< 1.2.3");
  assert.strictEqual(p["Bar.Tool"].unknownVersion, false);
  assert.strictEqual(p["Bar.Tool"].available, "1.2.5");
});

test("A truncated id ending in …", () => {
  const text = table(
    [26, 36, 10, 10],
    ["Name", "Id", "Version", "Available", "Source"],
    [["Visual Studio Community 2022", "Microsoft.VisualStudio.2022.Commun…", "17.11.5", "17.12.3", "winget"]].map((r) => [r[0].slice(0, 25) + "…", ...r.slice(1)])
  );
  const [pkg] = parseUpgradeOutput(text).packages;
  assert.strictEqual(pkg.id, "Microsoft.VisualStudio.2022.Commun…");
  assert.strictEqual(pkg.truncated, true);
  assert.strictEqual(pkg.name, "Visual Studio Community 2…");
});

test("CJK names are aligned by display width", () => {
  const header = "Name".padEnd(13) + "Id".padEnd(18) + "Version".padEnd(9) + "Available".padEnd(11) + "Source";
  const rows = [
    // 微信 is 4 columns wide, so 9 spaces fill its 13-column cell.
    "微信" + " ".repeat(9) + "Tencent.WeChat".padEnd(18) + "3.9.10".padEnd(9) + "3.9.12".padEnd(11) + "winget",
    "7-Zip".padEnd(13) + "7zip.7zip".padEnd(18) + "24.07".padEnd(9) + "24.08".padEnd(11) + "winget",
  ];
  const text = [header, "-".repeat(60), ...rows].join("\n");
  const p = byId(parseUpgradeOutput(text).packages);
  assert.strictEqual(p["Tencent.WeChat"].name, "微信");
  assert.strictEqual(p["Tencent.WeChat"].installed, "3.9.10");
  assert.strictEqual(p["7zip.7zip"].available, "24.08");
});

test("Korean headers and the version 알 수 없음", () => {
  const header = "이름" + " ".repeat(10) + "ID".padEnd(19) + "버전" + " ".repeat(8) + "사용 가능" + " " + "원본";
  const row = "카카오톡" + " ".repeat(6) + "Kakao.KakaoTalk".padEnd(19) + "알 수 없음" + "  " + "4.2.1".padEnd(10) + "winget";
  const text = [header, "-".repeat(58), row, "1 업그레이드를 사용할 수 있습니다."].join("\n");
  const { packages } = parseUpgradeOutput(text);
  assert.strictEqual(packages.length, 1);
  assert.strictEqual(packages[0].name, "카카오톡");
  assert.strictEqual(packages[0].id, "Kakao.KakaoTalk");
  assert.strictEqual(packages[0].installed, "알 수 없음");
  assert.strictEqual(packages[0].unknownVersion, true);
  assert.strictEqual(packages[0].available, "4.2.1");
});

test("Spinner redraws and ANSI codes before the table", () => {
  const body = table([14, 14, 8, 9], ["Name", "Id", "Version", "Available", "Source"], [["Zoom Workplace", "Zoom.Zoom", "6.2.5", "6.3.0", "winget"]]);
  const text = "   -\r   \\\r   |\r   /\r\x1b[2K\x1b[0m" + body.replace("Zoom Workplace", "\x1b[96mZoom Workplace\x1b[0m") + "\r\n1 upgrades available.\r\n";
  const { packages } = parseUpgradeOutput(text);
  assert.strictEqual(packages.length, 1);
  assert.strictEqual(packages[0].name, "Zoom Workplace");
  assert.strictEqual(packages[0].id, "Zoom.Zoom");
  assert.strictEqual(cleanLine("  ██████▒▒▒▒  45%\r  ██████████  100%\r\n"), "  ██████████  100%");
});

test("Emoji are counted two columns wide, as winget pads them", () => {
  const header = "Name".padEnd(14) + "Id".padEnd(13) + "Version".padEnd(8) + "Available".padEnd(10) + "Source";
  // ✨ and 🚀 each take two columns, so each row is one space shorter than its letters suggest.
  const rows = [
    "Sparkle✨ App" + " ".repeat(1) + "Sparkle.App".padEnd(13) + "1.0".padEnd(8) + "1.1".padEnd(10) + "winget",
    "Rocket 🚀" + " ".repeat(5) + "Rocket.App".padEnd(13) + "2.0".padEnd(8) + "2.1".padEnd(10) + "winget",
  ];
  const text = [header, "-".repeat(51), ...rows].join("\n");
  const p = byId(parseUpgradeOutput(text).packages);
  assert.deepStrictEqual([p["Sparkle.App"].name, p["Sparkle.App"].installed, p["Sparkle.App"].available], ["Sparkle✨ App", "1.0", "1.1"]);
  assert.deepStrictEqual([p["Rocket.App"].name, p["Rocket.App"].installed, p["Rocket.App"].available], ["Rocket 🚀", "2.0", "2.1"]);
  assert.strictEqual(textWidth("Rocket 🚀"), 9);
});

test("A row drawn one column off is read from its end", () => {
  const header = "Name".padEnd(14) + "Id".padEnd(13) + "Version".padEnd(8) + "Available".padEnd(10) + "Source";
  // Drawn as if Ω took two columns, as East Asian consoles draw ambiguous letters.
  const row = "Ω Meter" + " ".repeat(6) + "Omega.Meter".padEnd(13) + "1.0".padEnd(8) + "1.1".padEnd(10) + "winget";
  const text = [header, "-".repeat(51), row].join("\n");
  const [pkg] = parseUpgradeOutput(text).packages;
  assert.strictEqual(pkg.id, "Omega.Meter");
  assert.strictEqual(pkg.name, "Ω Meter");
  assert.strictEqual(pkg.installed, "1.0");
});

test("No installed package found gives no packages", () => {
  const { packages, tables } = parseUpgradeOutput("No installed package found matching input criteria.\r\n");
  assert.strictEqual(tables, 0);
  assert.strictEqual(packages.length, 0);
});

test("A failed Microsoft Store search becomes a warning", () => {
  assert.deepStrictEqual(sourceWarnings("Failed when searching source; results will not be included: msstore\r\n"), ["Microsoft Store results are missing."]);
  assert.deepStrictEqual(sourceWarnings("The `msstore` source requires that you view the following agreements before using.\r\n"), []);
});

test("Exit codes map to results and reasons", () => {
  assert.strictEqual(describeExit(0).result, "updated");
  const reboot = describeExit(0x8a150109);
  assert.deepStrictEqual([reboot.result, reboot.restart, reboot.hex], ["updated", true, "8A150109"]);
  assert.strictEqual(describeExit(0x8a15002b).result, "notApplicable");
  const inUse = describeExit(0x8a150101, [], "Zoom");
  assert.deepStrictEqual([inUse.result, inUse.message], ["failed", "Close Zoom and try again."]);
  // A negative 32-bit exit code is the same HRESULT.
  assert.strictEqual(describeExit(0x8a150101 | 0, [], "Zoom").message, "Close Zoom and try again.");
  assert.strictEqual(describeExit(0x800704c7).result, "cancelled");
  assert.strictEqual(describeExit(0x8a1500ff).message, "winget error 0x8A1500FF.");
  assert.strictEqual(installerCodeFrom(["Installer failed with exit code: 1603"]), 1603);
  const msi = describeExit(0x8a150006, ["Starting package install...", "Installer failed with exit code: 1603"]);
  assert.deepStrictEqual([msi.result, msi.message, msi.installerCode], ["failed", "The installer failed (exit code 1603).", 1603]);
  assert.strictEqual(describeExit(0x8a150006, ["Installer failed with exit code: 1223"]).result, "cancelled");
});

let failed = 0;
for (const [ok, name, err] of results) {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) {
    failed++;
    console.log(`     ${String(err && err.message).split("\n").join("\n     ")}`);
  }
}
console.log(`\n${results.length - failed} of ${results.length} passed`);
process.exit(failed ? 1 : 0);
