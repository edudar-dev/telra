const els = {
  topbar: document.getElementById("topbar"),
  switcher: document.getElementById("switcher"),
  switchConvBtn: document.getElementById("switchConvBtn"),
  configBar: document.getElementById("configBar"),
  modelPopover: document.getElementById("modelPopover"),
  modelPickerBtn: document.getElementById("modelPickerBtn"),
  modelPickerLabel: document.getElementById("modelPickerLabel"),
  permPopover: document.getElementById("permPopover"),
  permPickerBtn: document.getElementById("permPickerBtn"),
  permPickerLabel: document.getElementById("permPickerLabel"),
  warningsBar: document.getElementById("warningsBar"),
  warningsText: document.getElementById("warningsText"),
  autoAttachDismissBtn: document.getElementById("autoAttachDismissBtn"),
  stream: document.getElementById("stream"),
  composerWrap: document.getElementById("composerWrap"),
  mentionPopover: document.getElementById("mentionPopover"),
  promptInput: document.getElementById("promptInput"),
  steerBtn: document.getElementById("steerBtn"),
  interruptBtn: document.getElementById("interruptBtn"),
  contextUsage: document.getElementById("contextUsage"),
  contextUsageFill: document.getElementById("contextUsageFill"),
  contextPopover: document.getElementById("contextPopover"),
  toast: document.getElementById("toast"),
  announcer: document.getElementById("announcer"),
  errorNotice: document.getElementById("errorNotice"),
  errorNoticeText: document.getElementById("errorNoticeText"),
  errorDismissBtn: document.getElementById("errorDismissBtn"),
  aboutBtn: document.getElementById("aboutBtn"),
  aboutDialog: document.getElementById("aboutDialog"),
  aboutVersionPill: document.getElementById("aboutVersionPill"),
  aboutMismatchAlert: document.getElementById("aboutMismatchAlert"),
  aboutVersionValue: document.getElementById("aboutVersionValue"),
  aboutBuildIdValue: document.getElementById("aboutBuildIdValue"),
  aboutBuildDateValue: document.getElementById("aboutBuildDateValue"),
  aboutConnectionBadge: document.getElementById("aboutConnectionBadge"),
  aboutServerVersionValue: document.getElementById("aboutServerVersionValue"),
  aboutServerVersionBadge: document.getElementById("aboutServerVersionBadge"),
  aboutDaemonBadge: document.getElementById("aboutDaemonBadge"),
  aboutDaemonStartedValue: document.getElementById("aboutDaemonStartedValue"),
  aboutLastPollValue: document.getElementById("aboutLastPollValue"),
  aboutPollErrorsBadge: document.getElementById("aboutPollErrorsBadge"),
  aboutPollErrorDetail: document.getElementById("aboutPollErrorDetail"),
  aboutScopeValue: document.getElementById("aboutScopeValue"),
  aboutWorkersValue: document.getElementById("aboutWorkersValue"),
  aboutCopyBtn: document.getElementById("aboutCopyBtn"),
  aboutCopyStatus: document.getElementById("aboutCopyStatus"),
};

// How long a status message stays on screen.
const TOAST_MS = 2200;
let toastTimer = null;
function showToast(text) {
  els.toast.textContent = text;
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), TOAST_MS);
}

// Speaks through the toast's status region without showing it, for messages displayed elsewhere.
function announceStatus(text) {
  clearTimeout(toastTimer);
  els.toast.classList.remove("show");
  els.toast.textContent = text;
}

// A failure stays on screen after being announced, so the toast itself is not shown for it.
function showError(text) {
  announceStatus(text);
  els.errorNoticeText.textContent = text;
  els.errorNotice.hidden = false;
}

function dismissError() {
  els.errorNotice.hidden = true;
  els.errorNoticeText.textContent = "";
}
