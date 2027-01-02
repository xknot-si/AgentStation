#!/usr/bin/env node
// 判定部署后的“内网可访问”里程碑。
//
// 输出：
//   LOCAL_ONLY       只监听回环地址，内网设备访问不到
//   LAN_READY <url>  通过某个局域网 IPv4 地址访问 /api/health 成功（可多行）
//   LAN_UNAVAILABLE  已监听非回环地址，但没有局域网地址能探活
//
// 这是实例自己的局域网地址自检；不发公网请求，也不修改任何配置。
import http from "node:http";
import https from "node:https";
import os from "node:os";
import { invokedDirectly } from "./lib/main-module.mjs";

function argValue(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  return value === undefined || value.startsWith("--") ? fallback : value;
}

export function isLoopbackBind(host) {
  const value = String(host || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return value === "localhost" || value === "::1" || /^127\./.test(value);
}

function isPrivateIPv4(address) {
  const parts = String(address || "").split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function originScope(origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return "invalid";
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || /^127\./.test(host)) return "loopback";
  if (
    isPrivateIPv4(host) ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa") ||
    (host.includes(":") && (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")))
  ) {
    return "lan";
  }
  return "public";
}

export function lanIPv4Addresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue;
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (!isPrivateIPv4(entry.address)) continue;
      if (!out.includes(entry.address)) out.push(entry.address);
    }
  }
  return out;
}

function probeHealth(origin, timeoutMs) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL("/api/health", origin);
    } catch {
      resolve(false);
      return;
    }
    const client = target.protocol === "https:" ? https : http;
    const request = client.get(
      target,
      { headers: { Accept: "application/json" }, timeout: timeoutMs },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          resolve(false);
          return;
        }
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          if (raw.length < 64 * 1024) raw += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(raw).ok === true);
          } catch {
            resolve(false);
          }
        });
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
  });
}

export async function probeLanUrls({ port, addresses = lanIPv4Addresses(), timeoutMs = 1200 } = {}) {
  const urls = [];
  for (const address of addresses) {
    const origin = `http://${address}:${port}`;
    if (await probeHealth(origin, timeoutMs)) urls.push(`${origin}/`);
  }
  return urls;
}

export async function runLanStatus({
  bindHost,
  port,
  origin = "",
  addresses = lanIPv4Addresses(),
  timeoutMs = 1200,
} = {}) {
  if (isLoopbackBind(bindHost)) return { localOnly: true, urls: [] };
  if (origin && originScope(origin) === "lan") {
    const healthy = await probeHealth(origin, timeoutMs);
    let shown = origin;
    try {
      shown = new URL(origin).origin;
    } catch {
      // 配置校验会报格式错误；这里只把探活失败当成未达成。
    }
    return { localOnly: false, urls: healthy ? [`${shown}/`] : [] };
  }
  return { localOnly: false, urls: await probeLanUrls({ port, addresses, timeoutMs }) };
}

async function main(argv = process.argv.slice(2)) {
  const bindHost = argValue(argv, "--bind-host", process.env.KNOT_BIND_HOST || "127.0.0.1");
  const port = argValue(argv, "--port", process.env.KNOT_PORT || "8080");
  const origin = argValue(argv, "--origin", process.env.KNOT_PUBLIC_ORIGIN || "");
  const timeoutMs = Number(argValue(argv, "--timeout-ms", "1200")) || 1200;
  const result = await runLanStatus({ bindHost, port, origin, timeoutMs });
  if (result.localOnly) {
    console.log("LOCAL_ONLY");
    return 0;
  }
  if (!result.urls.length) {
    console.log("LAN_UNAVAILABLE");
    return 1;
  }
  for (const url of result.urls) console.log(`LAN_READY ${url}`);
  return 0;
}

if (invokedDirectly(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
