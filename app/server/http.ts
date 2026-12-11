import { createReadStream, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { LibraryStore, type MediaVariant } from "./library.js";
import { zipFiles } from "./zip.js";
import { HttpError } from "./errors.js";
import { parseMultipartUpload } from "./multipart.js";

type Json = Record<string, unknown>;
const HTML_SANDBOX = "sandbox allow-scripts; default-src 'self' data: blob: https:; style-src 'unsafe-inline' 'self' https:; script-src 'unsafe-inline' 'unsafe-eval' 'self' https:; img-src 'self' data: blob: https:; font-src 'self' data: https:";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".json": "application/json; charset=utf-8",
};

function sendJson(response: ServerResponse, status: number, payload: string | Buffer, headers: OutgoingHttpHeaders = {}): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(payload);
}

function responseJson(value: unknown, publicPath: string): string {
  if (!publicPath) return JSON.stringify(value);
  return JSON.stringify(value, (key, field) => {
    if (typeof field === "string" && assetUrls.has(key) && /^\/(media|html)\//.test(field)) return publicPath + field;
    return field;
  });
}

const assetUrls = new Set(["originalUrl", "previewUrl", "thumbUrl", "htmlUrl"]);

const gzipAsync = promisify(gzip);
const MIN_GZIP_BYTES = 4 * 1024;

function acceptsGzip(header = ""): boolean {
  const weights = new Map<string, number>();
  for (const entry of header.toLowerCase().split(",")) {
    const coding = entry.trim().match(/^([\w*-]+)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/);
    if (coding) weights.set(coding[1], Number(coding[2] ?? 1));
  }
  const gzipWeight = weights.get("gzip") ?? weights.get("*") ?? 0;
  return gzipWeight > 0 && gzipWeight >= (weights.get("identity") ?? 0);
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const bare = etag.replace(/^W\//, "");
  return header.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === etag || trimmed.replace(/^W\//, "") === bare;
  });
}

async function sendItemList(request: IncomingMessage, response: ServerResponse, value: unknown, publicPath: string): Promise<void> {
  const payload = responseJson(value, publicPath);
  const etag = `"${createHash("sha256").update(payload).digest("hex").slice(0, 16)}"`;
  const headers: OutgoingHttpHeaders = {
    vary: "Accept-Encoding",
    "cache-control": "private, no-cache",
    etag,
  };
  if (etagMatches(request.headers["if-none-match"], etag)) {
    response.writeHead(304, headers);
    response.end();
    return;
  }
  if (acceptsGzip(request.headers["accept-encoding"]) && Buffer.byteLength(payload) >= MIN_GZIP_BYTES) {
    const compressed = await gzipAsync(payload, { level: 1 }).catch(() => null);
    if (compressed) {
      sendJson(response, 200, compressed, { ...headers, "content-encoding": "gzip" });
      return;
    }
  }
  sendJson(response, 200, payload, headers);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

async function body(request: IncomingMessage, limit = 90 * 1024 * 1024): Promise<Json> {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.startsWith("application/json")) throw new Error("请求必须使用 application/json。 ");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > limit) throw new Error("请求内容过大。 ");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("请求正文必须是 JSON 对象。");
  return parsed as Json;
}

// 入口已完成登录；浏览器写入只接受本站来源，挡住同站其他子域名发起的请求。
function assertSameOrigin(request: IncomingMessage, publicUrl: URL | null): void {
  const origin = request.headers.origin;
  if (origin && origin !== (publicUrl?.origin ?? `http://${request.headers.host}`)) throw new HttpError(403, "拒绝跨来源写入。");
}

function match(path: string, pattern: RegExp): RegExpMatchArray | null {
  return path.match(pattern);
}

function serveFile(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  headers: OutgoingHttpHeaders = {},
  options: { etag?: string; skipConditional?: boolean } = {},
): void {
  if (!existsSync(path)) {
    sendJson(response, 404, JSON.stringify({ error: "文件不存在。" }));
    return;
  }
  const stats = statSync(path);
  if (!stats.isFile()) {
    sendJson(response, 404, JSON.stringify({ error: "文件不存在。" }));
    return;
  }
  const etag = options.etag ?? `W/"${stats.size}-${Math.trunc(stats.mtimeMs)}"`;
  const finalHeaders: OutgoingHttpHeaders = {
    "content-type": CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
    "content-length": stats.size,
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
    etag,
    ...headers,
  };
  if (!options.skipConditional && etagMatches(request.headers["if-none-match"], etag)) {
    response.writeHead(304, {
      "cache-control": finalHeaders["cache-control"],
      etag,
    });
    response.end();
    return;
  }
  response.writeHead(200, finalHeaders);
  createReadStream(path).pipe(response);
}

export interface TasteHttpServer {
  listen(target?: number | { fd: number }): Promise<AddressInfo>;
  close(): Promise<void>;
  store: LibraryStore;
}

export function createTasteHttpServer(options: { home?: string; webRoot?: string; publicUrl?: string } = {}): TasteHttpServer {
  const publicUrl = options.publicUrl ? new URL(options.publicUrl) : null;
  const store = new LibraryStore(options.home);
  const publicPath = publicUrl?.pathname.replace(/\/+$/, "") ?? "";
  const json = (response: ServerResponse, status: number, value: unknown) =>
    sendJson(response, status, responseJson(value, publicPath));
  const webRoot = options.webRoot ?? join(process.cwd(), "dist");
  const server = createServer(async (request, response) => {
    const method = request.method ?? "GET";
    try {
      assertSameOrigin(request, publicUrl);
      const url = new URL(request.url ?? "/", "http://taste");
      const path = decodeURIComponent(url.pathname);

      const key = request.headers["idempotency-key"];
      const replyMutation = (result: { status: number; body: unknown }) => {
        if (key) response.setHeader("idempotency-key", key);
        json(response, result.status, result.body);
      };

      if (method === "POST" && path === "/api/import/uploads") {
        const parsed = await parseMultipartUpload(request, store.paths.incoming);
        try {
          const fields = { title: parsed.title, note: parsed.note, tags: parsed.tags, itemId: parsed.itemId };
          const digest = createHash("sha256").update(JSON.stringify([
            method, path, { ...fields, files: parsed.files.map((file) => [file.name, file.sha256]) },
          ])).digest("hex");
          const result = await store.importUploadsWithReceipt(
            parsed.files.map((file) => ({ name: file.name, path: file.path, sha256: file.sha256, moveFromIncoming: true })),
            fields,
            { key, digest },
          );
          replyMutation(result);
        } finally {
          rmSync(parsed.dir, { recursive: true, force: true });
        }
        return;
      }

      const input = (["POST", "PATCH"].includes(method) || (method === "DELETE" && (Number(request.headers["content-length"]) > 0 || request.headers["transfer-encoding"]))) ? await body(request) : {};
      const digest = createHash("sha256").update(JSON.stringify([method, path, input])).digest("hex");
      const mutate = (status: number, action: () => unknown) => {
        replyMutation(store.executeRequest(key, digest, () => ({ status, body: action() })));
      };
      const mutation = { key, digest };

      if (method === "GET" && path === "/api/health") {
        json(response, 200, { ok: true });
        return;
      }
      if (method === "POST" && path === "/api/assets/check-hashes") {
        const hashes = Array.isArray(input.hashes) ? input.hashes.map(String).slice(0, 500) : [];
        json(response, 200, { duplicates: store.findDuplicateHashes(hashes) });
        return;
      }
      if (method === "GET" && path === "/api/items") {
        await sendItemList(request, response, { items: store.listItems(url.searchParams.get("q") ?? "") }, publicPath);
        return;
      }
      if (method === "POST" && path === "/api/items") {
        mutate(201, () => ({ item: store.createItem(
          String(input.title ?? ""),
          String(input.note ?? ""),
          Array.isArray(input.tags) ? input.tags.map(String) : [],
        ) }));
        return;
      }
      if (method === "POST" && path === "/api/links") {
        if (typeof input.url !== "string") throw new HttpError(400, "请输入网址。");
        replyMutation(await store.addLink(input.url, {
          title: typeof input.title === "string" ? input.title : undefined,
          note: typeof input.note === "string" ? input.note : undefined,
          tags: Array.isArray(input.tags) ? input.tags.map(String) : undefined,
        }, mutation));
        return;
      }
      const recaptureMatch = match(path, /^\/api\/items\/([^/]+)\/recapture$/);
      if (method === "POST" && recaptureMatch) {
        replyMutation(await store.recaptureLink(recaptureMatch[1], mutation));
        return;
      }
      const itemMatch = match(path, /^\/api\/items\/([^/]+)$/);
      if (method === "GET" && itemMatch) {
        json(response, 200, { item: store.getItem(itemMatch[1]) });
        return;
      }
      if (method === "PATCH" && itemMatch) {
        const patch = {
          title: input.title === undefined ? undefined : String(input.title),
          note: input.note === undefined ? undefined : String(input.note),
          tags: Array.isArray(input.tags) ? input.tags.map(String) : undefined,
        };
        if (input.url === undefined) mutate(200, () => ({ item: store.updateItem(itemMatch[1], patch) }));
        else {
          if (input.url !== null && typeof input.url !== "string") throw new HttpError(400, "网址必须是文字或空值。");
          replyMutation(await store.updateItemWithWebsite(itemMatch[1], { ...patch, url: input.url }, mutation));
        }
        return;
      }
      const itemFrontMatch = match(path, /^\/api\/items\/([^/]+)\/front$/);
      if (method === "POST" && itemFrontMatch) {
        mutate(200, () => ({ items: store.bringItemToFront(itemFrontMatch[1]) }));
        return;
      }
      const itemBeforeMatch = match(path, /^\/api\/items\/([^/]+)\/before\/([^/]+)$/);
      if (method === "POST" && itemBeforeMatch) {
        mutate(200, () => ({ items: store.moveItemBefore(itemBeforeMatch[1], itemBeforeMatch[2]) }));
        return;
      }
      if (method === "POST" && path === "/api/items/reorder") {
        mutate(200, () => ({ items: store.reorderItems(Array.isArray(input.itemIds) ? input.itemIds.map(String) : []) }));
        return;
      }
      const itemTrashMatch = match(path, /^\/api\/items\/([^/]+)\/(trash|restore)$/);
      if (method === "POST" && itemTrashMatch) {
        mutate(200, () => ({ item: itemTrashMatch[2] === "trash" ? store.trashItem(itemTrashMatch[1]) : store.restoreItem(itemTrashMatch[1]) }));
        return;
      }
      const assetMatch = match(path, /^\/api\/assets\/([^/]+)$/);
      if (method === "PATCH" && assetMatch) {
        if (["x", "y", "width", "height"].every((field) => typeof input[field] === "number")) {
          mutate(200, () => ({ asset: store.updateLayout(assetMatch[1], {
            x: Number(input.x), y: Number(input.y), width: Number(input.width), height: Number(input.height),
          }) }));
        } else if (typeof input.name === "string") {
          mutate(200, () => ({ asset: store.renameAsset(assetMatch[1], String(input.name)) }));
        } else {
          const target = input.targetItemId === null || input.targetItemId === "staged" ? null : String(input.targetItemId ?? "");
          mutate(200, () => ({ asset: store.moveAsset(assetMatch[1], target || null) }));
        }
        return;
      }
      const assetCropMatch = match(path, /^\/api\/assets\/([^/]+)\/crop$/);
      if (method === "POST" && assetCropMatch) {
        const asset = await store.setAssetCrop(assetCropMatch[1], input.enabled !== false, mutation);
        replyMutation({ status: 200, body: { asset } });
        return;
      }
      const assetActionMatch = match(path, /^\/api\/assets\/([^/]+)\/(trash|restore)$/);
      if (method === "POST" && assetActionMatch) {
        mutate(200, () => ({ asset: assetActionMatch[2] === "trash" ? store.trashAsset(assetActionMatch[1]) : store.restoreAsset(assetActionMatch[1]) }));
        return;
      }
      // 导出交给浏览器下载：单个素材给原文件，多个打成一个 zip。
      if (method === "GET" && path === "/api/export") {
        const files = store.exportFiles((url.searchParams.get("ids") ?? "").split(",").filter(Boolean));
        if (files.length === 1) {
          serveFile(request, response, files[0].path, { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(files[0].name)}`, "cache-control": "no-store" }, { skipConditional: true });
          return;
        }
        const archive = zipFiles(files);
        response.writeHead(200, {
          "content-type": "application/zip",
          "content-length": archive.length,
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`Taste 导出 ${files.length} 个素材.zip`)}`,
          "cache-control": "no-store",
        });
        response.end(archive);
        return;
      }
      if (method === "GET" && path === "/api/tags") {
        json(response, 200, { tags: store.listTags() });
        return;
      }
      if (method === "GET" && path === "/api/forms") {
        json(response, 200, { forms: store.listForms() });
        return;
      }
      if (method === "POST" && path === "/api/forms") {
        mutate(201, () => ({ forms: store.addForm(String(input.name ?? ""), String(input.description ?? "")) }));
        return;
      }
      const formMatch = match(path, /^\/api\/forms\/([^/]+)$/);
      if (method === "DELETE" && formMatch) {
        mutate(200, () => ({ forms: store.removeForm(formMatch[1]) }));
        return;
      }
      if (method === "GET" && path === "/api/staged") {
        json(response, 200, { assets: store.listStaged() });
        return;
      }
      if (method === "POST" && path === "/api/staged/items") {
        mutate(201, () => ({ item: store.createItemFromStaged(
          Array.isArray(input.assetIds) ? input.assetIds.map(String) : [],
          String(input.title ?? ""),
          String(input.note ?? ""),
          Array.isArray(input.tags) ? input.tags.map(String) : [],
        ) }));
        return;
      }
      if (method === "GET" && path === "/api/trash") {
        json(response, 200, store.listTrash());
        return;
      }
      if (method === "POST" && path === "/api/trash/empty") {
        mutate(200, () => (store.emptyTrash(String(input.confirm ?? ""))));
        return;
      }

      const mediaMatch = match(path, /^\/media\/([^/]+)\/(original|preview|thumb)$/);
      if (method === "GET" && mediaMatch) {
        const variant = mediaMatch[2] as MediaVariant;
        const file = store.resolveAssetPath(mediaMatch[1], variant);
        const versionMatches = url.searchParams.get("v") === file.version;
        serveFile(
          request,
          response,
          file.path,
          {
            "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
            "cache-control": versionMatches ? "private, max-age=31536000, immutable" : "private, max-age=3600",
            ...(file.kind === "html" ? { "content-security-policy": HTML_SANDBOX } : {}),
          },
          { etag: `"${file.version}"` },
        );
        return;
      }
      const htmlMatch = match(path, /^\/html\/([^/]+)$/);
      if (method === "GET" && htmlMatch) {
        const file = store.resolveAssetPath(htmlMatch[1], "original");
        if (file.kind !== "html") throw new Error("该文件不是 HTML。 ");
        serveFile(request, response, file.path, {
          "content-security-policy": HTML_SANDBOX,
          "cache-control": "no-store",
        }, { skipConditional: true });
        return;
      }

      if (method === "GET") {
        const relative = path === "/" ? "index.html" : normalize(path).replace(/^[/\\]+/, "");
        const candidate = join(webRoot, relative);
        if (candidate.startsWith(webRoot) && existsSync(candidate) && statSync(candidate).isFile()) {
          const cacheControl = relative === "index.html"
            ? "no-store"
            : relative === "sw.js"
              ? "no-cache"
              : "public, max-age=31536000, immutable";
          serveFile(request, response, candidate, { "cache-control": cacheControl }, { skipConditional: relative === "index.html" });
          return;
        }
        const index = join(webRoot, "index.html");
        if (existsSync(index)) {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          response.end(readFileSync(index));
          return;
        }
      }
      json(response, 404, { error: "未找到。" });
    } catch (error) {
      json(response, error instanceof HttpError ? error.status : 400, { error: errorMessage(error) });
    }
  });

  return {
    store,
    listen(target = 4178) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        const done = () => {
          server.off("error", reject);
          resolve(server.address() as AddressInfo);
        };
        if (typeof target === "number") server.listen(target, "127.0.0.1", done);
        else server.listen(target, done);
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          store.close();
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}
