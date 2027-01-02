import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PUSH = readFileSync(fileURLToPath(new URL("./push-deploy.sh", import.meta.url)), "utf8");
const HELPER = PUSH.match(/initial_tunnel_key_name\(\) \{[\s\S]*?\n\}\n/)?.[0] || "";

function chosenTunnelKey(tunnelEnv) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "knot-push-key-"));
  writeFileSync(path.join(dir, "tunnel.env"), tunnelEnv);
  const script = [
    "set -euo pipefail",
    `KNOT_SITE_DIR="${dir}"`,
    "KNOT_TUNNEL_KEY=tunnel_ed25519",
    HELPER,
    "initial_tunnel_key_name || true",
  ].join("\n");
  return execFileSync("bash", ["-c", script], { encoding: "utf8" });
}

test("首次部署的隧道私钥只认站点目录内的单层文件名", () => {
  assert.equal(chosenTunnelKey("KNOT_TUNNEL_KEY=custom_tunnel_key\n"), "custom_tunnel_key");
  assert.equal(chosenTunnelKey("KNOT_TUNNEL_KEY=../outside\n"), "");
  assert.equal(chosenTunnelKey("KNOT_TUNNEL_KEY=/etc/key\n"), "");
  assert.equal(chosenTunnelKey("KNOT_TUNNEL_KEY='quoted-key'\n"), "quoted-key");
});

test("首次部署会带 profile.json 与隧道私钥，目标机已有则保留", () => {
  assert.match(PUSH, /PROFILE_SRC="\$KNOT_SITE_DIR\/profile\.json"/);
  assert.match(PUSH, /TUNNEL_KEY_SRC="\$KNOT_SITE_DIR\/\$TUNNEL_KEY_NAME"/);
  assert.match(PUSH, /TUNNEL_PUB_SRC="\$TUNNEL_KEY_SRC\.pub"/);
  assert.match(PUSH, /! -f "\$DEPLOY_DIR\/sites\/\$KNOT_SITE\/profile\.json"/);
  assert.match(PUSH, /test -f '\$DEPLOY_DIR\/\$REMOTE_SITE\/profile\.json'/);
  assert.match(PUSH, /test -f '\$DEPLOY_DIR\/\$REMOTE_SITE\/\$TUNNEL_KEY_NAME'/);
  assert.match(PUSH, /test -f '\$DEPLOY_DIR\/\$REMOTE_SITE\/\$\{TUNNEL_KEY_NAME\}\.pub'/);
});
