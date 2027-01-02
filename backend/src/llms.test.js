import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { renderLlms } from "./llms.js";

function profileFile() {
  const dir = mkdtempSync(path.join(tmpdir(), "knot-llms-"));
  const file = path.join(dir, "profile.json");
  writeFileSync(
    file,
    JSON.stringify({
      formatVersion: 2,
      updatedAt: "2026-12-31",
      site: {
        name: "Example Station",
        locale: "en",
        tagline: "Small things, sent by email.",
        intro: "A public collection of email submissions.",
        owner: "Owner",
        contact: "contact@example.com",
      },
    })
  );
  return { dir, file };
}

test("llms.txt describes the site, its public endpoints, and the email-only submission path", () => {
  const { dir, file } = profileFile();
  try {
    const text = renderLlms({
      profileFile: file,
      env: { MAIL_FROM: "submit@example.com" },
      publicWebOrigin: "https://example.com/",
    });
    assert.match(text, /^# Example Station/m);
    assert.match(text, /Send one plain-text or HTML email to: submit@example\.com/);
    assert.match(text, /Put the article title in the subject/);
    assert.match(text, /rejected only for explicit sexual content, graphic violence/);
    assert.match(text, /automated reply names the specific reason and what to do next/);
    assert.doesNotMatch(text, /Private letters, invitations, advertising/);
    assert.match(text, /no user accounts or personal access tokens/i);
    assert.match(text, /Website: https:\/\/example\.com/);
    assert.match(text, /## Machine-readable endpoints/);
    assert.match(text, /\[Public feed[^\]]*\]\(https:\/\/example\.com\/api\/web\/information\)/);
    assert.match(text, /https:\/\/example\.com\/discover\.json/);
    assert.match(text, /https:\/\/example\.com\/api\/web\/intel\/<id>/);
    assert.match(text, /`nextBefore`/);
    assert.match(text, /`author`/);
    assert.match(text, /`bad_before`/);
    assert.match(text, /Accept: text\/markdown/);
    assert.match(text, /## Email subscriptions/);
    assert.match(text, /not subscribed until the link in that email is opened/);
    assert.match(text, /8 per 10 minutes per IP/);
    assert.doesNotMatch(text, /\/api\/agent/);
    assert.doesNotMatch(text, /Bearer /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("llms.txt falls back to the contact address and Chinese site locale", () => {
  const { dir, file } = profileFile();
  try {
    const payload = JSON.parse(readFileSync(file, "utf8"));
    payload.site.locale = "zh-CN";
    payload.site.contact = "owner@example.com";
    writeFileSync(file, JSON.stringify(payload));
    const text = renderLlms({ profileFile: file, env: {}, publicWebOrigin: "https://example.com" });
    assert.match(text, /请把邮件发送到：owner@example\.com/);
    assert.match(text, /主题写文章标题/);
    assert.match(text, /只有明确色情、露骨暴力、可信威胁或其他明显违法有害内容才会被拒收/);
    assert.match(text, /自动回信会说明具体原因和下一步/);
    assert.doesNotMatch(text, /私人信件、邀请函、通知、广告/);
    assert.match(text, /没有用户账号或个人访问令牌/);
    assert.match(text, /## 机器可读接口/);
    assert.match(text, /\/api\/web\/information/);
    assert.match(text, /nextBefore/);
    assert.match(text, /邮件订阅/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
