import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTasteHttpServer } from "./http.js";

export async function startServer(): Promise<void> {
  if (!process.env.TASTE_PUBLIC_URL && !process.env.TASTE_HOME) throw new Error("隔离开发服务必须显式设置临时 TASTE_HOME；正式服务需配置 TASTE_PUBLIC_URL。");
  const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");
  const server = createTasteHttpServer({ webRoot, publicUrl: process.env.TASTE_PUBLIC_URL || undefined });
  // 正式服务由 systemd 套接字单元传入监听（只有 Lab 入口能连接）；开发和测试监听回环端口。
  await server.listen(process.env.LISTEN_FDS ? { fd: 3 } : Number(process.env.TASTE_PORT ?? 4178));

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", shutdown);
  console.log("Taste ready");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  startServer().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
