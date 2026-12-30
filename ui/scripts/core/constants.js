import { escapeHtml } from "./format.js";

export const CHEVRON_SVG = `<svg class="chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>`;
export const CHECK_SVG = `<svg class="popover-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>`;
export const BACK_SVG = `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4l-4 4 4 4"/></svg>`;
export const TERMINAL_SVG = `<svg class="perm-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><polyline points="7.5 9.5 10.5 12.5 7.5 15.5"/><line x1="12.5" y1="15.5" x2="16.5" y2="15.5"/></svg>`;
export const PERM_CARD_LOCK_SVG = `<svg class="perm-card-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
export const RETURN_SVG = `<svg class="perm-return-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 3.5v4a2 2 0 0 1-2 2H4"/><path d="M6.5 7L4 9.5 6.5 12"/></svg>`;

export const COPY_ICON_SVG = `<svg class="icon-copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-1.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>`;
export const CHECK_ICON_SVG = `<svg class="icon-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-6.5"/></svg>`;

export function sparkleSvg(suffix) {
  const p = `gm-${escapeHtml(suffix)}`;
  return `<svg class="sparkle-icon" viewBox="0 0 296 298" fill="none" aria-hidden="true"><mask id="${p}-a" width="296" height="298" x="0" y="0" maskUnits="userSpaceOnUse" style="mask-type:alpha"><path fill="#3186FF" d="M141.201 4.886c2.282-6.17 11.042-6.071 13.184.148l5.985 17.37a184.004 184.004 0 0 0 111.257 113.049l19.304 6.997c6.143 2.227 6.156 10.91.02 13.155l-19.35 7.082a184.001 184.001 0 0 0-109.495 109.385l-7.573 20.629c-2.241 6.105-10.869 6.121-13.133.025l-7.908-21.296a184 184 0 0 0-109.02-108.658l-19.698-7.239c-6.102-2.243-6.118-10.867-.025-13.132l20.083-7.467A183.998 183.998 0 0 0 133.291 26.28l7.91-21.394Z"/></mask><g mask="url(#${p}-a)"><g filter="url(#${p}-b)"><ellipse cx="163" cy="149" fill="#3689FF" rx="196" ry="159"/></g><g filter="url(#${p}-c)"><ellipse cx="33.5" cy="142.5" fill="#F6C013" rx="68.5" ry="72.5"/></g><g filter="url(#${p}-d)"><ellipse cx="19.5" cy="148.5" fill="#F6C013" rx="68.5" ry="72.5"/></g><g filter="url(#${p}-e)"><path fill="#FA4340" d="M194 10.5C172 82.5 65.5 134.333 22.5 135L144-66l50 76.5Z"/></g><g filter="url(#${p}-f)"><path fill="#FA4340" d="M190.5-12.5C168.5 59.5 62 111.333 19 112L140.5-89l50 76.5Z"/></g><g filter="url(#${p}-g)"><path fill="#14BB69" d="M194.5 279.5C172.5 207.5 66 155.667 23 155l121.5 201 50-76.5Z"/></g><g filter="url(#${p}-h)"><path fill="#14BB69" d="M196.5 320.5C174.5 248.5 68 196.667 25 196l121.5 201 50-76.5Z"/></g></g><defs><filter id="${p}-b" width="464" height="390" x="-69" y="-46" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="18"/></filter><filter id="${p}-c" width="265" height="273" x="-99" y="6" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="32"/></filter><filter id="${p}-d" width="265" height="273" x="-113" y="12" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="32"/></filter><filter id="${p}-e" width="299.5" height="329" x="-41.5" y="-130" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="32"/></filter><filter id="${p}-f" width="299.5" height="329" x="-45" y="-153" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="32"/></filter><filter id="${p}-g" width="299.5" height="329" x="-41" y="91" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="32"/></filter><filter id="${p}-h" width="299.5" height="329" x="-39" y="132" color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse"><feFlood flood-opacity="0" result="BackgroundImageFix"/><feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape"/><feGaussianBlur stdDeviation="32"/></filter></defs></svg>`;
}

export const GEMINI_MODELS = [
  { id: "gemini-neon", name: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
  { id: "gemini-carbon", name: "Gemini Carbon", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { id: "gemini-helium", name: "Gemini Helium", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
  { id: "gemini-hydrogen", name: "Gemini Hydrogen", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
];

export function formatEffort(e) {
  if (!e) return "Medium";
  if (e.toLowerCase() === "xhigh") return "Extra High";
  return e.charAt(0).toUpperCase() + e.slice(1).toLowerCase();
}

const LOCK_ICON_SVG = `<svg class="perm-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
const EDIT_ICON_SVG = `<svg class="perm-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
const SHIELD_ICON_SVG = `<svg class="perm-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z"/></svg>`;
const SHIELD_ALERT_SVG = `<svg class="perm-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z"/><path d="M12 8v4"/><path d="M12 15.5h.01"/></svg>`;
const LOCK_SM_SVG = `<svg class="perm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`;
const EDIT_SM_SVG = `<svg class="perm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
const SHIELD_SM_SVG = `<svg class="perm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z"/></svg>`;
const SHIELD_ALERT_SM_SVG = `<svg class="perm-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z"/><path d="M12 8v4"/><path d="M12 15.5h.01"/></svg>`;

export const PERMISSION_MODES = [
  {
    mode: "default",
    label: "Request Review",
    desc: "Run commands in sandbox; ask before sensitive operations.",
    icon: LOCK_ICON_SVG,
    smIcon: LOCK_SM_SVG,
  },
  {
    mode: "accept-edits",
    label: "Accept Edits",
    desc: "Auto-approve workspace edits; ask before terminal commands.",
    icon: EDIT_ICON_SVG,
    smIcon: EDIT_SM_SVG,
  },
  {
    mode: "auto",
    label: "Auto",
    desc: "Automatically decide if commands run.",
    icon: SHIELD_ICON_SVG,
    smIcon: SHIELD_SM_SVG,
  },
  {
    mode: "always-proceed",
    label: "Turbo",
    desc: "Run all commands without restrictions.",
    icon: SHIELD_ALERT_SVG,
    smIcon: SHIELD_ALERT_SM_SVG,
  },
];

export function findPermMeta(mode) {
  return (
    PERMISSION_MODES.find((p) => p.mode === mode) ||
    PERMISSION_MODES.find((p) => p.mode === "auto") ||
    PERMISSION_MODES[0]
  );
}

export function findModelMeta(rawModel) {
  const norm = String(rawModel || "").toLowerCase();
  return GEMINI_MODELS.find((m) => norm.includes(m.id.replace("gemini-", ""))) || GEMINI_MODELS[2];
}

export const CONTEXT_USAGE_WARN_PCT = 75;
export const CONTEXT_USAGE_HIGH_PCT = 90;
export const MAIN_MESSAGE_RETRY_DELAY_MS = 15000;
export const POLL_ERROR_THRESHOLD = 3;
export const POLL_ERROR_MAX_LENGTH = 120;
export const POLL_ACTIVE_DELAY_MS = 400;
export const POLL_IDLE_DELAY_MS = 1500;
export const POLL_RETRY_BASE_DELAY_MS = 1000;
export const POLL_RETRY_MAX_DELAY_MS = 30000;
export const POLL_IMMEDIATE_RETRY_COOLDOWN_MS = 5000;
