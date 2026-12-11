import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createTasteHttpServer } from "./http.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

async function fixture(run: (root: string, start: () => Promise<{ server: ReturnType<typeof createTasteHttpServer>; base: string }>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "taste-access-"));
  const servers: Array<ReturnType<typeof createTasteHttpServer>> = [];
  const start = async () => {
    const server = createTasteHttpServer({ home: join(root, "runtime") });
    const address = await server.listen(0);
    servers.push(server);
    const close = server.close;
    server.close = async () => {
      servers.splice(servers.indexOf(server), 1);
      return close();
    };
    return { server, base: `http://127.0.0.1:${address.port}` };
  };
  try { await run(root, start); }
  finally { for (const server of [...servers]) { try { await server.close(); } catch { /* explicitly closed for restart */ } } rmSync(root, { recursive: true, force: true }); }
}

function send(base: string, path: string, key: string, input: unknown = {}) {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(input) });
}

function upload(base: string, key: string, name: string, data: Buffer) {
  const form = new FormData();
  form.append("files", new Blob([data]), name);
  return fetch(base + "/api/import/uploads", { method: "POST", headers: { "idempotency-key": key }, body: form });
}

test("persistent receipts survive restart, concurrent retries share one write, changed body or path conflict", async () => {
  await fixture(async (_root, start) => {
    const first = await start();
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 4 }, () => send(first.base, "/api/items", key, { title: "只创建一次" })));
    const results = await Promise.all(responses.map((response) => response.json()));
    for (const response of responses) { assert.equal(response.status, 201); assert.equal(response.headers.get("idempotency-key"), key); }
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.equal(first.server.store.listItems().length, 1);
    await first.server.close();
    const { base, server } = await start();
    assert.deepEqual(await (await send(base, "/api/items", key, { title: "只创建一次" })).json(), results[0]);
    assert.equal((await send(base, "/api/items", key, { title: "别的内容" })).status, 409);
    assert.equal((await send(base, "/api/forms", key, { title: "只创建一次" })).status, 409);
    assert.equal(server.store.listItems().length, 1);
    assert.equal((await send(base, "/api/items", "not-a-uuid")).status, 400);
    const failedKey = randomUUID();
    assert.equal((await send(base, "/api/forms", failedKey, { name: "" })).status, 400);
    assert.equal((await send(base, "/api/forms", failedKey, { name: "新形态" })).status, 201);
  });
});

test("receipt failure rolls back database and imported/purged files; replay does not delete newer trash", async () => {
  await fixture(async (root, start) => {
    const { base, server } = await start();
    const db = new DatabaseSync(join(root, "runtime/db/taste.sqlite"));
    const failReceipts = () => db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON request_receipts BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;");
    const allowReceipts = () => db.exec("DROP TRIGGER fail_receipt");
    try {
      failReceipts();
      assert.equal((await upload(base, randomUUID(), "source.png", PNG)).status, 400);
      assert.equal(server.store.listItems().length, 0);
      assert.equal(readdirSync(join(root, "runtime/files")).length, 0);
      assert.equal(readdirSync(join(root, "runtime/previews")).length, 0);
      allowReceipts();
      const key = randomUUID();
      const imported = await (await upload(base, key, "source.png", PNG)).json() as { item: { id: string; assets: Array<{ id: string }> } };
      assert.deepEqual(await (await upload(base, key, "source.png", PNG)).json(), imported);
      assert.equal(server.store.listItems().length, 1);
      const assetId = imported.item.assets[0].id;
      const original = server.store.resolveAssetPath(assetId, "original").path;
      server.store.trashItem(imported.item.id);
      failReceipts();
      assert.equal((await send(base, "/api/trash/empty", randomUUID(), { confirm: "DELETE" })).status, 400);
      assert.equal(existsSync(original), true);
      assert.equal(server.store.listTrash().items.length, 1);
      allowReceipts();
      const purgeKey = randomUUID();
      const purged = await (await send(base, "/api/trash/empty", purgeKey, { confirm: "DELETE" })).json();
      assert.equal(existsSync(original), false);
      const later = server.store.createItem("后来的废纸篓");
      server.store.trashItem(later.id);
      assert.deepEqual(await (await send(base, "/api/trash/empty", purgeKey, { confirm: "DELETE" })).json(), purged);
      assert.equal(server.store.listTrash().items.length, 1);
    } finally { db.close(); }
  });
});

test("HTML originals and viewer routes both sandbox active content", async () => {
  await fixture(async (_root, start) => {
    const { base } = await start();
    const uploaded = await upload(base, randomUUID(), "reference.html", Buffer.from("<h1>Reference</h1>"));
    const result = await uploaded.json() as { item: { assets: Array<{ id: string }> } };
    assert.equal(uploaded.status, 201);
    for (const path of [`/html/${result.item.assets[0].id}`, `/media/${result.item.assets[0].id}/original`]) {
      const response = await fetch(base + path);
      assert.equal(response.status, 200);
      const policy = response.headers.get("content-security-policy")!;
      assert.match(policy, /sandbox allow-scripts;/);
      assert.ok(!policy.includes("allow-same-origin"));
    }
  });
});

test("a saved import receipt is presented at the current public URL after moving to a subpath", async () => {
  const home = mkdtempSync(join(tmpdir(), "taste-subpath-"));
  const key = randomUUID();
  try {
    for (const prefix of ["", "/taste"]) {
      const server = createTasteHttpServer({ home, publicUrl: "https://lab.example" + prefix });
      try {
        const address = await server.listen(0);
        const result = await upload("http://127.0.0.1:" + address.port, key, "reference.html", Buffer.from("<p>Reference</p>"));
        assert.equal(result.status, 201);
        const { item } = await result.json();
        const asset = item.assets[0];
        assert.ok(asset.originalUrl.startsWith(prefix + "/media/"));
        assert.equal(asset.htmlUrl, prefix + "/html/" + asset.id);
        assert.equal(server.store.listItems().length, 1);
      } finally {
        await server.close();
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
