// Animated location glyph in the detail header (GSAP).

import { GLYPHS } from "./targets.js";
import { esc } from "./format.js";

const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createGlyph(host) {
  const gsap = window.gsap;
  let kind = null;
  let current = "";
  let loop = null;
  let lastDrop = 0;

  function squash(svg) {
    if (RM) return;
    gsap
      .timeline()
      .to(svg, { scaleX: 1.22, scaleY: 0.76, duration: 0.12, ease: "power2.in", transformOrigin: "50% 100%" })
      .to(svg, { scaleX: 0.9, scaleY: 1.14, duration: 0.14, ease: "power2.out" })
      .to(svg, { scaleX: 1, scaleY: 1, duration: 0.6, ease: "elastic.out(1,.45)" });
  }

  return {
    mount(glyphKind, color) {
      if (loop) loop.kill();
      loop = null;
      kind = glyphKind;
      current = "";
      host.innerHTML = GLYPHS[glyphKind];
      host.style.color = `var(${color})`;
    },

    /** An app location: the app's own icon inside the ring, which carries the progress. */
    mountApp(src) {
      if (loop) loop.kill();
      loop = null;
      kind = "app";
      current = "";
      host.style.color = "";
      host.innerHTML = src
        ? `<img class="gl-app" src="${esc(src)}" alt="" width="32" height="32" decoding="async" data-fallback="gl-app fb">`
        : '<span class="gl-app fb" aria-hidden="true"><svg class="i"><use href="#i-app-window"/></svg></span>';
    },

    /** state: "act" while the location is processed, "done" when finished, "idle" otherwise. */
    set(state, animate) {
      if (state === current) return;
      current = state;
      const svg = host.querySelector("svg");
      // An app's own icon is an image, which has no svg to animate but still squashes.
      if (!svg && kind !== "app") return;
      if (loop) loop.kill();
      loop = null;
      const a = animate && !RM;
      const d = (s) => (a ? s : 0);

      if (kind === "app") {
        if (a && state === "done" && host.firstElementChild) squash(host.firstElementChild);
      } else if (kind === "trash") {
        const lid = svg.querySelector(".g-lid");
        if (state === "act") {
          gsap.to(lid, { rotation: -30, svgOrigin: "3 6", duration: d(0.4), ease: "power2.out" });
        } else {
          gsap.to(lid, { rotation: 0, svgOrigin: "3 6", duration: d(0.26), ease: "power2.in" });
          if (a && state === "done") gsap.delayedCall(0.2, () => squash(svg));
        }
      } else if (kind === "folder") {
        const open = svg.querySelector(".g-o");
        const closed = svg.querySelector(".g-c");
        if (state === "act") {
          gsap.set(open, { opacity: 1 });
          gsap.set(closed, { opacity: 0 });
        } else {
          gsap.to(open, { opacity: 0, duration: d(0.15) });
          gsap.to(closed, { opacity: 1, duration: d(0.15) });
          if (a && state === "done") squash(svg);
        }
      } else if (kind === "globe") {
        const meridian = svg.querySelector(".g-m");
        if (state === "act" && !RM) {
          loop = gsap.fromTo(meridian, { scaleX: 1 }, { scaleX: -1, svgOrigin: "12 12", duration: 0.7, ease: "sine.inOut", repeat: -1, yoyo: true });
        } else {
          gsap.to(meridian, { scaleX: 1, svgOrigin: "12 12", duration: d(0.3) });
          if (a && state === "done") squash(svg);
        }
      } else if (kind === "package") {
        if (state === "act" && !RM) {
          loop = gsap.to(svg, { y: -2, duration: 0.45, ease: "sine.inOut", repeat: -1, yoyo: true });
        } else {
          gsap.to(svg, { y: 0, duration: d(0.2) });
          if (a && state === "done") squash(svg);
        }
      }
    },

    /** A file dropping into the Recycle Bin glyph. */
    drop() {
      if (kind !== "trash" || RM) return;
      const now = performance.now();
      if (now - lastDrop < 180) return;
      lastDrop = now;
      const group = host.querySelector(".g-drop");
      if (!group) return;
      const x = 8.5 + Math.random() * 5;
      const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      rect.setAttribute("x", String(x));
      rect.setAttribute("y", "-7");
      rect.setAttribute("width", "3.4");
      rect.setAttribute("height", "4.2");
      rect.setAttribute("rx", ".8");
      rect.setAttribute("fill", "currentColor");
      rect.setAttribute("stroke", "none");
      group.appendChild(rect);
      gsap.fromTo(
        rect,
        { y: 0, opacity: 1, rotation: (Math.random() - 0.5) * 50, svgOrigin: `${x + 1.7} -5` },
        { y: 20, opacity: 0, rotation: 0, duration: 0.6, ease: "power2.in", onComplete: () => rect.remove() }
      );
    },
  };
}
