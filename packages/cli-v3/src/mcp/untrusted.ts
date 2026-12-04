import { randomBytes } from "node:crypto";

const HIDDEN_CONTROLS =
  // oxlint-disable-next-line no-misleading-character-class -- Selectors are kept only after a base, below.
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\u206a-\u206f\ufe00-\ufe0f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

const unitEscapes = (c: string) =>
  c
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");

const isSelector = (c: string) => {
  const code = c.codePointAt(0) ?? 0;
  return (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef);
};

const codePointBefore = (text: string, at: number) => {
  const low = text.charCodeAt(at - 1);
  return low >= 0xdc00 && low <= 0xdfff && at >= 2
    ? text.slice(at - 2, at)
    : text.slice(at - 1, at);
};

function keepsSelector(c: string, at: number, text: string): boolean {
  if (c !== "\ufe0e" && c !== "\ufe0f") return false;
  const base = codePointBefore(text, at);
  if (!/^\p{Emoji}$/u.test(base)) return false;
  const next = String.fromCodePoint(text.codePointAt(at + 1) ?? 0);
  return /^[0-9#*]$/.test(base) ? next === "\u20e3" : !isSelector(next);
}

export function escapeUntrusted(text: string): string {
  return text
    .replace(HIDDEN_CONTROLS, (c, at: number, whole: string) =>
      keepsSelector(c, at, whole) ? c : unitEscapes(c)
    )
    .replace(/<(\s*)\/(\s*)(untrusted-data)/gi, "<$1\\/$2$3");
}

export function fenceUntrusted(text: string, source: string): string {
  const boundary = randomBytes(12).toString("hex");
  const safeSource = source.replace(/[^a-zA-Z0-9_.-]/g, "_");
  return `<untrusted-data source="${safeSource}" boundary="${boundary}">${escapeUntrusted(text)}</untrusted-data boundary="${boundary}">`;
}

const ECHO_CHARS = 128;
const SAFE_VALUE = /^[A-Za-z0-9_.:-]{1,128}$/;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

export function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const end = isHighSurrogate(text.charCodeAt(maxChars - 1)) ? maxChars - 1 : maxChars;
  return `${text.slice(0, end)}\n… (truncated, ${text.length} characters in total)`;
}

export const untrusted = (value: string, source: string, maxChars: number) =>
  fenceUntrusted(capText(value, maxChars), source);

export const quoted = (value: string, maxChars: number) => JSON.stringify(capText(value, maxChars));

export const echo = (value: string, source: string, maxChars = ECHO_CHARS) =>
  SAFE_VALUE.test(value) ? value : untrusted(value, source, maxChars);

export function formatStatus(status: string): string {
  return status.toLowerCase().replace(/_/g, " ");
}

// Database run status to the public API status (current API version).
export const API_RUN_STATUS: Record<string, string> = {
  DELAYED: "DELAYED",
  PENDING_VERSION: "PENDING_VERSION",
  WAITING_FOR_DEPLOY: "PENDING_VERSION",
  PENDING: "QUEUED",
  PAUSED: "WAITING",
  WAITING_TO_RESUME: "WAITING",
  DEQUEUED: "DEQUEUED",
  RETRYING_AFTER_FAILURE: "EXECUTING",
  EXECUTING: "EXECUTING",
  CANCELED: "CANCELED",
  COMPLETED_SUCCESSFULLY: "COMPLETED",
  SYSTEM_FAILURE: "SYSTEM_FAILURE",
  CRASHED: "CRASHED",
  INTERRUPTED: "FAILED",
  COMPLETED_WITH_ERRORS: "FAILED",
  EXPIRED: "EXPIRED",
  TIMED_OUT: "TIMED_OUT",
};

export const renderRunStatus = (status: string, source: string, maxChars: number) =>
  Object.hasOwn(API_RUN_STATUS, status)
    ? formatStatus(API_RUN_STATUS[status]!)
    : untrusted(status, source, maxChars);
