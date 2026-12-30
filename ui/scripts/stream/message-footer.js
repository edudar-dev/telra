import { copyText } from "../core/clipboard.js";
import { CHECK_ICON_SVG, COPY_ICON_SVG } from "../core/constants.js";
import { formatRelativeTime, parseTs } from "../core/format.js";

const COPY_FEEDBACK_MS = 2000;
const copyFeedbackTimers = new WeakMap();

/**
 * The row under a message with its age and a copy button. A prompt reads "age, copy" and a
 * response "copy, age". `text` is what the button copies; an unusable `ts` leaves out the age.
 */
export function createMessageFooter({ sender, key, text, ts }) {
  const footer = document.createElement("div");
  footer.className = `msg-footer from-${sender}`;
  footer.setAttribute("data-key", key);

  const button = createCopyButton(footer, sender === "user" ? "Copy prompt" : "Copy response");
  // Read on click: patching keeps this button while a streaming response grows.
  button.setAttribute("data-copy-text", text);

  const age = parseTs(ts) ? createAge(ts) : null;
  const parts = sender === "user" ? [age, button] : [button, age];
  for (const part of parts) {
    if (part) footer.appendChild(part);
  }
  return footer;
}

// `data-rel-ts` is what keeps the age current.
function createAge(ts) {
  const age = document.createElement("time");
  age.setAttribute("datetime", ts);
  age.setAttribute("data-rel-ts", ts);
  age.setAttribute("title", new Date(parseTs(ts)).toLocaleString());
  age.textContent = formatRelativeTime(ts);
  return age;
}

function createCopyButton(footer, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "msg-copy";
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
  button.innerHTML = `${COPY_ICON_SVG}${CHECK_ICON_SVG}`;
  button.addEventListener("click", async () => {
    const ok = await copyText(button.getAttribute("data-copy-text"), { host: footer });
    showCopyResult(button, ok);
  });
  return button;
}

function showCopyResult(button, ok) {
  clearTimeout(copyFeedbackTimers.get(button));
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  const announcer = document.getElementById("announcer");
  const message = ok ? "Copied" : "Copy failed";
  // A live region stays silent when its text does not change.
  announcer.textContent = announcer.textContent === message ? `${message}\u00A0` : message;
  const timer = setTimeout(() => {
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
  }, COPY_FEEDBACK_MS);
  copyFeedbackTimers.set(button, timer);
}
