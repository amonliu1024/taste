import type { AssetRecord } from "./types";

const MAX_PREFETCHED = 3;

interface PrefetchEntry {
  key: string;
  targetType: string;
  canWriteOriginal: boolean;
  ready: boolean;
  promise: Promise<Blob>;
}

const cache = new Map<string, PrefetchEntry>();

let worker: Worker | null = null;
let workerUnavailable = false;
let nextRequestId = 1;
const pendingWorker = new Map<number, { resolve: (blob: Blob) => void; reject: (error: Error) => void }>();

function getWorker(): Worker | null {
  if (workerUnavailable || typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./clipboard-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<{ id: number; ok: boolean; blob?: Blob; error?: string }>) => {
      const { id, ok, blob, error } = event.data;
      const waiter = pendingWorker.get(id);
      if (!waiter) return;
      pendingWorker.delete(id);
      if (ok && blob) waiter.resolve(blob);
      else waiter.reject(new Error(error ?? "浏览器无法转换这张图片。 "));
    };
    worker.onerror = () => {
      workerUnavailable = true;
      worker?.terminate();
      worker = null;
      for (const waiter of pendingWorker.values()) waiter.reject(new Error("图片转换线程不可用。"));
      pendingWorker.clear();
    };
    return worker;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

async function encodePngMainThread(source: Blob, crop: AssetRecord["crop"]): Promise<Blob> {
  const bitmap = await createImageBitmap(source);
  try {
    const region = crop ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
    const canvas = document.createElement("canvas");
    canvas.width = region.width;
    canvas.height = region.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器无法转换这张图片。 ");
    context.drawImage(bitmap, region.x, region.y, region.width, region.height, 0, 0, region.width, region.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("浏览器无法转换这张图片。 "))), "image/png");
    });
  } finally {
    bitmap.close();
  }
}

async function encodePng(source: Blob, crop: AssetRecord["crop"]): Promise<Blob> {
  const active = getWorker();
  if (!active) return encodePngMainThread(source, crop);
  try {
    return await new Promise<Blob>((resolve, reject) => {
      const id = nextRequestId++;
      pendingWorker.set(id, { resolve, reject });
      active.postMessage({ id, blob: source, crop });
    });
  } catch {
    return encodePngMainThread(source, crop);
  }
}

export function imageClipboardType(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  const extension = name.slice(dot).toLowerCase();
  return ({
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
  } as Record<string, string>)[extension] ?? null;
}

export function clipboardPlan(asset: AssetRecord): { canWriteOriginal: boolean; targetType: string } {
  const sourceType = imageClipboardType(asset.name);
  const canWriteOriginal = !asset.crop && Boolean(
    sourceType && (typeof ClipboardItem === "undefined" || typeof ClipboardItem.supports !== "function"
      ? sourceType === "image/png"
      : ClipboardItem.supports(sourceType)),
  );
  return {
    canWriteOriginal,
    targetType: canWriteOriginal && sourceType ? sourceType : "image/png",
  };
}

function cacheKey(asset: AssetRecord): string {
  const cropKey = asset.crop ? `${asset.crop.x},${asset.crop.y},${asset.crop.width},${asset.crop.height}` : "full";
  return `${asset.id}:${asset.originalUrl}:${cropKey}`;
}

function touch(key: string, entry: PrefetchEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_PREFETCHED) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

// 选中图片时在后台静默预拉原图，并在 Worker 中提前完成去边/PNG 转换，让 ⌘C 毫秒级响应。
export function prefetchClipboardImage(asset: AssetRecord): PrefetchEntry {
  const key = cacheKey(asset);
  const existing = cache.get(key);
  if (existing) {
    touch(key, existing);
    return existing;
  }
  const { canWriteOriginal, targetType } = clipboardPlan(asset);
  const entry: PrefetchEntry = {
    key,
    targetType,
    canWriteOriginal,
    ready: false,
    promise: Promise.resolve(new Blob()),
  };
  const promise = fetch(asset.originalUrl)
    .then(async (response) => {
      if (!response.ok) throw new Error("原图读取失败。 ");
      return response.blob();
    })
    .then((blob) => (canWriteOriginal ? blob : encodePng(blob, asset.crop)))
    .then((result) => {
      entry.ready = true;
      return result;
    })
    .catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
  // 避免未直接 await 的后台预热在失败时触发 unhandledrejection。
  promise.catch(() => undefined);
  entry.promise = promise;
  touch(key, entry);
  return entry;
}

export function isClipboardImageReady(asset: AssetRecord): boolean {
  return cache.get(cacheKey(asset))?.ready === true;
}
