import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  isLoopbackBind,
  lanIPv4Addresses,
  originScope,
  probeLanUrls,
  runLanStatus,
} from "./lan-status.mjs";

test("回环绑定与网络绑定能区分", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "[::1]"]) {
    assert.equal(isLoopbackBind(host), true, host);
  }
  for (const host of ["0.0.0.0", "192.168.3.33", "::"]) {
    assert.equal(isLoopbackBind(host), false, host);
  }
});

test("局域网地址只取非回环的私有 IPv4", () => {
  const addresses = lanIPv4Addresses({
    lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    en0: [{ family: "IPv4", internal: false, address: "192.168.3.33" }],
    utun3: [{ family: 4, internal: false, address: "10.8.0.2" }],
    en1: [{ family: "IPv4", internal: false, address: "169.254.1.2" }],
    en2: [{ family: "IPv6", internal: false, address: "fe80::1" }],
  });
  assert.deepEqual(addresses.sort(), ["10.8.0.2", "192.168.3.33"]);
});

test("识别访问地址是回环、局域网还是公网", () => {
  assert.equal(originScope("http://127.0.0.1:8081"), "loopback");
  assert.equal(originScope("http://192.168.3.33:8081"), "lan");
  assert.equal(originScope("http://bot00.local:8081"), "lan");
  assert.equal(originScope("https://taiwan.xknot.si"), "public");
  assert.equal(originScope("not a url"), "invalid");
});

test("探活只把返回 ok=true 的地址算作 LAN READY", async () => {
  const server = http.createServer((request, response) => {
    if (request.url === "/api/health") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"ok":true}');
    } else {
      response.writeHead(404);
      response.end("no");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const urls = await probeLanUrls({ port, addresses: ["127.0.0.1"], timeoutMs: 500 });
    assert.deepEqual(urls, [`http://127.0.0.1:${port}/`]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("只监听回环时明确返回 LOCAL_ONLY", async () => {
  assert.deepEqual(await runLanStatus({ bindHost: "127.0.0.1", port: 1, addresses: ["192.0.2.1"] }), {
    localOnly: true,
    urls: [],
  });
});

test("配置了错误的内网地址时不会用其他网卡地址冒充达成", async () => {
  const result = await runLanStatus({
    bindHost: "0.0.0.0",
    port: 1,
    origin: "http://192.0.2.1:1",
    addresses: ["192.168.3.33"],
    timeoutMs: 80,
  });
  assert.deepEqual(result, { localOnly: false, urls: [] });
});
