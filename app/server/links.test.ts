import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createTasteHttpServer } from "./http.js";
import { LibraryStore, type ItemRecord } from "./library.js";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF6sAAAAASUVORK5CYII=";

test("website URLs are normalized, searchable, and rejected before connecting to restricted destinations", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "taste-url-"));
  const server = createTasteHttpServer({ home });
  t.after(async () => {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { port } = await server.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const send = (path: string, body: object, method = "POST") => fetch(base + path, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const lookups: string[] = [];
  t.mock.method(dns, "lookup", async (hostname: string) => {
    lookups.push(hostname);
    if (hostname === "mixed.example") return [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.7", family: 4 }];
    return [];
  });
  for (const url of [
    "file:///etc/hosts", "ftp://example.org", "http://localhost.", "http://a.localhost",
    "http://127.1", "http://0x7f000001", "http://10.0.0.1", "http://172.31.0.1", "http://192.168.1.1",
    "http://169.254.169.254", "http://100.64.0.1", "http://[::1]", "http://[::ffff:127.0.0.1]",
    "http://[fe80::1]", "http://[fd00::1]", "http://mixed.example",
  ]) {
    const rejected = await send("/api/links", { url });
    assert.equal(rejected.status, 400, url);
  }
  assert.deepEqual(lookups, ["mixed.example"]);
  assert.deepEqual(server.store.listItems(), []);

  const added = await send("/api/links", { url: "HTTPS://WALL.EXAMPLE/design///?v=1#part", title: "灵感", note: "留白", tags: ["版式"] });
  assert.equal(added.status, 201);
  const first = await added.json() as { item: ItemRecord; warning: string };
  assert.match(first.warning, /网站截图失败/);
  assert.equal(first.item.url, "https://wall.example/design?v=1");
  assert.deepEqual(first.item.assets, []);
  assert.deepEqual(first.item.tags, ["版式"]);
  assert.equal(first.item.note, "留白");
  assert.equal(first.item.title, "灵感");
  const search = await (await fetch(base + "/api/items?q=wall.example")).json() as { items: ItemRecord[] };
  assert.deepEqual(search.items.map(({ id }) => id), [first.item.id]);

  const duplicateUrl = "https://wall.example/design/#different";
  const distinct = await send("/api/links", { url: duplicateUrl });
  assert.equal(distinct.status, 201);
  const second = await distinct.json() as { item: ItemRecord };
  assert.equal(second.item.title, "wall.example");
  const repeated = await send("/api/links", { url: "https://wall.example/design/?v=1#different" });
  assert.equal(repeated.status, 409);
  assert.match(await repeated.text(), new RegExp(first.item.id));

  const secondPath = `/api/items/${second.item.id}`;
  assert.equal((await send(secondPath, { url: first.item.url }, "PATCH")).status, 409);
  assert.equal((await send(secondPath, { url: "http://mixed.example" }, "PATCH")).status, 400);
  const edited = await send(secondPath, { url: "HTTPS://CHANGED.EXAMPLE/after/#part" }, "PATCH");
  assert.equal(edited.status, 200);
  assert.equal(server.store.getItem(second.item.id).url, "https://changed.example/after");
  assert.equal((await send(secondPath, { url: "" }, "PATCH")).status, 200);
  assert.equal(server.store.getItem(second.item.id).url, null);

  const firstPath = `/api/items/${first.item.id}`;
  assert.equal((await send(firstPath + "/trash", {})).status, 200);
  const readded = await send("/api/links", { url: first.item.url });
  assert.equal(readded.status, 201);
  const restored = await send(firstPath + "/restore", {});
  assert.equal(restored.status, 409);
  assert.equal(server.store.getItem(first.item.id).state, "trash");
});

test("capture cleanup failure preserves the saved link and its receipt", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "taste-link-cleanup-"));
  const store = new LibraryStore(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  t.mock.method(dns, "lookup", async () => []);
  const cleanup = t.mock.method(fs, "rm", async () => {
    throw Object.assign(new Error("directory not empty"), { code: "ENOTEMPTY" });
  });
  const warning = t.mock.method(console, "warn", () => {});
  const url = "https://capture.example/design";
  const request = { key: randomUUID(), digest: url };
  const saved = await store.addLink(url, {}, request);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(saved.status, 201);
  assert.deepEqual(await store.addLink(url, {}, request), saved);
  assert.deepEqual(store.listItems().map((item) => item.url), [url]);
});

test("Chrome captures a public destination through the proxy, and recapture replaces only the prior screenshot", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "taste-capture-"));
  const server = createTasteHttpServer({ home });
  const publicAddress = "93.184.216.34";
  let color = "navy";
  let pageMissing = true;
  let privateRequests = 0;
  let screenshotRequests = 0;
  const fixture = http.createServer((request, response) => {
    if (request.url === "/private") {
      privateRequests += 1;
      return void response.end("private fixture");
    }
    if (request.url === "/redirect") {
      return void response.writeHead(302, { location: `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/private` }).end();
    }
    if (request.url?.split("?")[0] !== "/design") return void response.writeHead(404).end();
    screenshotRequests += 1;
    const writer = new DatabaseSync(join(home, "db", "taste.sqlite"));
    try {
      writer.exec("BEGIN IMMEDIATE; ROLLBACK");
    } finally {
      writer.close();
    }
    if (pageMissing) return void response.writeHead(503).end("Try later");
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <title>Local Web Design</title><style>body{background:${color};color:white}h1{margin:10vh 10vw}</style>
      <h1>Website fixture</h1><img src="http://127.0.0.1:${(fixture.address() as AddressInfo).port}/private">`);
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await server.close();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  const actualRequest = http.request;
  // Route only the proxy's verified public connection to the local HTTP fixture.
  t.mock.method(http, "request", (options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
    assert.equal(options.hostname, publicAddress);
    return actualRequest({ ...options, hostname: "127.0.0.1", port: (fixture.address() as AddressInfo).port }, callback);
  });
  t.mock.method(dns, "lookup", async (hostname: string) => hostname === "capture.example"
    ? [{ address: publicAddress, family: 4 }] : []);

  const { port } = await server.listen(0);
  const write = async (path: string, body: object, key = randomUUID()) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
    });
    assert.ok(response.ok, await response.clone().text());
    assert.equal(response.headers.get("idempotency-key"), key);
    return response.json() as Promise<{ item: ItemRecord; warning?: string }>;
  };
  const url = "http://capture.example/design";
  const failed = await write("/api/links", { url });
  assert.match(failed.warning ?? "", /网站截图失败/);
  assert.deepEqual(failed.item.assets, []);
  assert.match((await write("/api/links", { url: "http://capture.example/redirect" })).warning ?? "", /网站截图失败/);

  pageMissing = false;
  const recapture = `/api/items/${failed.item.id}/recapture`;
  const recovered = await write(recapture, {});
  assert.equal(recovered.warning, undefined);
  const [oldCapture] = recovered.item.assets;
  assert.deepEqual([oldCapture.kind, oldCapture.width, oldCapture.height, oldCapture.hasPreview], ["image", 1440, 900, true]);
  // 页面四周是纯色留白，网站截图仍保持完整首屏，不做自动去边。
  assert.equal(oldCapture.crop, null);
  const form = new FormData();
  form.append("itemId", failed.item.id);
  form.append("files", new Blob([Buffer.from(PIXEL, "base64")]), "manual.png");
  const uploaded = await fetch(`http://127.0.0.1:${port}/api/import/uploads`, { method: "POST", body: form });
  assert.ok(uploaded.ok, await uploaded.clone().text());
  const manual = await uploaded.json() as { item: { assets: Array<{ id: string; name: string }> } };
  const manualId = manual.item.assets.find(({ name }) => name === "manual.png")?.id;
  assert.ok(manualId);

  color = "purple";
  const key = randomUUID();
  const replaced = await write(recapture, {}, key);
  const [newCapture, manualAsset] = replaced.item.assets;
  assert.equal(replaced.item.coverAssetId, newCapture.id);
  assert.notEqual(newCapture.id, oldCapture.id);
  assert.deepEqual([newCapture.x, newCapture.y], [oldCapture.x, oldCapture.y]);
  assert.equal(manualAsset.id, manualId);
  assert.deepEqual(server.store.listTrash().assets.map(({ id }) => id), [oldCapture.id]);
  assert.equal(screenshotRequests, 3);
  assert.deepEqual(await write(recapture, {}, key), replaced);
  assert.equal(screenshotRequests, 3);
  assert.equal(server.store.restoreAsset(oldCapture.id).itemId, failed.item.id);
  assert.equal(server.store.getItem(failed.item.id).coverAssetId, newCapture.id);
  assert.equal(newCapture.crop, null);

  const unchanged = await write(recapture, {});
  assert.match(unchanged.warning ?? "", /完全相同/);
  assert.equal(unchanged.item.coverAssetId, newCapture.id);
  assert.deepEqual(server.store.listTrash().assets, []);

  color = "teal";
  const titled = await write("/api/links", { url: "http://capture.example/design?second" });
  assert.equal(titled.warning, undefined);
  assert.equal(titled.item.title, "Local Web Design");
  assert.equal(privateRequests, 0);
  assert.deepEqual(readdirSync(join(home, ".incoming")), []);
});

test("opening a library without website columns preserves its content and files", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-legacy-url-"));
  try {
    const original = new LibraryStore(home);
    const saved = await original.importUploads([{ name: "pixel.png", data: PIXEL }], { title: "旧素材", note: "旧备注", tags: ["版式"] });
    original.close();
    const oldDb = new DatabaseSync(join(home, "db", "taste.sqlite"));
    oldDb.exec("DROP INDEX idx_items_active_url; ALTER TABLE items DROP COLUMN capture_asset_id; ALTER TABLE items DROP COLUMN url");
    oldDb.close();
    const migrated = new LibraryStore(home);
    try {
      assert.deepEqual(migrated.getItem(saved.id), saved);
      assert.deepEqual(migrated.listItems("旧备注"), [saved]);
      assert.equal(migrated.getItem(saved.id).url, null);
      assert.match(migrated.resolveAssetPath(saved.assets[0].id, "original").path, /pixel\.png$/);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
