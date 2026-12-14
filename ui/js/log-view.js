// Virtualised record list: only the rows in view are in the DOM, so logs with tens of
// thousands of records scroll smoothly.

const ROW = 36;
const OVERSCAN = 8;
const RM = matchMedia("(prefers-reduced-motion: reduce)").matches;

export function createLogView(body, empty, { rowHTML, onOpen, onScrollState }) {
  const pad = document.createElement("div");
  pad.className = "vl";
  const win = document.createElement("div");
  win.className = "vl-win";
  pad.appendChild(win);
  body.appendChild(pad);
  // Keeps keyboard focus inside the log when the focused row scrolls out and is removed.
  if (!body.hasAttribute("tabindex")) body.tabIndex = -1;

  let items = [];
  let start = -1;
  let end = -1;
  let painted = -1;
  let programmatic = false;
  let frame = 0;

  function paint(force) {
    const h = body.clientHeight || 360;
    const top = body.scrollTop;
    const s = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
    const e = Math.min(items.length, Math.ceil((top + h) / ROW) + OVERSCAN);
    if (!force && s === start && e === end && painted === items.length) return;
    start = s;
    end = e;
    painted = items.length;
    const active = document.activeElement;
    const focused = active && win.contains(active) && active.dataset.i !== undefined ? Number(active.dataset.i) : -1;
    win.style.transform = `translateY(${s * ROW}px)`;
    let html = "";
    for (let i = s; i < e; i++) html += rowHTML(items[i], i, items.length);
    win.innerHTML = html;
    if (focused >= 0) {
      const row = win.querySelector(`[data-i="${focused}"]`);
      (row || body).focus({ preventScroll: true });
    }
  }

  function atBottom() {
    return body.scrollTop + body.clientHeight >= body.scrollHeight - 6;
  }

  function scrollTo(y) {
    programmatic = true;
    body.scrollTop = y;
    requestAnimationFrame(() => {
      programmatic = false;
    });
  }

  function focusIndex(i) {
    const top = i * ROW;
    if (top < body.scrollTop) scrollTo(top);
    else if (top + ROW > body.scrollTop + body.clientHeight) scrollTo(top + ROW - body.clientHeight);
    paint(true);
    const row = win.querySelector(`[data-i="${i}"]`);
    if (row) row.focus({ preventScroll: true });
  }

  body.addEventListener("scroll", () => {
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint(false);
      });
    }
    if (!programmatic && onScrollState) onScrollState(atBottom());
  });

  // The window can be resized; fill the new height instead of leaving blank rows.
  new ResizeObserver(() => paint(false)).observe(body);

  const openFrom = (target) => {
    const row = target.closest(".dr");
    if (row) onOpen(items[Number(row.dataset.i)]);
  };
  win.addEventListener("click", (e) => openFrom(e.target));
  win.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openFrom(e.target);
      return;
    }
    const row = e.target.closest(".dr");
    if (!row) return;
    let i = Number(row.dataset.i);
    if (e.key === "ArrowDown") i++;
    else if (e.key === "ArrowUp") i--;
    else if (e.key === "Home") i = 0;
    else if (e.key === "End") i = items.length - 1;
    else return;
    e.preventDefault();
    if (i >= 0 && i < items.length) focusIndex(i);
  });

  return {
    get items() {
      return items;
    },
    /** Replaces the list. position: "top", "bottom" or "keep". */
    set(list, { emptyText = "", position = "keep" } = {}) {
      items = list;
      pad.style.height = `${items.length * ROW}px`;
      empty.textContent = emptyText;
      empty.hidden = items.length > 0 || !emptyText;
      if (position === "top") scrollTo(0);
      else if (position === "bottom") scrollTo(body.scrollHeight);
      paint(true);
    },
    /** The current list array has grown in place. */
    grew({ follow, animate }) {
      const before = painted;
      pad.style.height = `${items.length * ROW}px`;
      if (items.length) empty.hidden = true;
      if (follow) scrollTo(body.scrollHeight);
      paint(true);
      const added = items.length - before;
      if (follow && animate && !RM && added > 0 && added <= 6 && window.gsap) {
        const rows = [...win.children].filter((el) => Number(el.dataset.i) >= before);
        if (rows.length) {
          window.gsap.fromTo(rows, { autoAlpha: 0, y: 8 }, { autoAlpha: 1, y: 0, duration: 0.24, stagger: 0.02, ease: "power2.out" });
        }
      }
    },
    repaint() {
      paint(true);
    },
    toBottom() {
      scrollTo(body.scrollHeight);
      paint(true);
    },
  };
}
