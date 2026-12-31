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

test("llms.txt describes the site and the email-only submission path", () => {
  const { dir, file } = profileFile();
  try {
    const text = renderLlms({
      profileFile: file,
      env: { MAIL_FROM: "submit@example.com" },
      publicWebOrigin: "https://example.com/",
    });
    assert.match(text, /^# Example Station/m);
    assert.match(text, /Send one plain-text or HTML email to: submit@example\.com/);
    assert.match(text, /there are no user accounts and no token API/i);
    assert.match(text, /Website: https:\/\/example\.com/);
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
    assert.match(text, /没有用户账号，也没有令牌 API/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
