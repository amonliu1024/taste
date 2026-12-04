import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { convertToJpeg, createPreview, createWebsitePreview, detectContentCrop, readImageDimensions, type CropBox } from "./preview.js";
import { HttpError } from "./auth.js";
import { normalizeWebsite, resolveWebsite } from "./capture-network.js";
import { ensureRuntime, getRuntimePaths, type RuntimePaths } from "./runtime.js";

// 画布尺寸上限：双击还原原始尺寸时，长边上万像素的原图也要能完整落到画布上。
const MAX_CANVAS_SIZE = 12000;

const CURRENT_SCHEMA = `
      CREATE TABLE IF NOT EXISTS request_receipts (
        id TEXT PRIMARY KEY,
        client TEXT NOT NULL,
        digest TEXT NOT NULL,
        result TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        url TEXT,
        capture_asset_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('active', 'trash')) DEFAULT 'active',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
        previous_item_id TEXT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'html')),
        state TEXT NOT NULL CHECK (state IN ('active', 'staged', 'trash')) DEFAULT 'active',
        storage_path TEXT NOT NULL,
        preview_path TEXT,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL UNIQUE,
        width INTEGER,
        height INTEGER,
        crop_x INTEGER,
        crop_y INTEGER,
        crop_width INTEGER,
        crop_height INTEGER,
        crop_disabled INTEGER NOT NULL DEFAULT 0,
        x REAL NOT NULL DEFAULT 0,
        y REAL NOT NULL DEFAULT 0,
        canvas_width REAL NOT NULL DEFAULT 420,
        canvas_height REAL NOT NULL DEFAULT 300,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tags (
        name TEXT PRIMARY KEY COLLATE NOCASE
      );
      CREATE TABLE IF NOT EXISTS forms (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS item_tags (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        tag_name TEXT NOT NULL REFERENCES tags(name) ON DELETE CASCADE,
        PRIMARY KEY (item_id, tag_name)
      );
      CREATE INDEX IF NOT EXISTS idx_items_state_updated ON items(state, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_assets_item_state ON assets(item_id, state);
      CREATE INDEX IF NOT EXISTS idx_assets_state_updated ON assets(state, updated_at DESC);
`;

export type AssetKind = "image" | "html";
export type AssetState = "active" | "staged" | "trash";
export type ItemState = "active" | "trash";

export interface AssetRecord {
  id: string;
  itemId: string | null;
  previousItemId: string | null;
  name: string;
  kind: AssetKind;
  state: AssetState;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  // 自动检测出的内容区域（原图像素坐标）；null 表示按整张图显示。
  crop: CropBox | null;
  x: number;
  y: number;
  canvasWidth: number;
  canvasHeight: number;
  hasPreview: boolean;
  createdAt: string;
  updatedAt: string;
  originalUrl: string;
  previewUrl: string;
  htmlUrl: string | null;
}

export interface ItemRecord {
  id: string;
  title: string;
  note: string;
  url: string | null;
  tags: string[];
  state: ItemState;
  coverAssetId: string | null;
  assets: AssetRecord[];
  createdAt: string;
  updatedAt: string;
}

// 形态是内容组的一级分类。清单存库、可增删，Agent 通过 `taste forms` 读取当前词汇。
export interface FormRecord {
  name: string;
  description: string;
  count: number;
}

// 首次建库时的默认形态（名称、说明、顺序即首页目录顺序）。
const DEFAULT_FORMS: Array<[string, string]> = [
  ["网页", "官网、落地页、作品集、网站内页"],
  ["App", "手机界面、应用商店截图"],
  ["软件界面", "桌面或 Web 工具界面：编辑器、聊天工作台、终端、日历应用"],
  ["仪表盘", "B 端后台、数据看板、管理系统"],
  ["组件", "单个控件、卡片、菜单、输入框、动效片段"],
  ["版式", "看字、图、留白怎么排：海报、杂志、幻灯片、票据、邮票、简历、折页；遮住文字就不剩什么的归这里"],
  ["图解", "看概念、结构、流程怎么画清楚：架构图、流程图、信息图、户型图、学习路线"],
  ["画面", "看画面本身：插画、摄影、3D、AI 生成图、游戏场景；遮住文字仍值得留的海报也归这里"],
  ["字体", "字体样张、字效、标题字设计"],
  ["图标", "图标集、符号体系"],
  ["工业设计", "硬件、实体产品设计"],
];

interface ImportSource {
  path: string;
  name: string;
}

interface MutationRequest {
  key: string | string[] | undefined;
  client: string;
  digest: string;
}

interface MutationResult {
  status: number;
  body: unknown;
}

interface ItemFields {
  title?: string;
  note?: string;
  tags?: string[];
}

type ItemPatch = ItemFields & { url?: string | null };

class DuplicateAssetError extends Error {
  constructor(name: string, readonly assetId: string) {
    super(`重复文件已存在：${name}（文件 ${assetId}）`);
  }
}

interface PreparedAsset {
  id: string;
  source: ImportSource;
  kind: AssetKind;
  sha256: string;
  size: number;
  incomingFile: string;
  incomingPreview: string | null;
  finalDir: string;
  finalFile: string;
  finalPreview: string | null;
  width: number | null;
  height: number | null;
  crop: CropBox | null;
  x: number;
  y: number;
  canvasWidth: number;
  canvasHeight: number;
}

type DbRow = Record<string, unknown>;

const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp", ".avif"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);
// 导入时转成 JPEG 再保存的格式；去重仍按来源文件哈希判断。
const CONVERT_EXTENSIONS = new Set([".heic", ".heif"]);

function now(): string {
  return new Date().toISOString();
}

function cleanName(name: string): string {
  const value = basename(name).replace(/[\u0000-\u001f]/g, "").trim();
  return value || "untitled";
}

function kindFor(name: string): AssetKind {
  const extension = extname(name).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension) || CONVERT_EXTENSIONS.has(extension)) return "image";
  if (HTML_EXTENSIONS.has(extension)) return "html";
  throw new Error(`不支持的文件：${name}。Taste 只接收图片和单体 HTML。`);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
}

export class LibraryStore {
  readonly paths: RuntimePaths;
  private readonly db: DatabaseSync;
  private effects: { rollback: Array<() => void>; commit: Array<() => void> } | null = null;

  constructor(homeOverride?: string) {
    this.paths = ensureRuntime(getRuntimePaths(homeOverride));
    this.db = new DatabaseSync(this.paths.db);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.initialize();
  }

  close(): void {
    this.db.close();
  }

  executeRequest(key: MutationRequest["key"], client: string, digest: string, action: () => MutationResult, atomic = false): MutationResult {
    if (key === undefined && !atomic) return action();
    this.db.exec("BEGIN IMMEDIATE");
    const effects = { rollback: [] as Array<() => void>, commit: [] as Array<() => void> };
    this.effects = effects;
    let result: MutationResult;
    try {
      const previous = this.requestReceipt({ key, client, digest });
      if (previous) result = previous;
      else {
        result = action();
        if (typeof key === "string") {
          this.db.prepare("INSERT INTO request_receipts (id, client, digest, result, created_at) VALUES (?, ?, ?, ?, ?)")
            .run(key, client, digest, JSON.stringify(result), now());
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      for (const undo of effects.rollback.reverse()) undo();
      throw error;
    } finally {
      this.effects = null;
    }
    // Committed data and its receipt remain authoritative even if orphan-file cleanup fails.
    for (const cleanup of effects.commit) {
      try { cleanup(); } catch { /* The unreferenced files stay under .incoming for maintenance. */ }
    }
    return result;
  }

  private requestReceipt({ key, client, digest }: MutationRequest): MutationResult | undefined {
    if (key === undefined) return;
    if (typeof key !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
      throw new HttpError(400, "请求编号必须是 UUID。");
    }
    const previous = this.db.prepare("SELECT client, digest, result FROM request_receipts WHERE id = ?").get(key) as DbRow | undefined;
    if (!previous) return;
    if (previous.client !== client || previous.digest !== digest) throw new HttpError(409, "请求编号已用于其他客户端或其他内容，请使用新编号。");
    return JSON.parse(String(previous.result)) as MutationResult;
  }

  private initialize(): void {
    const formsExist = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'forms'").get();
    this.db.exec(CURRENT_SCHEMA);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const columns = this.db.prepare("PRAGMA table_info(items)").all();
      if (!columns.some((column) => column.name === "url")) this.db.exec("ALTER TABLE items ADD COLUMN url TEXT");
      if (!columns.some((column) => column.name === "capture_asset_id")) this.db.exec("ALTER TABLE items ADD COLUMN capture_asset_id TEXT");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_items_active_url ON items(url) WHERE state = 'active' AND url IS NOT NULL");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (!formsExist) {
      const insert = this.db.prepare("INSERT INTO forms (name, description, position) VALUES (?, ?, ?)");
      DEFAULT_FORMS.forEach(([name, description], index) => insert.run(name, description, index + 1));
    }
  }

  private absolute(stored: unknown): string {
    return join(this.paths.home, String(stored));
  }

  private stored(path: string): string {
    return relative(this.paths.home, path);
  }

  listItems(query = "", state: ItemState = "active"): ItemRecord[] {
    const needle = query.trim().toLowerCase();
    const rows = this.db.prepare(`
      SELECT DISTINCT i.* FROM items i
      LEFT JOIN item_tags it ON it.item_id = i.id
      WHERE i.state = ?
        AND (? = '' OR lower(i.title) LIKE ? OR lower(i.note) LIKE ? OR lower(it.tag_name) LIKE ? OR lower(i.url) LIKE ?)
      ORDER BY i.sort_order DESC, i.updated_at DESC
    `).all(state, needle, `%${needle}%`, `%${needle}%`, `%${needle}%`, `%${needle}%`) as DbRow[];
    return rows.map((row) => this.hydrateItem(row));
  }

  getItem(id: string): ItemRecord {
    const row = this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as DbRow | undefined;
    if (!row) throw new Error("内容组不存在。 ");
    return this.hydrateItem(row);
  }

  // 当前内容组正在使用的标签及使用次数，供 Agent 导入时复用既有词汇。
  listTags(): Array<{ name: string; count: number }> {
    return (this.db.prepare(`
      SELECT item_tags.tag_name AS name, COUNT(*) AS count FROM item_tags
      JOIN items ON items.id = item_tags.item_id AND items.state = 'active'
      GROUP BY item_tags.tag_name ORDER BY count DESC, name COLLATE NOCASE
    `).all() as DbRow[]).map((row) => ({ name: String(row.name), count: Number(row.count) }));
  }

  // 形态清单按 position 排序，count 统计使用该形态标签的活跃内容组数。
  listForms(): FormRecord[] {
    return (this.db.prepare(`
      SELECT f.name AS name, f.description AS description, (
        SELECT COUNT(*) FROM item_tags
        JOIN items ON items.id = item_tags.item_id AND items.state = 'active'
        WHERE item_tags.tag_name = f.name
      ) AS count
      FROM forms f ORDER BY f.position, f.name COLLATE NOCASE
    `).all() as DbRow[]).map((row) => ({ name: String(row.name), description: String(row.description), count: Number(row.count) }));
  }

  addForm(name: string, description = ""): FormRecord[] {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("形态名称不能为空。 ");
    if (this.db.prepare("SELECT 1 FROM forms WHERE name = ?").get(trimmed)) throw new Error(`形态「${trimmed}」已存在。 `);
    const next = this.db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM forms").get() as DbRow;
    this.db.prepare("INSERT INTO forms (name, description, position) VALUES (?, ?, ?)").run(trimmed, description.trim(), Number(next.next));
    return this.listForms();
  }

  // 只移出形态清单，不删内容组上的同名标签；需要清理时用 updateItem 改标签。
  removeForm(name: string): FormRecord[] {
    const result = this.db.prepare("DELETE FROM forms WHERE name = ?").run(name.trim());
    if (Number(result.changes) === 0) throw new Error(`形态「${name.trim()}」不存在。 `);
    return this.listForms();
  }

  listStaged(): AssetRecord[] {
    return (this.db.prepare("SELECT * FROM assets WHERE state = 'staged' ORDER BY updated_at DESC").all() as DbRow[])
      .map((row) => this.hydrateAsset(row));
  }

  listTrash(): { items: ItemRecord[]; assets: AssetRecord[] } {
    return {
      items: this.listItems("", "trash"),
      assets: (this.db.prepare("SELECT * FROM assets WHERE state = 'trash' ORDER BY updated_at DESC").all() as DbRow[])
        .map((row) => this.hydrateAsset(row)),
    };
  }

  importUploads(files: Array<{ name: string; data: string }>, options: { title?: string; note?: string; tags?: string[]; itemId?: string } = {}): ItemRecord {
    if (files.length === 0) throw new Error("至少需要一个文件。 ");
    const uploadDir = join(this.paths.incoming, `upload-${randomUUID()}`);
    mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
    try {
      const sources = files.map((file, index) => {
        const name = cleanName(file.name);
        const path = join(uploadDir, `${index}-${name}`);
        writeFileSync(path, Buffer.from(file.data, "base64"), { mode: 0o600 });
        return { path, name };
      });
      return this.importSources(sources, options);
    } finally {
      rmSync(uploadDir, { recursive: true, force: true });
    }
  }

  createItem(title = "", note = "", tags: string[] = []): ItemRecord {
    return this.insertItem(title, note, tags, null);
  }

  private insertItem(title: string, note: string, tags: string[], url: string | null): ItemRecord {
    const id = randomUUID();
    const timestamp = now();
    this.db.exec("SAVEPOINT library_write");
    try {
      if (url) this.assertUniqueUrl(url);
      this.db.prepare("INSERT INTO items (id, title, note, url, state, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)")
        .run(id, title.trim() || "未命名内容组", note, url, this.nextSortOrder(), timestamp, timestamp);
      this.replaceTags(id, tags);
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.getItem(id);
  }

  async updateItemWithWebsite(id: string, patch: ItemPatch, request: MutationRequest): Promise<MutationResult> {
    const receipt = this.requestReceipt(request);
    if (receipt) return receipt;
    const url = patch.url?.trim() ? normalizeWebsite(patch.url) : null;
    if (url) await resolveWebsite(new URL(url));
    return this.executeRequest(request.key, request.client, request.digest, () => ({
      status: 200, body: { item: this.updateItem(id, { ...patch, url }) },
    }));
  }

  updateItem(id: string, patch: ItemPatch): ItemRecord {
    const item = this.getItem(id);
    const timestamp = now();
    this.db.exec("SAVEPOINT library_write");
    try {
      if (patch.title !== undefined) {
        this.db.prepare("UPDATE items SET title = ?, updated_at = ? WHERE id = ?").run(patch.title.trim() || "未命名内容组", timestamp, id);
      }
      if (patch.note !== undefined) {
        this.db.prepare("UPDATE items SET note = ?, updated_at = ? WHERE id = ?").run(patch.note, timestamp, id);
      }
      if (patch.tags !== undefined) this.replaceTags(id, patch.tags);
      if (patch.url !== undefined) {
        const url = patch.url?.trim() ? normalizeWebsite(patch.url) : null;
        if (url && item.state === "active") this.assertUniqueUrl(url, id);
        this.db.prepare("UPDATE items SET url = ? WHERE id = ?").run(url, id);
      }
      this.db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(timestamp, id);
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.getItem(id);
  }

  async addLink(input: string, fields: ItemFields, request: MutationRequest): Promise<MutationResult> {
    const receipt = this.requestReceipt(request);
    if (receipt) return receipt;
    const url = normalizeWebsite(input);
    this.assertUniqueUrl(url);
    return this.captureLink(url, request, 201, (source, pageTitle, hostname) => {
      const item = this.insertItem(fields.title?.trim() || pageTitle || hostname, fields.note ?? "", fields.tags ?? [], url);
      return this.applyCapture(item, source);
    });
  }

  async recaptureLink(id: string, request: MutationRequest): Promise<MutationResult> {
    const receipt = this.requestReceipt(request);
    if (receipt) return receipt;
    const item = this.getItem(id);
    if (!item.url || item.state !== "active") throw new HttpError(400, "只能重新截图活跃的网站收藏。");
    return this.captureLink(item.url, request, 200, (source) => {
      const current = this.getItem(id);
      if (current.state !== "active" || current.url !== item.url) {
        throw new HttpError(409, "截图期间网址或内容组状态有变化，请重新截图。");
      }
      return this.applyCapture(current, source);
    });
  }

  private async captureLink(url: string, request: MutationRequest, status: number,
    apply: (source: ImportSource | null, title: string, hostname: string) => unknown): Promise<MutationResult> {
    const target = new URL(url);
    const address = await resolveWebsite(target);
    const directory = mkdtempSync(join(this.paths.incoming, "capture-"));
    const name = cleanName(`${target.hostname}-首屏.png`);
    const path = join(directory, name);
    try {
      const capture = address ? await createWebsitePreview(target, address, directory, path) : null;
      return this.executeRequest(request.key, request.client, request.digest, () => ({
        status, body: apply(capture ? { path, name } : null, capture?.title ?? "", target.hostname),
      }), true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private applyCapture(item: ItemRecord, source: ImportSource | null): { item: ItemRecord; warning?: string } {
    if (!source) return { item, warning: "网站截图失败，可稍后重新截图或手动添加截图。" };
    const previousId = this.db.prepare("SELECT capture_asset_id FROM items WHERE id = ?").get(item.id)?.capture_asset_id;
    const previous = item.assets.find((asset) => asset.id === previousId);
    let capture: AssetRecord;
    let importedNew = false;
    try {
      const imported = this.importSources([source], { itemId: item.id });
      const added = imported.assets.find((asset) => !item.assets.some((existing) => existing.id === asset.id));
      if (!added) throw new Error("截图导入后找不到素材。");
      // 网页四周的留白是设计的一部分，网站截图保持完整首屏；自动去边只服务手动截图。
      capture = this.setAssetCrop(added.id, false);
      importedNew = true;
    } catch (error) {
      if (!(error instanceof DuplicateAssetError)) throw error;
      const duplicate = this.getAsset(error.assetId);
      if (duplicate.itemId !== item.id && !(duplicate.state === "trash" && duplicate.previousItemId === item.id)) {
        return { item, warning: `网站截图与库中的素材相同，未保存第二份（素材 ${duplicate.id}）。` };
      }
      capture = duplicate.state === "trash" ? this.restoreAsset(duplicate.id) : duplicate;
    }
    if (previous && previous.id === capture.id) {
      return { item: this.getItem(item.id), warning: "新截图与当前首屏截图完全相同，未作改动。" };
    }
    if (previous && previous.id !== capture.id) {
      if (importedNew) {
        const dimensions = capture.width && capture.height ? { width: capture.width, height: capture.height } : null;
        this.updateLayout(capture.id, {
          x: previous.x, y: previous.y, width: previous.canvasWidth,
          height: canvasHeightFor(previous.canvasWidth, capture.crop ?? dimensions),
        });
      }
      this.trashAsset(previous.id);
    }
    this.db.prepare("UPDATE items SET capture_asset_id = ?, updated_at = ? WHERE id = ?").run(capture.id, now(), item.id);
    return { item: this.getItem(item.id) };
  }

  private assertUniqueUrl(url: string, except = ""): void {
    const existing = this.db.prepare("SELECT id, title FROM items WHERE url = ? AND state = 'active' AND id != ?")
      .get(url, except);
    if (existing) throw new HttpError(409, `网址已收录在「${existing.title}」（内容组 ${existing.id}）。`);
  }

  bringItemToFront(id: string): ItemRecord[] {
    const item = this.getItem(id);
    if (item.state !== "active") throw new Error("只能调整内容库中的内容组。 ");
    this.db.prepare("UPDATE items SET sort_order = ? WHERE id = ?").run(this.nextSortOrder(), id);
    return this.listItems();
  }

  moveItemBefore(id: string, beforeItemId: string): ItemRecord[] {
    const item = this.getItem(id);
    const target = this.getItem(beforeItemId);
    if (item.state !== "active" || target.state !== "active") throw new Error("只能调整内容库中的内容组。 ");
    if (id === beforeItemId) return this.listItems();
    const ids = (this.db.prepare("SELECT id FROM items WHERE state = 'active' ORDER BY sort_order DESC, updated_at DESC").all() as DbRow[])
      .map((row) => String(row.id))
      .filter((candidate) => candidate !== id);
    const targetIndex = ids.indexOf(beforeItemId);
    if (targetIndex < 0) throw new Error("目标内容组不存在。 ");
    ids.splice(targetIndex, 0, id);
    const trashIds = (this.db.prepare("SELECT id FROM items WHERE state = 'trash' ORDER BY sort_order DESC, updated_at DESC").all() as DbRow[])
      .map((row) => String(row.id));
    const orderedIds = [...ids, ...trashIds];
    const update = this.db.prepare("UPDATE items SET sort_order = ? WHERE id = ?");
    this.db.exec("SAVEPOINT library_write");
    try {
      orderedIds.forEach((itemId, index) => update.run(orderedIds.length - index, itemId));
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.listItems();
  }

  reorderItems(orderedIds: string[]): ItemRecord[] {
    const activeIds = (this.db.prepare("SELECT id FROM items WHERE state = 'active' ORDER BY sort_order DESC, updated_at DESC").all() as DbRow[])
      .map((row) => String(row.id));
    if (orderedIds.length !== activeIds.length || new Set(orderedIds).size !== activeIds.length || activeIds.some((id) => !orderedIds.includes(id))) {
      throw new Error("排序内容组必须与当前内容库完全一致。 ");
    }
    const trashIds = (this.db.prepare("SELECT id FROM items WHERE state = 'trash' ORDER BY sort_order DESC, updated_at DESC").all() as DbRow[])
      .map((row) => String(row.id));
    const allIds = [...orderedIds, ...trashIds];
    const update = this.db.prepare("UPDATE items SET sort_order = ? WHERE id = ?");
    this.db.exec("SAVEPOINT library_write");
    try {
      allIds.forEach((itemId, index) => update.run(allIds.length - index, itemId));
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.listItems();
  }

  updateLayout(assetId: string, layout: { x: number; y: number; width: number; height: number }): AssetRecord {
    const asset = this.getAsset(assetId);
    if (asset.state !== "active") throw new Error("只有内容组中的素材可以保存画布布局。 ");
    const width = Math.max(120, Math.min(MAX_CANVAS_SIZE, layout.width));
    const height = Math.max(90, Math.min(MAX_CANVAS_SIZE, layout.height));
    this.db.prepare(`
      UPDATE assets SET x = ?, y = ?, canvas_width = ?, canvas_height = ?, updated_at = ? WHERE id = ?
    `).run(layout.x, layout.y, width, height, now(), assetId);
    return this.getAsset(assetId);
  }

  // 素材名是显示与导出用名，真实格式由原扩展名决定：新名称写不写扩展名，都接回原扩展名保存。
  renameAsset(assetId: string, name: string): AssetRecord {
    const asset = this.getAsset(assetId);
    const extension = extname(asset.name);
    let stem = basename(name).replace(/[\u0000-\u001f]/g, "").trim();
    if (extension && stem.toLowerCase().endsWith(extension.toLowerCase())) stem = stem.slice(0, -extension.length).trim();
    if (!stem) throw new Error("素材名称不能为空。 ");
    this.db.prepare("UPDATE assets SET name = ?, updated_at = ? WHERE id = ?").run(`${stem}${extension}`, now(), assetId);
    return this.getAsset(assetId);
  }

  // 自动去边的唯一写入口：enabled 时重新检测并保存裁切框，否则记住用户选择显示原图。
  // 显示比例变化后保持画布宽度与位置，只按新比例修正高度，避免图片在画布上被拉伸或留白。
  setAssetCrop(assetId: string, enabled: boolean): AssetRecord {
    const asset = this.getAsset(assetId);
    if (asset.kind !== "image") throw new Error("只有图片素材可以自动去边。 ");
    const row = this.db.prepare("SELECT storage_path FROM assets WHERE id = ?").get(assetId) as DbRow;
    const dimensions = asset.width && asset.height ? { width: asset.width, height: asset.height } : null;
    const crop = enabled ? detectContentCrop(this.absolute(row.storage_path), dimensions, join(this.paths.incoming, `${assetId}-crop`)) : null;
    const display = crop ?? dimensions;
    const canvasHeight = display
      ? Math.max(90, Math.min(MAX_CANVAS_SIZE, asset.canvasWidth * display.height / display.width))
      : asset.canvasHeight;
    this.db.prepare(`
      UPDATE assets SET crop_x = ?, crop_y = ?, crop_width = ?, crop_height = ?, crop_disabled = ?, canvas_height = ?, updated_at = ? WHERE id = ?
    `).run(crop?.x ?? null, crop?.y ?? null, crop?.width ?? null, crop?.height ?? null, enabled ? 0 : 1, canvasHeight, now(), assetId);
    return this.getAsset(assetId);
  }

  // 为未被用户关闭去边的图片重新检测裁切框，供 regeneratePreviews 批量补算。
  // 用当前预览生成逻辑重建全部活跃图片素材的预览，顺手补回缺失的尺寸，再统一补算自动去边裁切框。
  // HTML 素材的预览由 Chromium 截图生成，这里不动它们。
  regeneratePreviews(): { total: number; regenerated: number; dimensionsBackfilled: number; failed: Array<{ id: string; reason: string }>; crops: { checked: number; cropped: number } } {
    const rows = this.db.prepare("SELECT id, storage_path, preview_path, width, height FROM assets WHERE state = 'active' AND kind = 'image' ORDER BY created_at").all() as DbRow[];
    let regenerated = 0;
    let dimensionsBackfilled = 0;
    const failed: Array<{ id: string; reason: string }> = [];
    for (const row of rows) {
      const id = String(row.id);
      const source = this.absolute(row.storage_path);
      if (!existsSync(source)) { failed.push({ id, reason: "原文件缺失" }); continue; }
      const dimensions = row.width && row.height ? { width: Number(row.width), height: Number(row.height) } : readImageDimensions(source);
      // 缺尺寸的素材会被当成超大图压缩预览，也无法按需换原图，顺手补回来。
      if (!(row.width && row.height) && dimensions) {
        this.db.prepare("UPDATE assets SET width = ?, height = ? WHERE id = ?").run(dimensions.width, dimensions.height, id);
        dimensionsBackfilled += 1;
      }
      const created = createPreview("image", source, join(this.paths.previews, id), dimensions);
      if (!created) { failed.push({ id, reason: "预览生成失败" }); continue; }
      const previous = row.preview_path ? this.absolute(row.preview_path) : null;
      if (previous && previous !== created) rmSync(previous, { force: true });
      if (previous !== created) this.db.prepare("UPDATE assets SET preview_path = ? WHERE id = ?").run(this.stored(created), id);
      regenerated += 1;
    }
    return { total: rows.length, regenerated, dimensionsBackfilled, failed, crops: this.refreshCrops() };
  }

  refreshCrops(): { checked: number; cropped: number } {
    const rows = this.db.prepare("SELECT id FROM assets WHERE kind = 'image' AND crop_disabled = 0 AND state != 'trash'").all() as DbRow[];
    let cropped = 0;
    for (const row of rows) {
      if (this.setAssetCrop(String(row.id), true).crop) cropped += 1;
    }
    return { checked: rows.length, cropped };
  }

  moveAsset(assetId: string, targetItemId: string | null): AssetRecord {
    const asset = this.getAsset(assetId);
    const sourceItemId = asset.itemId;
    if (targetItemId && targetItemId === sourceItemId) return asset;
    let position = { x: 0, y: 0 };
    if (targetItemId) {
      const target = this.getItem(targetItemId);
      if (target.state !== "active") throw new Error("目标内容组不可用。 ");
      position = nextUnusedPosition(target.assets, target.assets.length);
    }
    this.db.exec("SAVEPOINT library_write");
    try {
      this.db.prepare(`
        UPDATE assets SET item_id = ?, previous_item_id = ?, state = ?, x = ?, y = ?, updated_at = ? WHERE id = ?
      `).run(targetItemId, sourceItemId, targetItemId ? "active" : "staged", position.x, position.y, now(), assetId);
      if (targetItemId) this.touchItem(targetItemId);
      if (sourceItemId && sourceItemId !== targetItemId) this.removeEmptyItem(sourceItemId);
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.getAsset(assetId);
  }

  createItemFromStaged(assetIds: string[], title = "", note = "", tags: string[] = []): ItemRecord {
    if (assetIds.length === 0) throw new Error("至少选择一个暂存素材。 ");
    const assets = assetIds.map((id) => this.getAsset(id));
    if (assets.some((asset) => asset.state !== "staged")) throw new Error("只能使用暂存区素材创建内容组。 ");
    const id = randomUUID();
    const timestamp = now();
    this.db.exec("SAVEPOINT library_write");
    try {
      this.db.prepare("INSERT INTO items (id, title, note, state, sort_order, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?)")
        .run(id, title.trim() || basename(assets[0].name, extname(assets[0].name)), note, this.nextSortOrder(), timestamp, timestamp);
      assetIds.forEach((assetId, index) => {
        const position = initialPosition(index);
        this.db.prepare(`UPDATE assets SET item_id = ?, state = 'active', x = ?, y = ?, updated_at = ? WHERE id = ?`)
          .run(id, position.x, position.y, timestamp, assetId);
      });
      this.replaceTags(id, tags);
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.getItem(id);
  }

  trashItem(id: string): ItemRecord {
    const item = this.getItem(id);
    if (item.state === "trash") return item;
    this.db.prepare("UPDATE items SET state = 'trash', updated_at = ? WHERE id = ?").run(now(), id);
    return this.getItem(id);
  }

  restoreItem(id: string): ItemRecord {
    const item = this.getItem(id);
    if (item.url) this.assertUniqueUrl(item.url, id);
    this.db.prepare("UPDATE items SET state = 'active', updated_at = ? WHERE id = ?").run(now(), id);
    return this.getItem(id);
  }

  trashAsset(id: string): AssetRecord {
    const asset = this.getAsset(id);
    const sourceItemId = asset.itemId;
    this.db.exec("SAVEPOINT library_write");
    try {
      this.db.prepare("UPDATE assets SET item_id = NULL, previous_item_id = ?, state = 'trash', updated_at = ? WHERE id = ?")
        .run(sourceItemId, now(), id);
      if (sourceItemId) this.removeEmptyItem(sourceItemId);
      this.db.exec("RELEASE library_write");
    } catch (error) {
      this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
      throw error;
    }
    return this.getAsset(id);
  }

  restoreAsset(id: string): AssetRecord {
    const asset = this.getAsset(id);
    if (asset.state !== "trash") return asset;
    const previous = asset.previousItemId
      ? this.db.prepare("SELECT id FROM items WHERE id = ? AND state = 'active'").get(asset.previousItemId)
      : undefined;
    return this.moveAsset(id, previous ? asset.previousItemId : null);
  }

  emptyTrash(confirm: string): { deletedItems: number; deletedAssets: number } {
    if (confirm !== "DELETE") throw new Error("永久删除需要明确确认。 ");
    const itemRows = this.db.prepare("SELECT id FROM items WHERE state = 'trash'").all() as DbRow[];
    const assetRows = this.db.prepare(`
      SELECT DISTINCT a.* FROM assets a
      LEFT JOIN items i ON i.id = a.item_id
      WHERE a.state = 'trash' OR i.state = 'trash'
    `).all() as DbRow[];
    const purgeDir = join(this.paths.incoming, `purge-${randomUUID()}`);
    mkdirSync(purgeDir, { recursive: true, mode: 0o700 });
    const moved: Array<{ from: string; to: string }> = [];
    try {
      for (const row of assetRows) {
        const storageDir = dirname(this.absolute(row.storage_path));
        if (existsSync(storageDir)) {
          const target = join(purgeDir, `${row.id}-files`);
          renameSync(storageDir, target);
          moved.push({ from: storageDir, to: target });
        }
        if (row.preview_path && existsSync(this.absolute(row.preview_path))) {
          const target = join(purgeDir, `${row.id}-preview.jpg`);
          renameSync(this.absolute(row.preview_path), target);
          moved.push({ from: this.absolute(row.preview_path), to: target });
        }
      }
      this.db.exec("SAVEPOINT library_write");
      try {
        this.db.prepare("DELETE FROM assets WHERE state = 'trash' OR item_id IN (SELECT id FROM items WHERE state = 'trash')").run();
        this.db.prepare("DELETE FROM items WHERE state = 'trash'").run();
        this.db.exec("RELEASE library_write");
      } catch (error) {
        this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
        throw error;
      }
      if (this.effects) {
        this.effects.rollback.push(() => {
          for (const entry of [...moved].reverse()) {
            if (existsSync(entry.to) && !existsSync(entry.from)) renameSync(entry.to, entry.from);
          }
          rmSync(purgeDir, { recursive: true, force: true });
        });
        this.effects.commit.push(() => rmSync(purgeDir, { recursive: true, force: true }));
      } else rmSync(purgeDir, { recursive: true, force: true });
    } catch (error) {
      for (const entry of moved.reverse()) {
        if (existsSync(entry.to) && !existsSync(entry.from)) renameSync(entry.to, entry.from);
      }
      rmSync(purgeDir, { recursive: true, force: true });
      throw error;
    }
    return { deletedItems: itemRows.length, deletedAssets: assetRows.length };
  }

  getAsset(id: string): AssetRecord {
    const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as DbRow | undefined;
    if (!row) throw new Error("文件不存在。 ");
    return this.hydrateAsset(row);
  }

  resolveAssetPath(id: string, variant: "original" | "preview"): { path: string; kind: AssetKind; name: string } {
    const row = this.db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as DbRow | undefined;
    if (!row) throw new Error("文件不存在。 ");
    const original = this.absolute(row.storage_path);
    const preview = row.preview_path ? this.absolute(row.preview_path) : original;
    return { path: variant === "preview" ? preview : original, kind: String(row.kind) as AssetKind, name: String(row.name) };
  }

  // 导出：返回选中活跃素材的原文件与下载用文件名，同名时依次加序号，不改动素材本身。
  exportFiles(ids: string[]): Array<{ path: string; name: string }> {
    if (ids.length === 0) throw new Error("没有可导出的素材。 ");
    const used = new Set<string>();
    return ids.map((id) => {
      const row = this.db.prepare("SELECT name, storage_path FROM assets WHERE id = ? AND state = 'active'").get(id) as DbRow | undefined;
      if (!row) throw new Error("素材不存在。 ");
      const name = String(row.name);
      const extension = extname(name);
      const base = name.slice(0, name.length - extension.length) || "素材";
      let unique = name;
      for (let index = 1; used.has(unique.toLowerCase()); index += 1) unique = `${base}-${index}${extension}`;
      used.add(unique.toLowerCase());
      return { path: this.absolute(row.storage_path), name: unique };
    });
  }

  private importSources(sources: ImportSource[], options: { title?: string; note?: string; tags?: string[]; itemId?: string }): ItemRecord {
    const existingItem = options.itemId ? this.getItem(options.itemId) : null;
    if (existingItem && existingItem.state !== "active") throw new Error("目标内容组不可用。 ");
    const positionOffset = existingItem?.assets.length ?? 0;
    const positioned: Array<{ x: number; y: number }> = [...(existingItem?.assets ?? [])];
    const prepared: PreparedAsset[] = [];
    try {
      sources.forEach((source, index) => {
        const asset = this.prepareAsset(source, index + positionOffset);
        const position = nextUnusedPosition(positioned, index + positionOffset);
        asset.x = position.x;
        asset.y = position.y;
        positioned.push(asset);
        prepared.push(asset);
      });
      const hashes = new Set<string>();
      for (const asset of prepared) {
        if (hashes.has(asset.sha256)) throw new Error(`本次导入包含重复文件：${asset.source.name}`);
        hashes.add(asset.sha256);
        const duplicate = this.db.prepare("SELECT id FROM assets WHERE sha256 = ?").get(asset.sha256);
        if (duplicate) throw new DuplicateAssetError(asset.source.name, String(duplicate.id));
      }
    } catch (error) {
      for (const asset of prepared) {
        rmSync(asset.incomingFile, { force: true });
        if (asset.incomingPreview) rmSync(asset.incomingPreview, { force: true });
      }
      throw error;
    }

    const itemId = options.itemId ?? randomUUID();
    try {
      this.db.exec("SAVEPOINT library_write");
      try {
        const timestamp = now();
        if (!options.itemId) {
          const title = options.title?.trim() || basename(prepared[0].source.name, extname(prepared[0].source.name));
          this.db.prepare("INSERT INTO items (id, title, note, state, sort_order, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, ?)")
            .run(itemId, title || "未命名内容组", options.note ?? "", this.nextSortOrder(), timestamp, timestamp);
          this.replaceTags(itemId, options.tags ?? []);
        }
        for (const asset of prepared) {
          mkdirSync(asset.finalDir, { recursive: true, mode: 0o700 });
          renameSync(asset.incomingFile, asset.finalFile);
          if (asset.incomingPreview && asset.finalPreview) renameSync(asset.incomingPreview, asset.finalPreview);
          this.db.prepare(`
            INSERT INTO assets (
              id, item_id, previous_item_id, name, kind, state, storage_path, preview_path,
              size, sha256, width, height, crop_x, crop_y, crop_width, crop_height, x, y, canvas_width, canvas_height, created_at, updated_at
            ) VALUES (?, ?, NULL, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            asset.id, itemId, asset.source.name, asset.kind, this.stored(asset.finalFile), asset.finalPreview ? this.stored(asset.finalPreview) : null,
            asset.size, asset.sha256, asset.width, asset.height,
            asset.crop?.x ?? null, asset.crop?.y ?? null, asset.crop?.width ?? null, asset.crop?.height ?? null, asset.x, asset.y,
            asset.canvasWidth, asset.canvasHeight, timestamp, timestamp,
          );
        }
        this.touchItem(itemId);
        this.db.exec("RELEASE library_write");
      } catch (error) {
        this.db.exec("ROLLBACK TO library_write; RELEASE library_write");
        throw error;
      }
    } catch (error) {
      for (const asset of prepared) {
        rmSync(asset.finalDir, { recursive: true, force: true });
        if (asset.finalPreview) rmSync(asset.finalPreview, { force: true });
        rmSync(asset.incomingFile, { force: true });
        if (asset.incomingPreview) rmSync(asset.incomingPreview, { force: true });
      }
      throw error;
    }
    if (this.effects) this.effects.rollback.push(() => {
      for (const asset of prepared) {
        rmSync(asset.finalDir, { recursive: true, force: true });
        if (asset.finalPreview) rmSync(asset.finalPreview, { force: true });
      }
    });
    return this.getItem(itemId);
  }

  private prepareAsset(source: ImportSource, index: number): PreparedAsset {
    const id = randomUUID();
    const kind = kindFor(source.name);
    let incomingFile = join(this.paths.incoming, `${id}-${source.name}`);
    copyFileSync(source.path, incomingFile);
    const sourceHash = sha256(source.path);
    if (sha256(incomingFile) !== sourceHash) {
      rmSync(incomingFile, { force: true });
      throw new Error(`复制校验失败：${source.name}`);
    }
    let storedName = source.name;
    if (CONVERT_EXTENSIONS.has(extname(source.name).toLowerCase())) {
      storedName = `${basename(source.name, extname(source.name))}.jpg`;
      const converted = join(this.paths.incoming, `${id}-${storedName}`);
      const ok = convertToJpeg(incomingFile, converted);
      rmSync(incomingFile, { force: true });
      if (!ok) throw new Error(`图片格式转换失败：${source.name}`);
      incomingFile = converted;
    }
    const dimensions = kind === "image" ? readImageDimensions(incomingFile) : { width: 1440, height: 900 };
    // 预览扩展名由 createPreview 决定：图片 .webp，HTML .jpg。
    const previewBase = join(this.paths.incoming, `${id}-preview`);
    const crop = kind === "image" ? detectContentCrop(incomingFile, dimensions, previewBase) : null;
    const canvasWidth = 420;
    const canvasHeight = canvasHeightFor(canvasWidth, crop ?? dimensions);
    const position = initialPosition(index);
    const createdPreview = createPreview(kind, incomingFile, previewBase, dimensions);
    const finalDir = join(this.paths.files, id);
    return {
      id,
      source: { ...source, name: storedName },
      kind,
      sha256: sourceHash,
      size: statSync(incomingFile).size,
      incomingFile,
      incomingPreview: createdPreview,
      finalDir,
      finalFile: join(finalDir, source.name),
      finalPreview: createdPreview ? join(this.paths.previews, `${id}${extname(createdPreview)}`) : null,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      crop,
      x: position.x,
      y: position.y,
      canvasWidth,
      canvasHeight,
    };
  }

  private hydrateItem(row: DbRow): ItemRecord {
    const id = String(row.id);
    const tags = (this.db.prepare("SELECT tag_name FROM item_tags WHERE item_id = ? ORDER BY tag_name COLLATE NOCASE").all(id) as DbRow[])
      .map((tag) => String(tag.tag_name));
    const assets = (this.db.prepare("SELECT * FROM assets WHERE item_id = ? AND state = 'active' ORDER BY id IS NOT ?, created_at")
      .all(id, typeof row.capture_asset_id === "string" ? row.capture_asset_id : null) as DbRow[])
      .map((asset) => this.hydrateAsset(asset));
    return {
      id,
      title: String(row.title || "未命名内容组"),
      note: String(row.note),
      url: row.url == null ? null : String(row.url),
      tags,
      state: String(row.state) as ItemState,
      coverAssetId: assets[0]?.id ?? null,
      assets,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private hydrateAsset(row: DbRow): AssetRecord {
    const id = String(row.id);
    return {
      id,
      itemId: row.item_id ? String(row.item_id) : null,
      previousItemId: row.previous_item_id ? String(row.previous_item_id) : null,
      name: String(row.name),
      kind: String(row.kind) as AssetKind,
      state: String(row.state) as AssetState,
      size: Number(row.size),
      sha256: String(row.sha256),
      width: row.width === null ? null : Number(row.width),
      height: row.height === null ? null : Number(row.height),
      crop: row.crop_width == null || row.crop_height == null ? null : {
        x: Number(row.crop_x), y: Number(row.crop_y), width: Number(row.crop_width), height: Number(row.crop_height),
      },
      x: Number(row.x),
      y: Number(row.y),
      canvasWidth: Number(row.canvas_width),
      canvasHeight: Number(row.canvas_height),
      hasPreview: Boolean(row.preview_path),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      originalUrl: `/media/${id}/original`,
      previewUrl: `/media/${id}/preview`,
      htmlUrl: String(row.kind) === "html" ? `/html/${id}` : null,
    };
  }

  private replaceTags(itemId: string, tags: string[]): void {
    this.db.prepare("DELETE FROM item_tags WHERE item_id = ?").run(itemId);
    for (const tag of normalizeTags(tags)) {
      this.db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)").run(tag);
      this.db.prepare("INSERT INTO item_tags (item_id, tag_name) VALUES (?, ?)").run(itemId, tag);
    }
  }

  private nextSortOrder(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(sort_order), 0) + 1 AS value FROM items").get() as DbRow;
    return Number(row.value);
  }

  private touchItem(id: string): void {
    this.db.prepare("UPDATE items SET updated_at = ? WHERE id = ?").run(now(), id);
  }

  private removeEmptyItem(id: string): void {
    const count = this.db.prepare("SELECT count(*) AS count FROM assets WHERE item_id = ? AND state = 'active'").get(id) as DbRow;
    if (Number(count.count) === 0) this.db.prepare("DELETE FROM items WHERE id = ? AND url IS NULL").run(id);
  }

}

// 新素材默认 420 宽，高度随显示比例（有裁切时按裁切后的比例）。
export function canvasHeightFor(canvasWidth: number, size: { width: number; height: number } | null): number {
  const aspect = size ? size.width / size.height : 4 / 3;
  return Math.max(180, Math.min(720, canvasWidth / aspect));
}

function initialPosition(index: number): { x: number; y: number } {
  const column = index % 3;
  const row = Math.floor(index / 3);
  return { x: column * 470 + (row % 2) * 44, y: row * 360 + column * 32 };
}

function nextUnusedPosition(existing: Array<{ x: number; y: number }>, startIndex: number): { x: number; y: number } {
  const used = new Set(existing.map((asset) => `${asset.x},${asset.y}`));
  let index = startIndex;
  let position = initialPosition(index);
  while (used.has(`${position.x},${position.y}`)) position = initialPosition(++index);
  return position;
}
