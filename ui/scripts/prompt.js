import { state } from "./state.js";

// Rounding of fractional line heights can report a pixel of overflow where nothing is cut off.
const OVERFLOW_TOLERANCE_PX = 1;

let promptResizeObserver = null;

export function createPromptCard(promptKey, text) {
  const card = document.createElement("div");
  card.className = "msg-card user";
  card.setAttribute("data-prompt-key", promptKey);
  if (state.expandedPrompts.has(promptKey)) card.classList.add("expanded");

  const body = document.createElement("div");
  body.className = "prompt-text";
  body.textContent = text;
  card.appendChild(body);

  card.addEventListener("click", (e) => {
    if (!card.classList.contains("collapsible")) return;
    // A pointer click (detail > 0) that ends a drag selection is not a request to toggle.
    if (e.detail > 0 && String(document.getSelection() || "")) return;
    togglePromptCard(card);
  });
  return card;
}

function togglePromptCard(card) {
  const promptKey = card.getAttribute("data-prompt-key");
  const expanded = !state.expandedPrompts.has(promptKey);
  if (expanded) state.expandedPrompts.add(promptKey);
  else state.expandedPrompts.delete(promptKey);
  card.classList.toggle("expanded", expanded);
  syncPromptToggle(card.querySelector(".prompt-toggle"), expanded);
}

function syncPromptToggle(toggle, expanded) {
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.setAttribute("aria-label", expanded ? "Collapse prompt" : "Show full prompt");
}

// Compares against the collapsed height instead of collapsing the card: even a momentary collapse
// shortens the stream and makes the browser clamp its scroll position.
function overflowsWhenCollapsed(card) {
  const body = card.querySelector(".prompt-text");
  const style = getComputedStyle(body);
  const collapsedLines = Number(style.getPropertyValue("--prompt-collapsed-lines"));
  const collapsedHeight = collapsedLines * Number.parseFloat(style.lineHeight);
  return body.scrollHeight > collapsedHeight + OVERFLOW_TOLERANCE_PX;
}

// Only a prompt that is actually cut off gets the fade, the pointer and the button.
function syncPromptCard(card) {
  const collapsible = overflowsWhenCollapsed(card);
  card.classList.toggle("collapsible", collapsible);
  const existing = card.querySelector(".prompt-toggle");
  if (!collapsible) {
    existing?.remove();
  } else if (!existing) {
    // The card handles the click, so keyboard activation reaches it by bubbling.
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "prompt-toggle";
    syncPromptToggle(toggle, card.classList.contains("expanded"));
    card.appendChild(toggle);
  }
}

/** Call once the cards are laid out in the document; resizing the pane re-evaluates them. */
export function watchPromptCards(container) {
  promptResizeObserver?.disconnect();
  for (const card of container.querySelectorAll(".msg-card.user")) {
    syncPromptCard(card);
    promptResizeObserver ??= new ResizeObserver((entries) => {
      for (const entry of entries) syncPromptCard(entry.target);
    });
    promptResizeObserver.observe(card);
  }
}

export function getFocusedPromptKey() {
  const focused = document.activeElement;
  if (!focused?.classList.contains("prompt-toggle")) return null;
  return focused.parentElement.getAttribute("data-prompt-key");
}

export function focusPrompt(container, promptKey) {
  for (const card of container.querySelectorAll(".msg-card.user")) {
    if (card.getAttribute("data-prompt-key") === promptKey) {
      card.querySelector(".prompt-toggle")?.focus({ preventScroll: true });
    }
  }
}
