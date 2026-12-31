// v2 only reads the v2 schema. Refuse to boot against a v1 database instead of
// failing later in the middle of a request.
export const SCHEMA_VERSION = 2;

export async function assertSchemaVersion(pool) {
  const { rows } = await pool.query("SELECT version FROM schema_version LIMIT 1");
  const version = Number(rows[0]?.version);
  if (version !== SCHEMA_VERSION) {
    throw new Error(`数据库结构版本不匹配：需要 v${SCHEMA_VERSION}，当前是 ${Number.isFinite(version) ? version : "未知"}`);
  }
  return version;
}
