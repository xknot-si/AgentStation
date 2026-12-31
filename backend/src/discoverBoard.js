import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_SITE_LOCALE, parseLocale } from "@knot/locale";
import { setDiscoverPublisher } from "./discoverPublish.js";
import { filesByIntel } from "./information.js";
import { listFacets } from "./facets.js";
import { countTodayIntel, listPublicIntel, presentIntel } from "./intel.js";
import { brandView, siteTimeZone } from "./profile.js";
import { publicBoardEnabled, siteConfig } from "./system.js";

const INTEL_SNAPSHOT_LIMIT = 60;

function publicPost(row, files) {
  return {
    role: "intel",
    ...presentIntel({ ...row, attachments: files }),
  };
}

export async function assembleDiscoverBoard(pool, meta = {}, { timeZone } = {}) {
  if (!publicBoardEnabled()) {
    return { ...meta, information: [], requests: [], facets: { categories: [], topics: [] }, counts: null };
  }
  const posts = await listPublicIntel(pool, INTEL_SNAPSHOT_LIMIT);
  const [facets, counts, files] = await Promise.all([
    listFacets(pool),
    countTodayIntel(pool, timeZone || siteTimeZone(null)).catch((error) => {
      console.error("today count failed:", error.message);
      return null;
    }),
    filesByIntel(pool, posts.map((row) => row.id)),
  ]);
  return {
    ...meta,
    information: posts.map((row) => publicPost(row, files.get(row.id) || [])),
    // Kept for the federation snapshot contract used by the hub.
    requests: [],
    facets,
    counts,
  };
}

export function discoverBoardMeta({ profile, now = () => new Date() } = {}) {
  const site = profile?.view().site;
  const stamp = now();
  return {
    version: stamp instanceof Date ? stamp.toISOString() : String(stamp),
    site: siteConfig(),
    brand: brandView(site),
    locale: parseLocale(site?.locale) || DEFAULT_SITE_LOCALE,
  };
}

export async function readDiscoverBoard(boardDir) {
  try {
    return JSON.parse(await readFile(jsonPath(boardDir), "utf8"));
  } catch {
    return null;
  }
}

function jsonPath(boardDir) {
  return path.join(boardDir, "discover.json");
}

export async function writeDiscoverBoard(env) {
  const timeZone = env.timeZone ? env.timeZone() : undefined;
  const board = await assembleDiscoverBoard(env.pool, env.meta ? env.meta() : {}, { timeZone });
  const dest = jsonPath(env.boardDir);
  const tmp = `${dest}.${randomUUID()}.tmp`;
  await mkdir(env.boardDir, { recursive: true });
  await writeFile(tmp, JSON.stringify(board));
  await rename(tmp, dest);
  return board;
}

let dirty = false;
let wait = null;
let chain = Promise.resolve();

export function scheduleDiscoverWrite(env) {
  dirty = true;
  if (wait) return;
  wait = setTimeout(() => {
    wait = null;
    const run = async () => {
      while (dirty) {
        dirty = false;
        await writeDiscoverBoard(env);
      }
    };
    chain = chain.then(run).catch((error) => console.error(error));
  }, 200);
  wait.unref?.();
}

export function bindDiscoverBoard({ pool, uploadDir, boardDir, profile }) {
  const env = {
    pool,
    uploadDir,
    boardDir: path.resolve(boardDir || process.env.DISCOVER_BOARD_DIR || path.join(uploadDir, "board")),
    meta: () => discoverBoardMeta({ profile }),
    timeZone: () => siteTimeZone(profile?.view?.().site),
  };
  setDiscoverPublisher(() => scheduleDiscoverWrite(env));
  scheduleDiscoverWrite(env);
  return {
    dir: env.boardDir,
    read: () => readDiscoverBoard(env.boardDir),
    file: async () => {
      const file = jsonPath(env.boardDir);
      try {
        await access(file);
      } catch {
        await writeDiscoverBoard(env);
      }
      return file;
    },
  };
}
