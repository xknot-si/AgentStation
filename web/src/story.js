import { firstLine, isMarkdown, parse, toPlain } from "@knot/markdown";

// 卡片和分享弹窗共用的文章拆法：Editor 的 formattedBody 往往以一个 Markdown
// 标题开头，标题应该成为真正的标题，而不是在摘要里混成一行带 # 的正文。
// 没有标题的短笔记保持原样，不硬造标题。
export function splitStory(body) {
  const source = String(body ?? "");
  const markdown = isMarkdown(source);
  const blocks = markdown ? parse(source) : [];
  const first = blocks[0];
  const showTitle = Boolean(first && first.type === "heading");
  const title = showTitle ? firstLine(source) : "";
  const contentBlocks = showTitle ? blocks.slice(1) : blocks;
  const plain = toPlain(source);

  let previewText;
  if (!markdown) {
    previewText = source;
  } else {
    const lines = plain.split("\n");
    if (showTitle) {
      const at = lines.findIndex((line) => line.trim());
      if (at >= 0) lines.splice(at, 1);
    }
    while (lines.length && !lines[0].trim()) lines.shift();
    previewText = lines.join("\n").trimEnd();
  }

  return {
    markdown,
    blocks,
    showTitle,
    title,
    contentBlocks,
    hasContent: markdown ? contentBlocks.length > 0 : Boolean(source.trim()),
    plain,
    previewText,
  };
}
