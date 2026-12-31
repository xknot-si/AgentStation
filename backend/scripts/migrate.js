import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadBootstrapConfig } from "../src/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(__dirname, "..", "migrations");
const argv = process.argv.slice(2);
const STATUS_ONLY = argv.includes("--status");
// 整库重建会清空数据。只有明确要求时才做，绝不在普通部署里顺手清库。
const ALLOW_RESET = argv.includes("--reset") || /^(1|true|yes|on)$/i.test(process.env.KNOT_ALLOW_SCHEMA_RESET || "");

function hash(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

async function resetSchema(client) {
  console.warn("==> 按 --reset 重建 public schema（所有数据清空）");
  await client.query("DROP SCHEMA IF EXISTS public CASCADE");
  await client.query("CREATE SCHEMA public");
}

async function main() {
  const { databaseUrl } = loadBootstrapConfig();
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();

  if (ALLOW_RESET) await resetSchema(client);

  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      checksum TEXT
    )
  `);
  await client.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT");

  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  const applied = new Map(
    (await client.query("SELECT name, checksum FROM schema_migrations")).rows.map((row) => [row.name, row.checksum])
  );
  const known = new Set(files);

  // 这份代码不认识的迁移：库要么来自另一个版本，要么已经不再兼容。只能显式重建。
  const stale = [...applied.keys()].filter((name) => !known.has(name));
  if (stale.length && !STATUS_ONLY) {
    await client.end();
    console.error(
      `schema_migrations 里有当前代码没有的迁移：${stale.join("、")}\n` +
        `这份代码的迁移是 ${files.join("、")}。\n` +
        `如果是 v1 数据库，先备份，再运行一次性迁移：node backend/scripts/migrate-v1-to-v2.js --yes\n` +
        `只有确认可以清空数据的全新数据库，才使用：node backend/scripts/migrate.js --reset`
    );
    process.exit(1);
  }

  const pending = [];
  const drifted = [];
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const sum = hash(sql);
    if (!applied.has(file)) {
      pending.push({ file, sql, sum });
      continue;
    }
    // 已执行的迁移被改过：库里的结构和这份代码对不上，必须让人看见。
    const recorded = applied.get(file);
    if (recorded && recorded !== sum) {
      drifted.push(file);
      continue;
    }
    if (!recorded && !STATUS_ONLY) {
      await client.query("UPDATE schema_migrations SET checksum = $2 WHERE name = $1", [file, sum]);
    }
  }

  if (STATUS_ONLY) {
    console.log(`已执行 ${applied.size} 个，待执行 ${pending.length} 个。`);
    if (stale.length) console.log(`  库里有当前代码没有的迁移：${stale.join("、")}`);
    if (drifted.length) console.log(`  内容已变的迁移：${drifted.join("、")}`);
    for (const item of pending) console.log(`  待执行 ${item.file}`);
    await client.end();
    return;
  }

  if (drifted.length) {
    await client.end();
    console.error(
      `迁移文件被改过：${drifted.join("、")}\n已执行的是另一份内容。基线只能整库重建：--reset`
    );
    process.exit(1);
  }

  for (const { file, sql, sum } of pending) {
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file, sum]);
      await client.query("COMMIT");
      console.log("applied", file);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  await client.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
