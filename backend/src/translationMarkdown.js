import { isMarkdown, parse } from "@knot/markdown";

// Translation is stored as Markdown and rendered by the normal card pipeline.
// The model must translate natural-language text without changing the tree:
// headings, lists, tables, code, links and images keep their shape and targets.
// Comparing the parsed trees catches structural drift before it is cached.

export const MAX_TRANSLATED_CHARS = 100000;
export const TRANSLATION_CHUNK_CHARS = 800;

function inlineSkeleton(nodes) {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((node) => {
    switch (node?.type) {
      case "text":
        return ["text"];
      case "break":
        return ["break"];
      case "code":
        return ["code", node.value];
      case "strong":
        return ["strong", inlineSkeleton(node.children)];
      case "em":
        return ["em", inlineSkeleton(node.children)];
      case "del":
        return ["del", inlineSkeleton(node.children)];
      case "link":
        return ["link", node.href, inlineSkeleton(node.children)];
      case "image":
        return ["image", node.src];
      default:
        return [String(node?.type || "unknown")];
    }
  });
}

function blocksSkeleton(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.map((block) => {
    switch (block?.type) {
      case "heading":
        return ["heading", block.level, inlineSkeleton(block.children)];
      case "paragraph":
        return ["paragraph", inlineSkeleton(block.children)];
      case "code":
        return ["code", block.language || "", block.text];
      case "blockquote":
        return ["blockquote", blocksSkeleton(block.blocks)];
      case "list":
        return [
          "list",
          Boolean(block.ordered),
          block.start ?? null,
          Boolean(block.tight),
          (block.items || []).map((item) => [item.task ?? null, blocksSkeleton(item.blocks)]),
        ];
      case "table":
        return [
          "table",
          block.aligns || [],
          (block.header || []).map(inlineSkeleton),
          (block.rows || []).map((row) => row.map(inlineSkeleton)),
        ];
      case "thematicBreak":
        return ["thematicBreak"];
      default:
        return [String(block?.type || "unknown")];
    }
  });
}

function skeleton(source) {
  const blocks = parse(source);
  return { markdown: isMarkdown(source), blocks: blocksSkeleton(blocks) };
}

function htmlTagCount(text) {
  return (String(text || "").match(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi) || []).length;
}

export function validateTranslatedMarkdown(source, translated) {
  const input = String(source ?? "");
  const output = String(translated ?? "");
  if (!output.trim()) return { ok: false, error: "empty_translation" };
  if (output.length > MAX_TRANSLATED_CHARS || output.length > input.length * 4 + 2000) {
    return { ok: false, error: "translation_too_long" };
  }
  try {
    const before = skeleton(input);
    const after = skeleton(output);
    if (before.markdown !== after.markdown) return { ok: false, error: "markdown_mode_changed" };
    if (JSON.stringify(before.blocks) !== JSON.stringify(after.blocks)) {
      return { ok: false, error: "markdown_structure_changed" };
    }
    if (htmlTagCount(output) > htmlTagCount(input)) return { ok: false, error: "html_added" };
  } catch {
    return { ok: false, error: "markdown_parse_failed" };
  }
  return { ok: true };
}

function fenceOf(line) {
  const match = /^[ \t]*(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return { marker: match[1][0], length: match[1].length };
}

// Split long Markdown at top-level block boundaries for parallel translation.
// Blank lines and column-zero headings are boundaries; fenced code is opaque.
// Every chunk is ordinary Markdown, and rejoining chunks with a blank line must
// preserve the original parsed tree. If that cannot be guaranteed, fall back to
// translating the whole document in one call.
export function splitMarkdownForTranslation(source, { maxChars = TRANSLATION_CHUNK_CHARS } = {}) {
  const text = String(source ?? "");
  if (!text.trim()) return [];
  const lines = text.split("\n");
  const cuts = [];
  let fence = null;
  let previousBlank = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      const close = fenceOf(line);
      if (close && close.marker === fence.marker && close.length >= fence.length) fence = null;
      previousBlank = false;
      continue;
    }
    const open = fenceOf(line);
    if (open) {
      if (previousBlank && i > 0) cuts.push(i);
      fence = open;
      previousBlank = false;
      continue;
    }
    const blank = !line.trim();
    const heading = /^#{1,6}[ \t]+\S/.test(line);
    if (!blank && i > 0 && (previousBlank || heading)) cuts.push(i);
    previousBlank = blank;
  }

  const marks = [0, ...new Set(cuts)].sort((a, b) => a - b);
  const units = [];
  for (let i = 0; i < marks.length; i += 1) {
    const body = lines.slice(marks[i], marks[i + 1] ?? lines.length).join("\n").trim();
    if (body) units.push(body);
  }
  if (units.length <= 1) return [text.trim()];

  const limit = Math.max(1, Math.floor(Number(maxChars) || TRANSLATION_CHUNK_CHARS));
  const chunks = [];
  let current = "";
  for (const unit of units) {
    if (!current) current = unit;
    else if (current.length + 2 + unit.length <= limit) current += `\n\n${unit}`;
    else {
      chunks.push(current);
      current = unit;
    }
  }
  if (current) chunks.push(current);
  if (chunks.length <= 1) return [text.trim()];

  const rejoined = chunks.join("\n\n");
  if (!validateTranslatedMarkdown(text, rejoined).ok) return [text.trim()];
  return chunks;
}
