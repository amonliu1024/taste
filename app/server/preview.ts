import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { execFile, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import sharp from "sharp";
import { createCaptureProxy } from "./capture-network.js";
import { rgbaToThumbHash } from "./thumbhash.js";

const execFileAsync = promisify(execFile);

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];
const CHROME_FLAGS = [
  "--headless=new", "--disable-gpu", "--disable-background-networking", "--hide-scrollbars", "--window-size=1440,900",
];
// HEIC 用 HEVC 编码，sharp 自带的 libheif 不含该解码器，交给系统工具：Linux 用 libheif 的 heif-dec（1.17 及更早叫 heif-convert），macOS 用 sips。
const HEIC_DECODERS: Array<{ command: string; args: (source: string, destination: string) => string[] }> = [
  { command: "/usr/bin/heif-dec", args: (source, destination) => ["-q", "92", source, destination] },
  { command: "/usr/bin/heif-convert", args: (source, destination) => ["-q", "92", source, destination] },
  { command: "/opt/homebrew/bin/heif-dec", args: (source, destination) => ["-q", "92", source, destination] },
  { command: "/usr/bin/sips", args: (source, destination) => ["-s", "format", "jpeg", "-s", "formatOptions", "92", source, "--out", destination] },
];

// 列表与抽屉用缩略图上限（像素）：首页卡片宽 ~280-380px，640px 在 Retina 屏足够清晰，体积约 15-45KB。
export const THUMB_CAP = 640;
// 画布高清预览上限：只有原图超过它才压缩，小图绝不放大（放大 = 糊）。
export const PREVIEW_CAP = 2400;

export interface Dimensions {
  width: number;
  height: number;
}

export interface CropBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ProcessedImage {
  dimensions: Dimensions | null;
  crop: CropBox | null;
  previewPath: string | null;
  thumbPath: string | null;
  thumbhash: string | null;
}

const inside = (size: number) => ({ width: size, height: size, fit: "inside" as const, withoutEnlargement: true });

// 检测时把图缩到这个长边再读像素：足够定位边界，也不拖慢导入。
const PROBE_SIZE = 800;
// 同一条边上的像素与该边主色的最大通道差；容纳 JPEG 噪点，不吞掉阴影和浅色内容。
const EDGE_TOLERANCE = 12;
// 一行（列）里允许不属于边框色的像素比例，容纳零星噪点。
const EDGE_OUTLIER_RATIO = 0.005;
// 检测时可跳过的最外侧杂线行数（按检测图像素计）。
const EDGE_ARTIFACT_LINES = 2;
// 裁切线上仍有这么多像素是边框色时，说明内容是同底色上的零散文字或物体，回留呼吸边距。
const SPARSE_EDGE_RATIO = 0.6;
// 回留的边距（长边比例），不超过该边实际裁掉的宽度。
const BREATHING_RATIO = 0.03;
// 单边裁掉不足长边 0.5% 视为没有边框，避免为几像素抖动产生裁切。
const MIN_TRIM_RATIO = 0.005;
// 裁后内容不足原图 15% 的宽或高时放弃裁切：多半是近乎空白的图，而不是有边框的截图。
const MIN_CONTENT_RATIO = 0.15;

type Side = "top" | "bottom" | "left" | "right";

// 直接读写 Uint8Array 像素偏移，避免为每个像素创建临时数组，算法语义与原版完全一致。
function findContentEdges(data: Uint8Array, width: number, height: number, channels: number): { edges: Record<Side, number>; sparse: Record<Side, boolean> } {
  const scratch = new Uint8Array(Math.max(width, height));
  const reference = new Uint8Array(channels);

  const dominantInto = (index: number, horizontal: boolean, from: number, to: number, target: Uint8Array) => {
    const length = to - from;
    if (length <= 0) return;
    const mid = length >> 1;
    for (let channel = 0; channel < channels; channel += 1) {
      for (let i = 0; i < length; i += 1) {
        const pos = from + i;
        const offset = ((horizontal ? index * width + pos : pos * width + index) * channels) + channel;
        scratch[i] = data[offset];
      }
      const slice = scratch.subarray(0, length);
      slice.sort();
      target[channel] = slice[mid];
    }
  };

  const countMatching = (index: number, horizontal: boolean, from: number, to: number, ref: Uint8Array): number => {
    let matched = 0;
    for (let pos = from; pos < to; pos += 1) {
      const base = (horizontal ? index * width + pos : pos * width + index) * channels;
      let ok = true;
      for (let channel = 0; channel < channels; channel += 1) {
        if (Math.abs(data[base + channel] - ref[channel]) > EDGE_TOLERANCE) {
          ok = false;
          break;
        }
      }
      if (ok) matched += 1;
    }
    return matched;
  };

  const isUniform = (index: number, horizontal: boolean, from: number, to: number, ref: Uint8Array): boolean => {
    const length = to - from;
    return length - countMatching(index, horizontal, from, to, ref) <= Math.floor(length * EDGE_OUTLIER_RATIO);
  };

  // 截图最外圈常有 1–2px 的描边或压缩杂色，允许跳过这几行再找边框；取推进最深的起点。
  const scan = (count: number, indexAt: (step: number) => number, horizontal: boolean, from: number, to: number) => {
    let bestDepth = 0;
    const bestRef = new Uint8Array(channels);
    const maxStart = Math.min(EDGE_ARTIFACT_LINES, count - 1);
    for (let start = 0; start <= maxStart; start += 1) {
      dominantInto(indexAt(start), horizontal, from, to, reference);
      let step = start;
      while (step < count && isUniform(indexAt(step), horizontal, from, to, reference)) step += 1;
      if (step > start && step > bestDepth) {
        bestDepth = step;
        bestRef.set(reference);
      }
    }
    return { depth: bestDepth, reference: bestRef };
  };

  const top = scan(height, (step) => step, true, 0, width);
  if (top.depth >= height) {
    return {
      edges: { top: 0, bottom: 0, left: 0, right: 0 },
      sparse: { top: false, bottom: false, left: false, right: false },
    };
  }
  const bottom = scan(height - top.depth, (step) => height - 1 - step, true, 0, width);
  const left = scan(width, (step) => step, false, top.depth, height - bottom.depth);
  const right = scan(width - left.depth, (step) => width - 1 - step, false, top.depth, height - bottom.depth);

  const x0 = left.depth;
  const x1 = width - right.depth;
  const y0 = top.depth;
  const y1 = height - bottom.depth;
  const isSparse = (scanned: { depth: number; reference: Uint8Array }, index: number, horizontal: boolean, from: number, to: number) => {
    const length = to - from;
    return scanned.depth > 0 && length > 0 && countMatching(index, horizontal, from, to, scanned.reference) >= length * SPARSE_EDGE_RATIO;
  };

  return {
    edges: { top: top.depth, bottom: bottom.depth, left: left.depth, right: right.depth },
    sparse: {
      top: isSparse(top, y0, true, x0, x1),
      bottom: isSparse(bottom, y1 - 1, true, x0, x1),
      left: isSparse(left, x0, false, y0, y1),
      right: isSparse(right, x1 - 1, false, y0, y1),
    },
  };
}

function cropFromRaw(data: Uint8Array, width: number, height: number, channels: number, dimensions: Dimensions): CropBox | null {
  if (width <= 0 || height <= 0 || data.length < width * height * channels) return null;
  const { edges, sparse } = findContentEdges(data, width, height, channels);
  const longSide = Math.max(width, height);
  const breathing = Math.round(longSide * BREATHING_RATIO);
  const trimmed = Object.fromEntries((Object.keys(edges) as Side[]).map((side) => {
    const depth = edges[side];
    if (depth < longSide * MIN_TRIM_RATIO) return [side, 0];
    return [side, sparse[side] ? Math.max(0, depth - breathing) : depth];
  })) as Record<Side, number>;
  if (!trimmed.top && !trimmed.bottom && !trimmed.left && !trimmed.right) return null;
  const scaleX = dimensions.width / width;
  const scaleY = dimensions.height / height;
  const x = Math.floor(trimmed.left * scaleX);
  const y = Math.floor(trimmed.top * scaleY);
  const cropWidth = Math.min(dimensions.width, Math.ceil((width - trimmed.right) * scaleX)) - x;
  const cropHeight = Math.min(dimensions.height, Math.ceil((height - trimmed.bottom) * scaleY)) - y;
  if (cropWidth < dimensions.width * MIN_CONTENT_RATIO || cropHeight < dimensions.height * MIN_CONTENT_RATIO) return null;
  return { x, y, width: cropWidth, height: cropHeight };
}

export async function readImageDimensions(path: string): Promise<Dimensions | null> {
  try {
    const { width, height } = await sharp(path).metadata();
    return width && height && width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

export async function detectContentCrop(source: string, dimensions: Dimensions | null): Promise<CropBox | null> {
  if (!dimensions || extname(source).toLowerCase() === ".gif") return null;
  try {
    const size = Math.min(PROBE_SIZE, Math.max(dimensions.width, dimensions.height));
    const { data, info } = await sharp(source).resize(inside(size)).raw().toBuffer({ resolveWithObject: true });
    return cropFromRaw(data, info.width, info.height, info.channels, dimensions);
  } catch {
    return null;
  }
}

export async function computeThumbHash(source: string, crop: CropBox | null, dimensions: Dimensions | null): Promise<string | null> {
  try {
    let pipeline = sharp(source).rotate();
    if (crop && dimensions && crop.width > 0 && crop.height > 0) {
      const meta = await sharp(source).metadata();
      const oriented = !meta.orientation || meta.orientation <= 4;
      if (oriented && crop.x + crop.width <= dimensions.width && crop.y + crop.height <= dimensions.height) {
        pipeline = sharp(source).extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height });
      }
    }
    const { data, info } = await pipeline.resize(inside(100)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return rgbaToThumbHash(info.width, info.height, data);
  } catch {
    return null;
  }
}

// 浏览器无法直接显示的图片格式（如 iPhone 的 HEIC）在导入时转成 JPEG 保存。
export async function convertToJpeg(source: string, destination: string): Promise<boolean> {
  const decoder = HEIC_DECODERS.find((candidate) => existsSync(candidate.command));
  if (!decoder) return false;
  try {
    await execFileAsync(decoder.command, decoder.args(source, destination), { encoding: "utf8", timeout: 120_000 });
    return existsSync(destination);
  } catch {
    return false;
  }
}

// 主进程异步单次流水线：一次读取同时产出尺寸、自动去边裁切框、2400px 高清预览、640px 列表缩略图与 ThumbHash。
export async function processImage(
  source: string,
  destinationBase: string,
  options: { skipCrop?: boolean; dimensions?: Dimensions | null } = {},
): Promise<ProcessedImage> {
  const dimensions = options.dimensions ?? await readImageDimensions(source);
  const previewDestination = `${destinationBase}.webp`;
  const thumbDestination = `${destinationBase}-thumb.webp`;
  const maxDimension = dimensions ? Math.max(dimensions.width, dimensions.height) : Number.POSITIVE_INFINITY;
  const shouldCrop = !options.skipCrop && dimensions !== null && extname(source).toLowerCase() !== ".gif";

  const base = sharp(source);
  const previewTask = (async () => {
    try {
      let pipeline = base.clone().keepMetadata();
      if (maxDimension > PREVIEW_CAP) pipeline = pipeline.resize(inside(PREVIEW_CAP));
      await pipeline.webp({ quality: 85 }).toFile(previewDestination);
      return existsSync(previewDestination) ? previewDestination : null;
    } catch {
      return null;
    }
  })();

  const thumbTask = (async () => {
    try {
      await base.clone().rotate().resize(inside(THUMB_CAP)).webp({ quality: 75 }).toFile(thumbDestination);
      return existsSync(thumbDestination) ? thumbDestination : null;
    } catch {
      return null;
    }
  })();

  const cropTask = (async () => {
    if (!shouldCrop || !dimensions) return null;
    try {
      const size = Math.min(PROBE_SIZE, Math.max(dimensions.width, dimensions.height));
      const { data, info } = await base.clone().resize(inside(size)).raw().toBuffer({ resolveWithObject: true });
      return cropFromRaw(data, info.width, info.height, info.channels, dimensions);
    } catch {
      return null;
    }
  })();

  const [previewPath, thumbPath, crop] = await Promise.all([previewTask, thumbTask, cropTask]);
  const thumbhash = await computeThumbHash(thumbPath && !crop ? thumbPath : source, crop, dimensions);

  return { dimensions, crop, previewPath, thumbPath, thumbhash };
}

export async function createHtmlPreview(source: string, destinationBase: string): Promise<{ previewPath: string | null; thumbPath: string | null; thumbhash: string | null }> {
  const chrome = CHROME_CANDIDATES.find(existsSync);
  if (!chrome) return { previewPath: null, thumbPath: null, thumbhash: null };
  const previewPath = `${destinationBase}.jpg`;
  const thumbDestination = `${destinationBase}-thumb.webp`;
  if (existsSync(previewPath)) unlinkSync(previewPath);
  try {
    await execFileAsync(
      chrome,
      [...CHROME_FLAGS, `--screenshot=${previewPath}`, `file://${source}`],
      { encoding: "utf8", timeout: 30_000 },
    );
  } catch {
    return { previewPath: null, thumbPath: null, thumbhash: null };
  }
  if (!existsSync(previewPath)) return { previewPath: null, thumbPath: null, thumbhash: null };
  let thumbPath: string | null = null;
  try {
    await sharp(previewPath).resize(inside(THUMB_CAP)).webp({ quality: 75 }).toFile(thumbDestination);
    if (existsSync(thumbDestination)) thumbPath = thumbDestination;
  } catch {
    thumbPath = null;
  }
  const thumbhash = await computeThumbHash(thumbPath ?? previewPath, null, null);
  return { previewPath, thumbPath, thumbhash };
}

interface DevToolsMessage {
  id?: number;
  method?: string;
  error?: { message: string };
  result?: unknown;
  params?: unknown;
}

export async function createWebsitePreview(url: URL, address: string, directory: string, destination: string): Promise<{ title: string } | null> {
  const executable = CHROME_CANDIDATES.find(existsSync);
  if (!executable) return null;
  const signal = AbortSignal.timeout(29_000);
  const proxy = await createCaptureProxy(url, address, signal);
  const chrome = spawn(executable, [
    ...CHROME_FLAGS,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-component-update",
    "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    `--proxy-server=http://127.0.0.1:${proxy.port}`,
    `--user-data-dir=${join(directory, "chrome")}`, "--remote-debugging-pipe", "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], signal });
  const closed = new Promise<void>((resolve) => chrome.once("close", () => resolve()));
  const messages = (chrome.stdio[4] as Readable).setEncoding("utf8");
  const commands = chrome.stdio[3] as Writable;
  const responses = new Map<number, (message: DevToolsMessage) => void>();
  const documentStatuses = new Map<string, number>();
  const events = new AbortController();
  const active = AbortSignal.any([signal, events.signal]);
  chrome.on("error", (error) => events.abort(error));
  chrome.on("exit", () => events.abort());
  messages.on("error", (error) => events.abort(error));
  commands.on("error", (error) => events.abort(error));
  let messageBuffer = "";
  let sequence = 0;
  messages.on("data", (chunk: string) => {
    messageBuffer += chunk;
    let end: number;
    while ((end = messageBuffer.indexOf("\0")) >= 0) {
      const message = JSON.parse(messageBuffer.slice(0, end)) as DevToolsMessage;
      messageBuffer = messageBuffer.slice(end + 1);
      if (message.id !== undefined) responses.get(message.id)?.(message);
      if (message.method === "Network.responseReceived") {
        const event = message.params as { type: string; frameId: string; response: { status: number } };
        if (event.type === "Document") documentStatuses.set(event.frameId, event.response.status);
      }
    }
  });
  const send = async <T>(method: string, params: object = {}, sessionId?: string): Promise<T> => {
    active.throwIfAborted();
    const id = ++sequence;
    let onAbort: () => void = () => {};
    try {
      const received = new Promise<DevToolsMessage>((resolve, reject) => {
        responses.set(id, resolve);
        onAbort = () => reject(active.reason);
        active.addEventListener("abort", onAbort, { once: true });
      });
      commands.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
      const message = await received;
      if (message.error) throw new Error(message.error.message);
      return message.result as T;
    } finally {
      responses.delete(id);
      active.removeEventListener("abort", onAbort);
    }
  };
  try {
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    await send("Network.enable", {}, sessionId);
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    const page = await send<{ frameId: string; errorText?: string; isDownload?: boolean }>("Page.navigate", { url: url.href }, sessionId);
    if (page.errorText || page.isDownload) return null;
    const status = documentStatuses.get(page.frameId);
    if (status !== undefined && status >= 400) return null;
    await setTimeout(8_000, undefined, { signal: active });
    const detail = await send<{ result: { value?: { title: string; url: string } } }>("Runtime.evaluate", {
      expression: "({ title: document.title, url: location.href })", returnByValue: true,
    }, sessionId);
    const value = detail.result.value;
    const finalStatus = documentStatuses.get(page.frameId);
    if (!value || !/^https?:/.test(value.url) || finalStatus === undefined || finalStatus >= 400) return null;
    const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }, sessionId);
    writeFileSync(destination, Buffer.from(data, "base64"), { mode: 0o600 });
    return { title: value.title.trim() };
  } catch {
    return null;
  } finally {
    // Let Chrome finish writing its profile before the caller removes the directory.
    const forceClose = globalThis.setTimeout(() => chrome.kill("SIGKILL"), 2_000);
    try {
      await send("Browser.close").catch(() => chrome.kill());
      await Promise.all([closed, proxy.close()]);
    } finally {
      clearTimeout(forceClose);
    }
  }
}
