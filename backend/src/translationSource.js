import { createHash } from "node:crypto";
import { hasCjkScript } from "@knot/locale";

// Source identity for on-demand translation. It must describe exactly the
// Markdown the card displays: Editor's formatted body wins over the raw body,
// matching card.js. The language and body are both part of the hash so a
// corrected language tag never reuses a translation made under the old one.

const BCP47 = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

export function normalizeLanguageTag(value) {
  const raw = String(value ?? "").trim().replace(/_/g, "-");
  if (!BCP47.test(raw)) return "";
  return raw
    .split("-")
    .map((part, index) => {
      if (index === 0) return part.toLowerCase();
      if (part.length === 2) return part.toUpperCase();
      if (part.length === 4) return part[0].toUpperCase() + part.slice(1).toLowerCase();
      return part.toLowerCase();
    })
    .join("-");
}

export function primaryLanguage(value) {
  const normalized = normalizeLanguageTag(value);
  return normalized ? normalized.split("-")[0].toLowerCase() : "";
}

export function sameLanguage(left, right) {
  const a = primaryLanguage(left);
  const b = primaryLanguage(right);
  return Boolean(a && b && a === b);
}

function detailOf(row) {
  const detail = row?.detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) return detail;
  if (typeof detail === "string") {
    try {
      const parsed = JSON.parse(detail);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function displayedBodyOf(row) {
  const detail = detailOf(row);
  const formatted = typeof detail.formattedBody === "string" ? detail.formattedBody.trim() : "";
  return formatted || (typeof row?.body === "string" ? row.body : "");
}

export function sourceLanguageOf(row) {
  const detail = detailOf(row);
  const declared = normalizeLanguageTag(detail.language);
  if (declared && primaryLanguage(declared) !== "und") return declared;
  // Older records may predate the Editor Agent's language field. Keep the
  // fallback deliberately small: Chinese script means zh, everything else en.
  // Those are the two language regions this site is for.
  if (!displayedBodyOf(row).trim()) return "";
  return hasCjkScript(displayedBodyOf(row)) ? "zh" : "en";
}

export function sourceHashOf(body, language) {
  return createHash("sha256").update(`${language || ""}\u0000${body || ""}`).digest("hex");
}

export function translationSourceOf(row) {
  const body = displayedBodyOf(row);
  const language = sourceLanguageOf(row);
  if (!body.trim() || !language) return null;
  return { body, language, hash: sourceHashOf(body, language) };
}
