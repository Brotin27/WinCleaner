// Modal sheets: one at a time, focus kept inside, Escape and scrim click to dismiss.

const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createSheets(scrim) {
  const gsap = window.gsap;
  let current = null;
  let opener = null;
  let onClose = null;

  const focusables = (el) =>
    [...el.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]')].filter(
      (x) => x.offsetParent !== null
    );

  // Everything behind the sheet is inert while it is open, for the keyboard and screen readers.
  const setBackground = (inert) => {
    for (const el of scrim.parentElement.children) if (el !== scrim) el.inert = inert;
  };

  function finish(sheet) {
    gsap.killTweensOf(sheet);
    sheet.hidden = true;
    gsap.set(sheet, { clearProps: "opacity,visibility,transform" });
    if (!current) {
      gsap.killTweensOf(scrim);
      scrim.hidden = true;
      gsap.set(scrim, { clearProps: "opacity,visibility" });
    }
  }

  function close(result, instant = false) {
    if (!current) return;
    const sheet = current;
    const cb = onClose;
    current = null;
    onClose = null;
    if (instant || RM) {
      finish(sheet);
    } else {
      gsap.to(scrim, { opacity: 0, duration: 0.18 });
      gsap.to(sheet, { y: 16, scale: 0.98, opacity: 0, duration: 0.18, ease: "power2.in", onComplete: () => finish(sheet) });
    }
    setBackground(false);
    if (opener && document.contains(opener)) opener.focus();
    if (cb) cb(result);
  }

  function open(sheet, { onClose: cb = null, initial = null } = {}) {
    if (current) close(null, true);
    opener = document.activeElement;
    onClose = cb;
    current = sheet;
    setBackground(true);
    gsap.killTweensOf([scrim, sheet]);
    scrim.hidden = false;
    sheet.hidden = false;
    // Opacity only, so the sheet stays focusable while it fades in.
    gsap.set([scrim, sheet], { visibility: "visible" });
    if (!RM) {
      gsap.fromTo(scrim, { opacity: 0 }, { opacity: 1, duration: 0.2 });
      gsap.fromTo(sheet, { y: 26, scale: 0.97, opacity: 0 }, { y: 0, scale: 1, opacity: 1, duration: 0.45, ease: "power3.out" });
    } else {
      gsap.set([scrim, sheet], { opacity: 1 });
    }
    const target = initial || focusables(sheet)[0];
    if (target) target.focus();
  }

  scrim.addEventListener("click", (e) => {
    if (e.target === scrim) close("cancel");
    else if (e.target.closest("[data-close]")) close("done");
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (!current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close("cancel");
        return;
      }
      if (e.key === "Tab") {
        const f = focusables(current);
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (!current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    },
    true
  );

  return {
    open,
    close,
    get current() {
      return current;
    },
  };
}
