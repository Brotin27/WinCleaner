// Schedule view, sidebar schedule status, header sound switch and the Sounds sheet.

import { api } from "./api.js";
import { ic, nextLabel, parseStamp } from "./format.js";
import { EVENT_META, STYLE_NAMES } from "./sound.js";

const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;
const $ = (id) => document.getElementById(id);

export function createSettings({ S, sound, sheets, notify }) {
  const gsap = window.gsap;
  let saveTimer = 0;
  let selected = "done";

  // ---------------------------------------------------------------- sounds

  function saveSounds() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      api.saveConfig({ sounds: S.config.sounds }).catch((e) => notify(e.message, "err"));
    }, 250);
  }

  // A change made just before the window closes is still saved.
  window.addEventListener("pagehide", () => {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    api.saveConfigOnExit({ sounds: S.config.sounds });
  });

  function updSoundTool() {
    const s = S.config.sounds;
    $("tSoundI").setAttribute("href", s.enabled ? "#i-volume-2" : "#i-volume-x");
    $("tSoundL").textContent = s.enabled ? "Sound on" : "Muted";
    $("tSound").setAttribute("aria-pressed", String(s.enabled));
    $("cSoundsVal").textContent = s.enabled ? `${STYLE_NAMES[s.style]}, ${Math.round(s.volume * 100)}%` : "Off";
    sound.configure(s);
  }

  function setRangeFill() {
    const r = $("sVol");
    r.style.setProperty("--p", `${r.value}%`);
  }

  function dimSounds() {
    const off = !S.config.sounds.enabled;
    for (const id of ["sVolRow", "sStyleRow", "sEvents"]) $(id).classList.toggle("dim", off);
    // Disabled too, so the keyboard cannot change settings that look switched off.
    $("sVol").disabled = off;
    $("sStyle").disabled = off;
    for (const inp of $("sEvents").querySelectorAll("input[data-ev]")) inp.disabled = off;
  }

  async function paintPreview(animate) {
    const e = EVENT_META.find((x) => x.key === selected);
    const style = S.config.sounds.style;
    $("sPvT").textContent = e.name;
    $("sPvS").textContent = STYLE_NAMES[style];
    const d = await sound.durations();
    const sec = d && d[style] && d[style][selected];
    $("sPvD").textContent = sec ? `${Number(sec).toFixed(1)} s` : "";
    if (animate && !RM) {
      gsap.fromTo(["#sPvT", "#sPvS", "#sPvD"], { autoAlpha: 0, y: 6 }, { autoAlpha: 1, y: 0, duration: 0.28, stagger: 0.04, ease: "power2.out" });
    }
  }

  function arcs() {
    if (RM) return;
    const a = document.querySelectorAll("#sPlay .a1, #sPlay .a2");
    gsap.killTweensOf(a);
    gsap
      .timeline()
      .fromTo(a, { scale: 0.55, opacity: 0.2, svgOrigin: "11 12" }, { scale: 1.18, opacity: 1, svgOrigin: "11 12", duration: 0.24, stagger: 0.09, ease: "power2.out" })
      .to(a, { scale: 1, svgOrigin: "11 12", duration: 0.5, stagger: 0.06, ease: "power3.out" });
  }

  function renderSounds() {
    const s = S.config.sounds;
    $("sOn").checked = s.enabled;
    $("sVol").value = String(Math.round(s.volume * 100));
    setRangeFill();
    $("sStyle").value = s.style;
    $("sEvents").innerHTML = EVENT_META.map(
      (e) =>
        `<li class="erow" role="option" tabindex="${e.key === selected ? 0 : -1}" data-e="${e.key}" aria-selected="${e.key === selected}">` +
        `<span class="tile" style="--c:var(${e.color})">${ic(e.icon)}</span>` +
        `<div style="min-width:0"><div class="snd-t">${e.name}</div><div class="snd-s">${e.sub}</div></div>` +
        `<label class="switch"><input type="checkbox" role="switch" data-ev="${e.key}" ${s.events[e.key] ? "checked" : ""} aria-label="${e.name} sound"><span></span></label></li>`
    ).join("");
    dimSounds();
    paintPreview(false);
  }

  function pickEvent(key) {
    if (key === selected) return;
    selected = key;
    for (const row of $("sEvents").children) {
      const on = row.dataset.e === key;
      row.setAttribute("aria-selected", String(on));
      row.tabIndex = on ? 0 : -1;
    }
    paintPreview(true);
  }

  function openSounds() {
    renderSounds();
    sheets.open($("shSounds"));
  }

  $("sEvents").addEventListener("click", (e) => {
    if (e.target.closest(".switch")) return;
    const row = e.target.closest(".erow");
    if (row) pickEvent(row.dataset.e);
  });

  $("sEvents").addEventListener("keydown", (e) => {
    const row = e.target.closest(".erow");
    // Space on the switch itself toggles the switch.
    if (!row || e.target.tagName === "INPUT") return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pickEvent(row.dataset.e);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
      if (next) {
        pickEvent(next.dataset.e);
        next.focus();
      }
    }
  });

  $("sEvents").addEventListener("change", (e) => {
    const inp = e.target.closest("input[data-ev]");
    if (!inp) return;
    S.config.sounds.events[inp.dataset.ev] = inp.checked;
    sound.configure(S.config.sounds);
    saveSounds();
  });

  $("sPlay").addEventListener("click", () => {
    sound.preview(selected);
    arcs();
  });

  $("sStyle").addEventListener("change", (e) => {
    S.config.sounds.style = e.target.value;
    updSoundTool();
    saveSounds();
    paintPreview(true);
    if (S.config.sounds.enabled) {
      sound.preview(selected);
      arcs();
    }
  });

  $("sVol").addEventListener("input", () => {
    setRangeFill();
    S.config.sounds.volume = Number($("sVol").value) / 100;
    sound.setVolume(S.config.sounds.volume);
  });

  $("sVol").addEventListener("change", () => {
    updSoundTool();
    saveSounds();
    if (S.config.sounds.enabled) {
      sound.preview("scan");
      arcs();
    }
  });

  $("sOn").addEventListener("change", (e) => {
    S.config.sounds.enabled = e.target.checked;
    updSoundTool();
    dimSounds();
    saveSounds();
  });

  $("tSound").addEventListener("click", () => {
    S.config.sounds.enabled = !S.config.sounds.enabled;
    updSoundTool();
    saveSounds();
    if (S.config.sounds.enabled) sound.preview("scan");
  });

  // ---------------------------------------------------------------- schedule

  function renderStatus() {
    const t = S.task;
    const dot = $("sbDot");
    if (!t || !t.exists) {
      dot.style.background = "var(--label-tertiary)";
      $("sbTitle").textContent = "Auto-clean off";
      $("sbSub").textContent = "Not scheduled";
      $("sbNext").hidden = true;
      return;
    }
    const full = t.runLevel === "Highest";
    dot.style.background = full ? "var(--green)" : "var(--orange)";
    $("sbTitle").textContent = "Auto-clean active";
    $("sbSub").textContent = full ? "Administrator privileges" : "Standard privileges";
    const ms = parseStamp(t.nextRun);
    $("sbNext").hidden = false;
    $("sbNextVal").textContent = ms ? nextLabel(ms) : "At next sign-in";
  }

  function updScheduleRows() {
    const on = $("cSchedule").checked;
    const type = $("cType").value;
    const timed = on && (type === "daily" || type === "logon_and_daily");
    $("cType").disabled = !on;
    $("cTime").disabled = !timed;
    $("rowType").classList.toggle("off", !on);
    $("rowTime").classList.toggle("off", !timed);
  }

  function renderSchedule() {
    const c = S.config;
    $("cSchedule").checked = c.scheduleEnabled !== false;
    $("cType").value = c.scheduleType || "logon_and_daily";
    $("cTime").value = c.dailyTime || "12:00";
    $("cToast").checked = c.toastEnabled !== false;
    $("schedNote").textContent = S.detect && S.detect.isAdmin
      ? "WinCleaner is running as administrator, so the task is registered with highest privileges."
      : "Administrator approval is needed once to register a highest-privilege task for Windows temp, Prefetch and Windows Update cache.";
    updScheduleRows();
    updSoundTool();
  }

  $("cSchedule").addEventListener("change", updScheduleRows);
  $("cType").addEventListener("change", updScheduleRows);

  $("cToast").addEventListener("change", (e) => {
    const on = e.target.checked;
    S.config.toastEnabled = on;
    api.saveConfig({ toastEnabled: on }).catch((err) => {
      S.config.toastEnabled = !on;
      $("cToast").checked = !on;
      notify(err.message, "err");
    });
  });

  $("bSounds").addEventListener("click", openSounds);

  $("bToast").addEventListener("click", () => {
    api
      .testToast()
      .then(() => notify("Preview toast sent to the corner of the screen", "info"))
      .catch((e) => notify(e.message, "err"));
  });

  $("bApply").addEventListener("click", async () => {
    const btn = $("bApply");
    const label = btn.lastElementChild;
    const time = $("cTime");
    // An empty or partly typed time is never replaced by a default behind the user's back.
    if (!time.disabled && !time.value) {
      time.reportValidity();
      notify("Enter the daily run time", "err");
      time.focus();
      return;
    }
    btn.disabled = true;
    label.textContent = "Applying";
    try {
      const cfg = {
        scheduleEnabled: $("cSchedule").checked,
        scheduleType: $("cType").value,
        dailyTime: time.value || S.config.dailyTime || "12:00",
      };
      const data = await api.saveConfig(cfg, { applySchedule: true, elevate: true });
      // The settings are saved even when the task could not be registered.
      S.config = data.config || { ...S.config, ...cfg };
      const result = data.schedule || {};
      if (result.task) S.task = result.task;
      renderStatus();
      notify(result.message || (result.ok ? "Schedule saved" : "The schedule could not be applied"), result.ok ? "ok" : "err");
      api
        .state()
        .then((st) => {
          S.task = st.task;
          renderStatus();
        })
        .catch(() => {});
    } catch (e) {
      notify(e.message, "err");
      renderSchedule();
    } finally {
      btn.disabled = false;
      label.textContent = "Save and apply schedule";
    }
  });

  return { updSoundTool, renderStatus, renderSchedule, openSounds };
}
