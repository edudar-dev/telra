/**
 * Copies text, falling back to execCommand where the Clipboard API is missing or refused.
 * `host` receives the temporary field, so inside a modal dialog it must be in the dialog.
 * Resolves to whether the text was copied; it never rejects.
 */
export async function copyText(text, options = {}) {
  const {
    clipboard = globalThis.navigator?.clipboard,
    doc = globalThis.document,
    host = doc?.body,
  } = options;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // A sandboxed frame can refuse the Clipboard API while execCommand still works.
    }
  }
  return copyThroughSelection(text, doc, host);
}

function copyThroughSelection(text, doc, host) {
  if (typeof doc?.execCommand !== "function" || !host) return false;
  const previousFocus = doc.activeElement;
  const field = doc.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  host.appendChild(field);
  try {
    field.select();
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}
