// Cleanup locations: display names, list icons, detail glyphs and status copy.

export const ORDER = ["userTemp", "windowsTemp", "prefetch", "recycleBin", "browserCache", "windowsUpdate"];

export const TARGETS = {
  userTemp: { name: "User temp", icon: "folder", glyph: "folder", color: "--blue" },
  windowsTemp: { name: "Windows temp", icon: "folder-cog", glyph: "folder", color: "--cyan" },
  prefetch: { name: "Prefetch", icon: "folder-clock", glyph: "folder", color: "--indigo" },
  recycleBin: { name: "Recycle Bin", icon: "trash-2", glyph: "trash", color: "--purple" },
  browserCache: { name: "Browser cache", icon: "globe", glyph: "globe", color: "--mint" },
  windowsUpdate: { name: "Windows Update cache", icon: "package", glyph: "package", color: "--brown" },
};

export const REASON_TEXT = {
  admin: "Requires admin",
  denied: "Access denied",
  noBrowser: "No supported browser found",
  confirm: "Not confirmed",
  notInstalled: "App not found",
  noFolders: "No cleanup folders",
  noCategories: "No categories selected",
  noData: "No app data",
};

export const BROWSER_SHORT = { edge: "Edge", chrome: "Chrome", firefox: "Firefox" };

/** Record results: label, icon and colour class. */
export const RESULTS = {
  found: { label: "Found", icon: "file", cls: "r-found", color: "--blue", detail: "Found during the scan" },
  deleted: { label: "Deleted", icon: "check", cls: "r-del", color: "--green", detail: "Deleted" },
  in_use: {
    label: "In use",
    icon: "circle-pause",
    cls: "r-use",
    color: "--orange",
    detail: "Left in place because another program is using it",
  },
  denied: {
    label: "Denied",
    icon: "shield-x",
    cls: "r-den",
    color: "--red",
    detail: "Left in place because Windows denied access",
  },
  failed: { label: "Failed", icon: "circle-alert", cls: "r-den", color: "--red", detail: "Could not be deleted" },
  missing: {
    label: "Already gone",
    icon: "file-question",
    cls: "r-gone",
    color: "--brown",
    detail: "Removed by another program before WinCleaner reached it",
  },
};

export const FILTERS = {
  scan: [
    ["all", "All results"],
    ["found", "Found"],
    ["denied", "Denied"],
    ["failed", "Failed"],
  ],
  clean: [
    ["all", "All results"],
    ["deleted", "Deleted"],
    ["in_use", "In use"],
    ["denied", "Denied"],
    ["failed", "Failed"],
    ["missing", "Already gone"],
  ],
};

const SVG_OPEN =
  '<svg class="gl" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

export const GLYPHS = {
  folder:
    SVG_OPEN +
    '<path class="g-c" d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>' +
    '<path class="g-o" opacity="0" d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
  trash:
    SVG_OPEN +
    '<g class="g-drop"></g><g class="g-lid"><path d="M3 6h18"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></g>' +
    '<path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>',
  globe:
    SVG_OPEN +
    '<circle cx="12" cy="12" r="10"/><path class="g-m" d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>',
  package:
    SVG_OPEN +
    '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/>' +
    '<path d="M12 22V12"/><path d="m3.3 7 7.703 4.734a2 2 0 0 0 1.994 0L20.7 7"/><path d="m7.5 4.27 9 5.15"/></svg>',
};
