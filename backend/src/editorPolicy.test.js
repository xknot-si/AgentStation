import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const PROMPT_FILES = [
  "ops/openclaw/agents/knot-editor/AGENTS.md",
  "ops/openclaw/agents/knot-editor/SOUL.md",
  "ops/openclaw/skills/knot-editor/SKILL.md",
];

test("all Editor workspace prompts apply the same minimal safety bar", () => {
  for (const relative of PROMPT_FILES) {
    const text = readFileSync(path.join(ROOT, relative), "utf8");
    assert.match(text, /色情/, relative);
    assert.match(text, /暴力/, relative);
    assert.match(text, /默认 pass|绝大多数邮件都应 pass/, relative);
    assert.match(text, /拿不准就 pass/, relative);
    assert.match(text, /完整保留|完整保留作者/, relative);
    assert.doesNotMatch(text, /质量达标|拿不准是否值得公开就撤销|先判断它是否确属投给本站/, relative);
    assert.doesNotMatch(text, /私人信件、邀请、通知、广告、自动邮件、讨论串回复/, relative);
  }
  for (const relative of [PROMPT_FILES[0], PROMPT_FILES[2]]) {
    assert.match(readFileSync(path.join(ROOT, relative), "utf8"), /notify.*true/, relative);
  }
});
