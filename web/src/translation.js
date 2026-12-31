// Card-level language helpers. The target is the language the reader chose for
// the platform; a card only offers translation when its source language is a
// different primary language. This mirrors backend/src/translationSource.js.

export function primaryLanguage(value) {
  const text = String(value ?? "").trim().replace(/_/g, "-").toLowerCase();
  if (!text) return "";
  const primary = text.split("-")[0];
  return /^[a-z]{2,3}$/.test(primary) ? primary : "";
}

export function needsTranslation(sourceLanguage, targetLanguage) {
  const source = primaryLanguage(sourceLanguage);
  const target = primaryLanguage(targetLanguage);
  if (!source || !target || source === "und") return false;
  return source !== target;
}

export function translationKey(postId, targetLanguage, sourceHash) {
  return `${postId}|${targetLanguage}|${sourceHash}`;
}
