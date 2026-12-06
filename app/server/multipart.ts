import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, rmSync, type WriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { basename, join } from "node:path";

export interface ParsedUploadFile {
  name: string;
  path: string;
  sha256: string;
  size: number;
}

export interface ParsedMultipartUpload {
  dir: string;
  files: ParsedUploadFile[];
  title?: string;
  note?: string;
  tags: string[];
  itemId?: string;
}

function extractBoundary(contentType: string): string | null {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

function parseDisposition(header: string): { name?: string; filename?: string } {
  const nameMatch = header.match(/;\s*name="([^"]*)"/i);
  const extMatch = header.match(/;\s*filename\*=(?:UTF-8|utf-8)''([^;\r\n]+)/i);
  const plainMatch = header.match(/;\s*filename="([^"]*)"/i);
  let filename: string | undefined;
  if (extMatch) {
    try { filename = decodeURIComponent(extMatch[1]); }
    catch { filename = extMatch[1]; }
  } else if (plainMatch) {
    filename = plainMatch[1];
  }
  return { name: nameMatch?.[1], filename };
}

function safeTempName(index: number, name: string): string {
  const cleaned = basename(name).replace(/[\u0000-\u001f/\\]/g, "").trim() || "upload";
  return `${index}-${cleaned.slice(0, 120)}`;
}

// 零依赖流式 multipart/form-data 解析器：文件边流式落盘边增量算 SHA-256，不把大文件读入内存字符串。
export async function parseMultipartUpload(
  request: IncomingMessage,
  incomingRoot: string,
  limit = 120 * 1024 * 1024,
): Promise<ParsedMultipartUpload> {
  const contentType = request.headers["content-type"] ?? "";
  const boundary = extractBoundary(contentType);
  if (!boundary) throw new Error("multipart 请求缺少 boundary。");

  const dir = join(incomingRoot, `upload-${randomUUID()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const firstBoundary = Buffer.from(`--${boundary}`);
  const nextBoundary = Buffer.from(`\r\n--${boundary}`);
  const headerEndMarker = Buffer.from("\r\n\r\n");

  const files: ParsedUploadFile[] = [];
  const fields: Record<string, string[]> = {};

  type Mode = "preamble" | "headers" | "body" | "done";
  let mode: Mode = "preamble";
  let buffer = Buffer.alloc(0);
  let totalBytes = 0;

  let currentFieldName = "";
  let currentFileName: string | undefined;
  let currentTextChunks: Buffer[] = [];
  let currentTextSize = 0;
  let currentFileStream: WriteStream | null = null;
  let currentFilePath = "";
  let currentHash = createHash("sha256");
  let currentFileSize = 0;

  const writeFileChunk = (chunk: Buffer): Promise<void> => {
    if (!currentFileStream || chunk.length === 0) return Promise.resolve();
    currentHash.update(chunk);
    currentFileSize += chunk.length;
    if (currentFileStream.write(chunk)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      currentFileStream!.once("drain", resolve);
      currentFileStream!.once("error", reject);
    });
  };

  const finishPart = async (): Promise<void> => {
    if (currentFileStream) {
      const stream = currentFileStream;
      currentFileStream = null;
      await new Promise<void>((resolve, reject) => {
        stream.once("error", reject);
        stream.end(() => resolve());
      });
      files.push({
        name: currentFileName || "untitled",
        path: currentFilePath,
        sha256: currentHash.digest("hex"),
        size: currentFileSize,
      });
    } else if (currentFieldName) {
      const value = Buffer.concat(currentTextChunks).toString("utf8");
      (fields[currentFieldName] ??= []).push(value);
    }
    currentFieldName = "";
    currentFileName = undefined;
    currentTextChunks = [];
    currentTextSize = 0;
    currentFilePath = "";
    currentFileSize = 0;
  };

  const consumePartBody = async (data: Buffer): Promise<void> => {
    if (data.length === 0) return;
    if (currentFileStream) {
      await writeFileChunk(data);
    } else {
      currentTextSize += data.length;
      if (currentTextSize > 256 * 1024) throw new Error("表单文本字段过大。");
      currentTextChunks.push(data);
    }
  };

  try {
    for await (const rawChunk of request) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      totalBytes += chunk.length;
      if (totalBytes > limit) throw new Error("请求内容过大。 ");
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

      let progress = true;
      while (progress && mode !== "done") {
        progress = false;
        if (mode === "preamble") {
          const idx = buffer.indexOf(firstBoundary);
          if (idx < 0) {
            if (buffer.length > firstBoundary.length) {
              buffer = buffer.subarray(buffer.length - firstBoundary.length);
            }
            break;
          }
          const after = idx + firstBoundary.length;
          if (buffer.length < after + 2) break;
          const tail = buffer.subarray(after, after + 2).toString("ascii");
          if (tail === "--") {
            mode = "done";
            break;
          }
          if (tail !== "\r\n") throw new Error("multipart 分隔符格式无效。");
          buffer = buffer.subarray(after + 2);
          mode = "headers";
          progress = true;
        } else if (mode === "headers") {
          const idx = buffer.indexOf(headerEndMarker);
          if (idx < 0) {
            if (buffer.length > 32 * 1024) throw new Error("multipart 头部过长。");
            break;
          }
          const headerText = buffer.subarray(0, idx).toString("utf8");
          buffer = buffer.subarray(idx + headerEndMarker.length);
          const dispositionLine = headerText
            .split("\r\n")
            .find((line) => line.toLowerCase().startsWith("content-disposition:"));
          if (!dispositionLine) throw new Error("multipart 缺少 Content-Disposition。");
          const { name, filename } = parseDisposition(dispositionLine);
          currentFieldName = name ?? "";
          currentFileName = filename;
          if (filename !== undefined) {
            currentFilePath = join(dir, safeTempName(files.length, filename));
            currentFileStream = createWriteStream(currentFilePath, { mode: 0o600 });
            currentHash = createHash("sha256");
            currentFileSize = 0;
          } else {
            currentTextChunks = [];
            currentTextSize = 0;
          }
          mode = "body";
          progress = true;
        } else if (mode === "body") {
          const idx = buffer.indexOf(nextBoundary);
          if (idx >= 0) {
            const after = idx + nextBoundary.length;
            if (buffer.length < after + 2) {
              if (idx > 0) {
                await consumePartBody(buffer.subarray(0, idx));
                buffer = buffer.subarray(idx);
              }
              break;
            }
            const tail = buffer.subarray(after, after + 2).toString("ascii");
            await consumePartBody(buffer.subarray(0, idx));
            await finishPart();
            if (tail === "--") {
              mode = "done";
              break;
            }
            if (tail !== "\r\n") throw new Error("multipart 分隔符格式无效。");
            buffer = buffer.subarray(after + 2);
            mode = "headers";
            progress = true;
          } else {
            const keep = nextBoundary.length + 2;
            if (buffer.length > keep) {
              const flushLen = buffer.length - keep;
              await consumePartBody(buffer.subarray(0, flushLen));
              buffer = buffer.subarray(flushLen);
            }
          }
        }
      }
    }

    if (mode !== "done") throw new Error("multipart 请求体不完整。");

    let tags: string[] = [];
    if (fields.tags && fields.tags.length === 1 && fields.tags[0].trim().startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(fields.tags[0]);
        if (Array.isArray(parsed)) tags = parsed.map(String);
      } catch {
        tags = fields.tags;
      }
    } else if (fields.tags) {
      tags = fields.tags;
    } else if (fields.tag) {
      tags = fields.tag;
    }

    return {
      dir,
      files,
      title: fields.title?.[0],
      note: fields.note?.[0],
      tags,
      itemId: fields.itemId?.[0] || undefined,
    };
  } catch (error) {
    if (currentFileStream) {
      currentFileStream.destroy();
      currentFileStream = null;
    }
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
