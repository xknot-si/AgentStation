import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB = fileURLToPath(new URL("../", import.meta.url));

test("the page shell declares the favicons shipped in public/", () => {
  const html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
  assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="any" \/>/);
  assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml" \/>/);
  assert.match(html, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png" \/>/);
  for (const name of ["favicon.ico", "favicon.svg", "apple-touch-icon.png"]) {
    assert.ok(fs.existsSync(path.join(WEB, "public", name)), name);
  }
  const ico = fs.readFileSync(path.join(WEB, "public", "favicon.ico"));
  assert.deepEqual([...ico.subarray(0, 4)], [0, 0, 1, 0]);
});
