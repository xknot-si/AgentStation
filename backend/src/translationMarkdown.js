import { isMarkdown, parse } from "@knot/markdown";

// Translation is stored as Markdown and rendered by the normal card pipeline.
// The model must translate natural-language text without changing the tree:
// headings, lists, tables, code, links and images keep their shape and targets.
// Comparing the parsed trees catches structural drift before it is cached.

export const MAX_TRANSLATED_CHARS = 40000;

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
