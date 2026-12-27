// A small action menu under its button. Up, Down, Home and End move between the items; Escape,
// Tab, a pick or a click outside closes it and gives focus back to the button.

import { esc } from "./format.js";

const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;

let open = null;

function items() {
  return open ? [...open.host.querySelectorAll(".menu-i:not([disabled])")] : [];
}

function focusAt(i) {
  const list = items();
  if (!list.length) return;
  list[(i + list.length) % list.length].focus();
}

/** The button of the open menu, or null. */
export const menuAnchor = () => (open ? open.anchor : null);

export function closeMenu(refocus = true) {
  if (!open) return;
  const { host, anchor, onClose } = open;
  open = null;
  host.hidden = true;
  host.innerHTML = "";
  if (window.gsap) window.gsap.killTweensOf(host);
  anchor.setAttribute("aria-expanded", "false");
  document.removeEventListener("pointerdown", onOutside, true);
  document.removeEventListener("keydown", onKey, true);
  if (refocus && document.contains(anchor)) anchor.focus();
  if (onClose) onClose();
}

function onOutside(e) {
  if (open && !open.host.contains(e.target) && !open.anchor.contains(e.target)) closeMenu(false);
}

// On the document, so the keys work whether the menu or its button has focus.
function onKey(e) {
  if (!open) return;
  const list = items();
  const i = list.indexOf(document.activeElement);
  if (e.key === "ArrowDown") focusAt(i + 1);
  else if (e.key === "ArrowUp") focusAt(i < 0 ? -1 : i - 1);
  else if (e.key === "Home") focusAt(0);
  else if (e.key === "End") focusAt(-1);
  else if (e.key === "Escape" || e.key === "Tab") closeMenu(true);
  else return;
  e.preventDefault();
  e.stopPropagation();
}

/**
 * entries: { label, action, danger, disabled } or "sep". onPick(action) runs after the menu
 * closed. The menu opens below the button, right-aligned, or above it when there is no room.
 */
export function openMenu(anchor, entries, { label = "", onPick = () => {}, onClose = null } = {}) {
  const same = open && open.anchor === anchor;
  closeMenu(false);
  if (same) return;
  const host = document.getElementById("ucMenu");
  const box = document.getElementById("app");
  host.innerHTML = entries
    .map((it, i) =>
      it === "sep"
        ? '<div class="menu-sep" role="separator"></div>'
        : `<button class="menu-i${it.danger ? " danger" : ""}" type="button" role="menuitem" tabindex="-1" data-i="${i}"${it.disabled ? " disabled" : ""}>${esc(it.label)}</button>`
    )
    .join("");
  host.setAttribute("aria-label", label);
  host.hidden = false;
  const a = anchor.getBoundingClientRect();
  const r = box.getBoundingClientRect();
  const w = host.offsetWidth;
  const h = host.offsetHeight;
  const left = Math.max(8, Math.min(a.right - r.left - w, r.width - w - 8));
  let top = a.bottom - r.top + 4;
  if (top + h > r.height - 8) top = Math.max(8, a.top - r.top - h - 4);
  host.style.left = `${left}px`;
  host.style.top = `${top}px`;
  host.dataset.up = String(top < a.top - r.top);
  anchor.setAttribute("aria-expanded", "true");
  open = { host, anchor, entries, onPick, onClose };
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  // Opacity only, so the items can take focus while the menu fades in.
  if (window.gsap && !RM) {
    const up = host.dataset.up === "true";
    window.gsap.fromTo(
      host,
      { opacity: 0, scale: 0.96, y: up ? 4 : -4 },
      { opacity: 1, scale: 1, y: 0, duration: 0.16, ease: "power2.out", transformOrigin: up ? "100% 100%" : "100% 0%", clearProps: "transform,opacity" }
    );
  }
  focusAt(0);
}

function pick(btn) {
  if (!open || !btn || btn.disabled) return;
  const entry = open.entries[Number(btn.dataset.i)];
  const cb = open.onPick;
  closeMenu(true);
  if (entry && cb) cb(entry.action);
}

const host = document.getElementById("ucMenu");
if (host) {
  host.addEventListener("click", (e) => pick(e.target.closest(".menu-i")));
  window.addEventListener("resize", () => closeMenu(false));
}
