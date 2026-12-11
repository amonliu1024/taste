import dns from "node:dns/promises";
import http from "node:http";
import { BlockList, createConnection, isIP, type AddressInfo, type Socket } from "node:net";
import { HttpError } from "./errors.js";

const restrictedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) restrictedV4.addSubnet(network, prefix);
const restrictedV6 = new BlockList();
for (const [network, prefix] of [
  ["::", 3], ["4000::", 2], ["8000::", 1],
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) restrictedV6.addSubnet(network, prefix, "ipv6");

function isRestricted(address: string, family: number): boolean {
  return family === 6 ? restrictedV6.check(address, "ipv6") : restrictedV4.check(address, "ipv4");
}

function rejectRestrictedHost(): never {
  throw new HttpError(400, "只接受公开网站，不能访问本机、私网或链路本地地址。");
}

function checkedHostname(url: URL): string {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(hostname);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")
      || (family && isRestricted(hostname, family))
      || (!family && !hostname.includes("."))) rejectRestrictedHost();
  return hostname;
}

export function parseWebsite(input: string): URL {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new HttpError(400, "请输入有效的 http 或 https 网址。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new HttpError(400, "只接受不含登录凭据的 http 或 https 网址。");
  }
  checkedHostname(url);
  return url;
}

export function normalizeWebsite(input: string): string {
  const url = parseWebsite(input);
  return url.origin + url.pathname.replace(/\/+$/, "") + url.search;
}

// 连接只使用此处核验过的数字地址，避免校验与连接之间再次解析域名。
export async function resolveWebsite(url: URL): Promise<string | null> {
  const hostname = checkedHostname(url);
  if (isIP(hostname)) return hostname;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<[]>((resolve) => { timer = setTimeout(() => resolve([]), 5_000); });
  const addresses = await Promise.race([dns.lookup(hostname, { all: true }).catch(() => []), deadline])
    .finally(() => clearTimeout(timer));
  for (const { address, family } of addresses) {
    if (isRestricted(address, family)) rejectRestrictedHost();
  }
  return addresses[0]?.address ?? null;
}

export async function createCaptureProxy(target: URL, address: string, signal: AbortSignal) {
  const sockets = new Set<Socket>();
  const addresses = new Map([[target.hostname, Promise.resolve<string | null>(address)]]);
  const resolveTarget = async (url: URL) => {
    let result = addresses.get(url.hostname);
    if (!result) {
      result = resolveWebsite(url);
      addresses.set(url.hostname, result);
    }
    const resolved = await result;
    signal.throwIfAborted();
    if (!resolved) throw new Error("网站域名无法解析。");
    return resolved;
  };
  const proxy = http.createServer(async (request, response) => {
    try {
      const url = parseWebsite(request.url ?? "");
      if (url.protocol !== "http:") throw new Error("无效的代理请求。");
      const hostname = await resolveTarget(url);
      if (response.destroyed) return;
      const headers: http.OutgoingHttpHeaders = { ...request.headers, host: url.host };
      delete headers["proxy-authorization"];
      delete headers["proxy-connection"];
      const upstream = http.request({
        hostname, port: url.port || 80, path: url.pathname + url.search, method: request.method,
        headers, agent: false, signal,
      }, (fromSite) => {
        response.writeHead(fromSite.statusCode ?? 502, fromSite.headers);
        fromSite.on("error", () => response.destroy());
        fromSite.pipe(response);
      });
      upstream.on("error", () => {
        if (!response.headersSent) response.writeHead(502).end();
        else response.destroy();
      });
      response.on("close", () => upstream.destroy());
      request.pipe(upstream);
    } catch {
      response.writeHead(502).end();
    }
  });
  proxy.on("connect", async (request, client, head) => {
    try {
      const url = parseWebsite(`https://${request.url}`);
      const host = await resolveTarget(url);
      if (client.destroyed) return;
      const upstream = createConnection({ host, port: Number(url.port || 443) });
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
    } catch {
      client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    }
  });
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (proxy.address() as AddressInfo).port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    },
  };
}
