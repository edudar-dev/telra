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
};

let toastTimer = null;
function showToast(text) {
  els.toast.textContent = text;
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2200);
}
