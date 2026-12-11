import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface ClientConfig {
  url: string;
  token: string;
  path: string;
  sources: { url: string; token: string };
}

export function configuration(): ClientConfig {
  const path = resolve(process.env.TASTE_CONFIG || join(homedir(), ".local/share/amon-lab/config/clients.json"));
  let file: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      const client = process.env.TASTE_CONFIG ? parsed : (parsed as Record<string, unknown>).taste ?? {};
      if (!client || typeof client !== "object" || Array.isArray(client)) throw new Error();
      file = client as Record<string, unknown>;
    } catch {
      throw new Error("客户端配置无法读取，请检查 TASTE_CONFIG 指向的 JSON 文件。");
    }
    if (file.token && (statSync(path).mode & 0o077) !== 0) throw new Error("客户端配置含凭据，请将文件权限设置为 600。");
  } else if (process.env.TASTE_CONFIG) {
    throw new Error("TASTE_CONFIG 指定的客户端配置不存在。");
  }
  const url = process.env.TASTE_URL ?? file.url;
  let token = process.env.TASTE_TOKEN ?? file.token;
  let tokenSource = process.env.TASTE_TOKEN !== undefined ? "TASTE_TOKEN" : path;
  if (!token && file.keychain === "amon-lab" && url === "https://lab.amonliu.art/taste") {
    const key = spawnSync("/usr/bin/security", ["find-generic-password", "-s", "lab.amonliu.art", "-a", "personal-cli", "-w"], { encoding: "utf8" });
    if (key.status !== 0) throw new Error("未找到 Lab 命令行密钥，请在 Lab 换发并保存到钥匙串。");
    token = key.stdout.trim();
    tokenSource = "macOS 钥匙串";
  }
  if (typeof url !== "string" || !url || typeof token !== "string" || !token.trim()) {
    throw new Error("请配置服务器 url 和 token：使用 ~/.local/share/amon-lab/config/clients.json，或 TASTE_URL / TASTE_TOKEN。客户端不会创建本地库。");
  }
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error("Taste 服务地址无效。"); }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname))) {
    throw new Error("Taste 连接必须使用 HTTPS；隔离测试允许回环 HTTP。");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("服务地址只填写 URL，凭据请放在 token 字段。");
  if (/[\r\n]/.test(token)) throw new Error("客户端凭据格式无效。");
  return { url: parsed.href.replace(/\/+$/, ""), token, path, sources: {
    url: process.env.TASTE_URL !== undefined ? "TASTE_URL" : path,
    token: tokenSource,
  } };
}

export function describe(config: ClientConfig) {
  return { url: config.url, config: config.path, sources: config.sources, credentialReady: Boolean(config.token) };
}

export async function request(
  config: ClientConfig,
  path: string,
  options: RequestInit & { readOnly?: boolean } = {},
  requestId?: string,
): Promise<Record<string, unknown>> {
  const { readOnly, ...fetchOptions } = options;
  const write = !readOnly && !["GET", "HEAD"].includes(fetchOptions.method ?? "GET");
  const id = write ? requestId ?? randomUUID() : undefined;
  const isFormData = typeof FormData !== "undefined" && fetchOptions.body instanceof FormData;
  let response: Response;
  let payload: Record<string, unknown>;
  try {
    response = await fetch(`${config.url}${path}`, {
      ...fetchOptions,
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        ...(isFormData ? {} : { "content-type": "application/json" }),
        authorization: `Bearer ${config.token}`,
        ...(id ? { "idempotency-key": id } : {}),
        ...(fetchOptions.headers ?? {}),
      },
    });
    payload = await response.json() as Record<string, unknown>;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
  } catch {
    throw new Error(id
      ? `连接未完成，写入结果待核对。请求编号：${id}\n恢复连接后，用 taste --request-id ${id} 重试同一命令；导入源文件已保留。`
      : "连不上 Taste 服务，请检查连接配置和私网连接。");
  }
  if (!response.ok) throw new Error(`${String(payload.error ?? "请求被服务器拒绝")}（HTTP ${response.status}${id ? `，请求编号 ${id}` : ""}）`);
  if (id && response.headers.get("idempotency-key") !== id) {
    throw new Error(`服务器未确认持久化回执，写入结果待核对。请求编号：${id}；请先核对服务器版本，导入源文件已保留。`);
  }
  return payload;
}
