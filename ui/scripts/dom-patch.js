// Updates a container in place, so that unchanged nodes keep their focus, text selection and open
// state. Each render is compared with the previous render rather than with the live DOM, which
// leaves whatever changed since then (open rows, prompt toggles, running timers) alone.

// container -> records: detached copies of the last render, each pointing at its live node.
const renderedRecords = new WeakMap();

export function patchChildren(container, content) {
  // Markup that was there before the first render has no record to patch against.
  if (!renderedRecords.has(container)) container.innerHTML = "";
  const focused = document.activeElement;
  renderedRecords.set(
    container,
    patchNodes(container, renderedRecords.get(container) || [], Array.from(content.childNodes)),
  );
  // Moving a node to a new position blurs it.
  if (focused !== document.activeElement && container.contains(focused)) {
    focused.focus({ preventScroll: true });
  }
}

function patchNodes(liveParent, records, nextNodes) {
  const unmatched = new Map(keyNodes(records));
  const nextRecords = keyNodes(nextNodes).map(([key, next]) => {
    const record = unmatched.get(key);
    if (record?.live.parentNode !== liveParent) return recordNode(next);
    unmatched.delete(key);
    return patchNode(record, next);
  });
  for (const record of unmatched.values()) record.live.remove();
  placeNodes(liveParent, nextRecords);
  return nextRecords;
}

// An element is identified by its data-key, and otherwise by its position among its own kind.
function keyNodes(nodes) {
  const counts = new Map();
  return nodes.map((node) => {
    const name = node.nodeName;
    const ownKey = node.getAttribute?.("data-key");
    if (ownKey) return [`${name}@${ownKey}`, node];
    const index = counts.get(name) || 0;
    counts.set(name, index + 1);
    return [`${name}#${index}`, node];
  });
}

function recordNode(live) {
  const record = live.cloneNode(false);
  record.live = live;
  for (const child of live.childNodes) record.appendChild(recordNode(child));
  return record;
}

function patchNode(record, next) {
  if (record.isEqualNode(next)) return record;
  const live = record.live;
  if (next.nodeType === Node.TEXT_NODE) {
    setNodeText(live, next.data);
    record.data = next.data;
    return record;
  }
  patchAttributes(live, record, next);
  const updated = next.cloneNode(false);
  updated.live = live;
  if (isTextOnly(record) && isTextOnly(next)) {
    // Compared with the live text: a running timer may have moved on from the recorded one.
    if (live.textContent !== next.textContent) {
      if (live.firstChild?.nodeType === Node.TEXT_NODE && live.childNodes.length === 1) {
        setNodeText(live.firstChild, next.textContent);
      } else {
        live.textContent = next.textContent;
      }
    }
    for (const child of next.childNodes) updated.appendChild(child.cloneNode(false));
    // The text was written as a whole, so the records point at whatever node now holds it.
    for (const child of updated.childNodes) child.live = live.firstChild;
  } else {
    updated.append(...patchNodes(live, Array.from(record.childNodes), Array.from(next.childNodes)));
  }
  return updated;
}

function isTextOnly(node) {
  return Array.from(node.childNodes).every((child) => child.nodeType === Node.TEXT_NODE);
}

// Appending leaves a selection inside the existing text where it was.
function setNodeText(textNode, text) {
  if (text.startsWith(textNode.data)) textNode.appendData(text.slice(textNode.data.length));
  else textNode.data = text;
}

function patchAttributes(live, record, next) {
  for (const { name } of Array.from(record.attributes)) {
    if (!next.hasAttribute(name)) live.removeAttribute(name);
  }
  for (const { name, value } of Array.from(next.attributes)) {
    if (record.getAttribute(name) !== value) live.setAttribute(name, value);
  }
}

// Inserts new nodes and reorders moved ones, without touching nodes already in order or nodes
// that were added to the live DOM after rendering.
function placeNodes(parent, records) {
  let following = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const { live } = records[i];
    const inPlace =
      live.parentNode === parent &&
      (!following || live.compareDocumentPosition(following) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (!inPlace) parent.insertBefore(live, following);
    following = live;
  }
}
