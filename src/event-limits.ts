import { MAX_EVENT_FIELD_BYTES, type MainInboxMessage, type WorkerEvent } from "./types.ts";

function formatTruncationMarker(omittedBytes: number): string {
  return `\n... [truncated ${omittedBytes} bytes]`;
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function jsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : utf8ByteLength(serialized);
}

/**
 * Find the longest prefix of `value` whose measured byte length fits in `budget`,
 * never splitting a UTF-16 surrogate pair.
 */
function slicePrefixToByteBudget(
  value: string,
  budget: number,
  measure: (s: string) => number,
): string {
  if (budget <= 0) return "";
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let end = mid;
    if (end > 0 && end < value.length) {
      const code = value.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    if (end === lo) {
      const pairEnd = Math.min(value.length, mid + 1);
      if (measure(value.slice(0, pairEnd)) <= budget) {
        lo = pairEnd;
      } else {
        break;
      }
    } else if (measure(value.slice(0, end)) <= budget) {
      lo = end;
    } else {
      hi = end - 1;
    }
  }
  return value.slice(0, lo);
}

/**
 * Find the longest suffix of `value` whose measured byte length fits in `budget`,
 * never splitting a UTF-16 surrogate pair.
 */
function sliceSuffixToByteBudget(
  value: string,
  budget: number,
  measure: (s: string) => number,
): string {
  if (budget <= 0) return "";
  const len = value.length;
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    let start = len - mid;
    if (start > 0 && start < len) {
      const code = value.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) {
        start += 1;
      }
    }
    const count = len - start;
    if (count === lo) {
      const pairStart = Math.max(0, len - mid - 1);
      if (measure(value.slice(pairStart)) <= budget) {
        lo = len - pairStart;
      } else {
        break;
      }
    } else if (measure(value.slice(start)) <= budget) {
      lo = count;
    } else {
      hi = count - 1;
    }
  }
  return lo === 0 ? "" : value.slice(len - lo);
}

export function truncateUtf8String(
  value: string,
  maxBytes: number = MAX_EVENT_FIELD_BYTES,
  options?: { jsonEncoded?: boolean; keepTail?: boolean },
): string {
  const measure = options?.jsonEncoded
    ? (s: string) => utf8ByteLength(JSON.stringify(s))
    : utf8ByteLength;
  const totalBytes = utf8ByteLength(value);
  if (measure(value) <= maxBytes) return value;
  if (maxBytes <= 0) return "";

  const keepTail = options?.keepTail === true;
  const rawMarker = keepTail
    ? `... [truncated ${totalBytes} bytes]\n`
    : formatTruncationMarker(totalBytes);
  if (measure(rawMarker) > maxBytes) {
    return slicePrefixToByteBudget(rawMarker, maxBytes, measure);
  }

  if (keepTail) {
    let suffix = sliceSuffixToByteBudget(value, maxBytes - measure(rawMarker), measure);
    let omittedBytes = Math.max(1, totalBytes - utf8ByteLength(suffix));
    let marker = `... [truncated ${omittedBytes} bytes]\n`;
    while (suffix.length > 0 && measure(marker + suffix) > maxBytes) {
      const dropCodeUnits =
        suffix.length >= 2 && suffix.charCodeAt(0) >= 0xd800 && suffix.charCodeAt(0) <= 0xdbff
          ? 2
          : 1;
      suffix = suffix.slice(dropCodeUnits);
      omittedBytes = Math.max(1, totalBytes - utf8ByteLength(suffix));
      marker = `... [truncated ${omittedBytes} bytes]\n`;
    }
    return marker + suffix;
  }

  let prefix = slicePrefixToByteBudget(value, maxBytes - measure(rawMarker), measure);
  let omittedBytes = Math.max(1, totalBytes - utf8ByteLength(prefix));
  let marker = formatTruncationMarker(omittedBytes);
  while (prefix.length > 0 && measure(prefix + marker) > maxBytes) {
    const dropCodeUnits =
      prefix.length >= 2 &&
      prefix.charCodeAt(prefix.length - 2) >= 0xd800 &&
      prefix.charCodeAt(prefix.length - 2) <= 0xdbff
        ? 2
        : 1;
    prefix = prefix.slice(0, prefix.length - dropCodeUnits);
    omittedBytes = Math.max(1, totalBytes - utf8ByteLength(prefix));
    marker = formatTruncationMarker(omittedBytes);
  }
  return prefix + marker;
}

export function truncateEventFieldValue(
  value: unknown,
  maxBytes: number = MAX_EVENT_FIELD_BYTES,
): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") {
    return truncateUtf8String(value, maxBytes, { jsonEncoded: true });
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return value;
  const totalBytes = utf8ByteLength(serialized);
  if (totalBytes <= maxBytes) return value;

  const wrapperBase = { _truncated: true, original_bytes: totalBytes, preview: "" };
  const previewBudget = Math.max(0, maxBytes - jsonByteLength(wrapperBase));
  const preview = truncateUtf8String(serialized, previewBudget + 2, { jsonEncoded: true });
  const result = {
    _truncated: true,
    original_bytes: totalBytes,
    preview,
  };
  if (jsonByteLength(result) <= maxBytes) {
    return result;
  }
  return wrapperBase;
}

export function truncateEventFields<T extends Omit<WorkerEvent, "seq" | "ts">>(
  event: T,
  maxFieldBytes: number = MAX_EVENT_FIELD_BYTES,
): T {
  let copy: T | null = null;
  const ensureCopy = (): T => {
    if (!copy) copy = { ...event };
    return copy;
  };
  for (const key of ["text", "title", "old_text", "new_text"] as const) {
    const val = event[key];
    if (typeof val === "string") {
      const next = truncateUtf8String(val, maxFieldBytes, { jsonEncoded: true });
      if (next !== val) {
        ensureCopy()[key] = next;
      }
    }
  }
  for (const key of ["raw_input", "raw_output"] as const) {
    const val = event[key];
    if (val !== undefined && val !== null) {
      const next = truncateEventFieldValue(val, maxFieldBytes);
      if (next !== val) {
        ensureCopy()[key] = next;
      }
    }
  }
  return copy ?? event;
}

export function fitEventToBudget(event: WorkerEvent, maxBytes: number): WorkerEvent {
  if (jsonByteLength(event) <= maxBytes) return event;
  const fieldBudget = Math.max(256, Math.floor((maxBytes - 512) / 3));
  const fitted = truncateEventFields(event, fieldBudget);
  if (jsonByteLength(fitted) <= maxBytes) return fitted;
  const marker = formatTruncationMarker(jsonByteLength(event)).trimStart();
  return {
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    ...(event.tool_call_id ? { tool_call_id: event.tool_call_id } : {}),
    ...(event.status ? { status: event.status } : {}),
    ...(event.title ? { title: truncateUtf8String(event.title, 256, { jsonEncoded: true }) } : {}),
    ...(event.path ? { path: truncateUtf8String(event.path, 256, { jsonEncoded: true }) } : {}),
    text: truncateUtf8String(marker, Math.max(0, maxBytes - 512), { jsonEncoded: true }),
  };
}

export function sliceEventsPage(
  events: readonly WorkerEvent[],
  maxBytes: number,
): { page: WorkerEvent[]; hasMore: boolean } {
  if (events.length === 0) {
    return { page: [], hasMore: false };
  }
  const page: WorkerEvent[] = [];
  // Surrounding `[]` array brackets.
  let usedBytes = 2;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev) continue;
    const commaBytes = page.length > 0 ? 1 : 0;
    const evBytes = jsonByteLength(ev);
    if (page.length === 0 && usedBytes + evBytes > maxBytes) {
      page.push(fitEventToBudget(ev, Math.max(0, maxBytes - 2)));
      return { page, hasMore: i + 1 < events.length };
    }
    if (usedBytes + commaBytes + evBytes > maxBytes) {
      return { page, hasMore: true };
    }
    page.push(ev);
    usedBytes += commaBytes + evBytes;
  }
  return { page, hasMore: false };
}

/**
 * Take the oldest messages that fit in `maxBytes`, so the rest follow once these
 * are acknowledged. Always returns at least one, to make progress.
 */
export function sliceMessagesPage(
  messages: readonly MainInboxMessage[],
  maxBytes: number,
): MainInboxMessage[] {
  const page: MainInboxMessage[] = [];
  let usedBytes = 0;
  for (const message of messages) {
    const body = truncateUtf8String(message.body, MAX_EVENT_FIELD_BYTES, { jsonEncoded: true });
    const next = body === message.body ? message : { ...message, body };
    usedBytes += jsonByteLength(next);
    if (page.length > 0 && usedBytes > maxBytes) break;
    page.push(next);
  }
  return page;
}
