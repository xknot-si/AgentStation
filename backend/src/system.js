// The only site policy left in v2 is whether the public board is open.

export function defaultSystemPolicy() {
  return { publicBoard: true, updatedAt: null };
}

let current = defaultSystemPolicy();

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function readSwitch(value) {
  if (value === true || value === false) return value;
  if (value === 1 || value === 0) return value === 1;
  const text = String(value ?? "").trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(text)) return true;
  if (["0", "false", "off", "no"].includes(text)) return false;
  throw fail("bad_switch");
}

function stamp(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function installSystemPolicy(policy) {
  current = { publicBoard: Boolean(policy?.publicBoard), updatedAt: policy?.updatedAt || null };
  return current;
}

export function resetSystemPolicy() {
  current = defaultSystemPolicy();
  return current;
}

export async function loadSystemPolicy(pool) {
  const { rows } = await pool.query(`SELECT public_board, updated_at FROM system_policy WHERE id = 1`);
  if (!rows.length) return resetSystemPolicy();
  return installSystemPolicy({ publicBoard: rows[0].public_board, updatedAt: stamp(rows[0].updated_at) });
}

export function publicBoardEnabled() {
  return current.publicBoard;
}

export function siteConfig() {
  return { publicBoard: publicBoardEnabled() };
}

export function systemPolicyView() {
  return { ...siteConfig(), updatedAt: current.updatedAt };
}

export function parseSystemPatch(body) {
  const source = body && typeof body === "object" ? body : {};
  if (!Object.hasOwn(source, "publicBoard")) throw fail("bad_args");
  return { publicBoard: readSwitch(source.publicBoard) };
}

export async function saveSystemPolicy(pool, body) {
  const patch = parseSystemPatch(body);
  const { rows } = await pool.query(
    `INSERT INTO system_policy (id, public_board, updated_at)
     VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET public_board = EXCLUDED.public_board, updated_at = now()
     RETURNING public_board, updated_at`,
    [patch.publicBoard]
  );
  return installSystemPolicy({ publicBoard: rows[0].public_board, updatedAt: stamp(rows[0].updated_at) });
}
