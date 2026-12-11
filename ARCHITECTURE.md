# Architecture

Taste 是一个部署在服务器上的单人应用：服务只从 systemd 套接字接收入口转来的请求，浏览器登录和命令行密钥都由前面的 Lab 入口验证，Taste 不另做鉴权。React 页面和 `lab taste` CLI 都通过同一个 HTTP 服务访问 `LibraryStore`；SQLite 和 Runtime 文件不作为公共接口。

## 部署拓扑

```text
使用端（任意私有网络设备）                     服务器
───────────────────────                        ──────────────────────────────────────────────
浏览器 ───────────┐                             Lab 入口（登录、个人密钥）
                  ├── HTTPS ───────────────→         │ /taste/ 去前缀转发
lab taste ────────┘                                  v
  import 上传文件内容                             HTTP service（/run/taste.sock，仅 amon-web 组）
                                                   ├─ LibraryStore ─ SQLite
                                                   │        └───── Runtime 文件
                                                   └─ preview（主进程异步 sharp）
                                                               ├ heif-dec / heif-convert（HEIC）
                                                               └ Chrome（HTML 与网站截图）
```

开发与测试不经套接字，服务监听回环端口并显式设置临时 `TASTE_HOME`。

## 模块

- `app/src/`：素材墙、抽屉和无限画布，只消费 HTTP 返回的资源表示；首页与抽屉使用 640px 缩略图、ThumbHash 占位、悬停预加载与 Service Worker（`app/public/sw.js`）持久化媒体缓存，画布按缩略图 → 高清预览 → 原图渐进叠加，单选图片后台预热原图并通过 `clipboard-worker.ts` 在 Web Worker 中准备 PNG 剪贴板数据；导出通过浏览器下载 `/api/export`。
- `cli/taste.py`：Python 标准库实现的远程命令行和 SSH 备份，由 amon-lab-cli 打包，地址和个人密钥来自 `lab`。导入先算 SHA-256 预检去重（幂等重试除外），通过 `multipart/form-data` 二进制上传，得到持久化回执后核对源文件 SHA-256 再按模式删除。
- `app/server/http.ts`：路由、请求校验和浏览器来源检查，提供哈希预检 `/api/assets/check-hashes`、`multipart/form-data` 上传入口、带内容指纹的 `immutable` 媒体缓存与 `ETag/304` 校验，导出单个原文件或 zip。
- `app/server/multipart.ts`：零依赖流式 `multipart/form-data` 解析器，文件边落盘到 `.incoming/` 边计算 SHA-256。
- `app/server/maintenance.ts`：显式指定 Runtime 的预览与缩略图重建维护入口。
- `app/server/zip.ts`：以 STORE 方式打包多选导出，文件名按 UTF-8 标记写入。
- `app/server/library.ts`：内容组、素材、排序、布局、路径与文件生命周期的唯一技术 Owner，也承担预览重建（`regeneratePreviews`）与持久化请求回执；列表读取采用批量查询，导入在事务外先验重并并发处理图片，事务内仅做原子落盘与写库。
- `app/server/preview.ts`、`app/server/thumbhash.ts`：在主进程通过异步 `sharp` 单次解码流水线同时产出图片尺寸、自动去边裁切框（直接扫描 `Uint8Array`）、640px WebP 缩略图、2400px WebP 高清预览与 ThumbHash，以及 HTML/网站截图与缩略图。HEIC/HEIF 交给 Linux 的 `heif-dec`/`heif-convert` 或 macOS 的 `sips` 异步转为 JPEG 保存，去重仍按来源文件哈希。
- `app/server/capture-network.ts`：校验网站协议与目的地址，截图浏览器通过独立的回环代理访问站点、跳转地址和页面资源。代理只连接核验过的公开 IP。
- `app/server/runtime.ts`：解析并创建仓库外的 Runtime 目录。

## 配置

| 变量 | 作用于 | 含义 |
| --- | --- | --- |
| `TASTE_HOME` | 服务 | Runtime 根目录，默认 `~/.local/share/taste` |
| `TASTE_PORT` | 服务 | 没有 systemd 套接字时的回环监听端口，默认 `4178`，只用于开发和测试 |
| `TASTE_PUBLIC_URL` | 服务 | 浏览器访问的完整地址（含子路径），用于资源地址和来源检查 |
| `LAB_URL` / `LAB_KEY` | CLI | 由 `lab` 提供的入口地址和个人密钥 |

## Runtime

默认 Runtime 位于 `~/.local/share/taste`，可通过 `TASTE_HOME` 覆盖：

```text
db/taste.sqlite
files/<asset-id>/<stored-name>
previews/<asset-id>.<webp|jpg>
previews/<asset-id>-thumb.webp
.incoming/
```

[预览生成器](app/server/preview.ts)为图片生成 640px 列表缩略图（`-thumb.webp`）、2400px 高清预览（`.webp`）与 ThumbHash，为 HTML 生成 JPG 截图与 640px WebP 缩略图；历史素材在执行 `regenerate-previews` 前会自动回退到已有预览，重建后自动切换。

数据库中的文件路径都相对 Runtime 根保存，完整备份可以整体恢复到另一台机器。封面由首个有效素材决定。服务进程和日志由 systemd 管理。正式素材、SQLite、预览和日志都不能进入 Git。测试必须使用临时 `TASTE_HOME`。

## 数据与文件生命周期

内容组拥有标题、备注、标签、人工顺序、可空网址和零到多个素材。每个素材保存文件状态、所属内容组和画布布局。启动旧库时给 `items` 增加可空的 `url` 和 `capture_asset_id`，后者记录当前首屏截图素材。网址规范化后在活跃内容组中唯一，同一文件哈希全局唯一。

`LibraryStore` 在事务中维护以下不变量：

- 活跃素材必须属于活跃内容组。
- 暂存或独立废弃素材不属于内容组。
- 移走最后一个素材时删除空内容组，有网址的内容组仍保留。
- 完整排序更新必须精确包含全部活跃内容组。
- 上传内容先落到 `.incoming/`，复制后校验哈希，整组素材在同一事务内入库，失败时清理全部中间文件。

服务端只接收上传的文件内容，不读取调用方指定的服务器路径。浏览器上传始终复制；CLI 导入由 CLI 上传，服务端入库成功后默认删除本机来源，删除前核对源文件仍与上传内容一致，失败时报告保留下来的文件，显式传入 `--copy` 始终保留。

## 请求回执

CLI 的每个写请求携带 UUID `Idempotency-Key`。HTTP 路由将同步业务操作交给 `LibraryStore.executeRequest`，请求编号、方法/路径/正文摘要、响应与业务数据在同一个 SQLite 事务中提交。重复编号和相同请求返回原响应；内容不同返回 409。网站截图在写事务开始前生成在 `.incoming/`，事务中按普通图片导入并切换封面。已有业务事务使用 savepoint 嵌入请求事务，导入文件的回滚及废纸篓文件的提交清理也由该事务统一协调。回执没有自动过期，随数据库备份和恢复。

## 安全边界

- 正式服务只经 `/run/taste.sock` 接收请求，套接字只对入口所在的组开放；访问控制全部在入口。浏览器写请求带 Origin 时必须等于 `TASTE_PUBLIC_URL` 的来源，同站其他子域名也被拒绝。
- HTML 素材在不同 Origin 的 sandbox iframe 中运行，不能访问 Taste 顶层页面。
- 永久清空废纸篓要求服务端确认字段，CLI 还要求 `--permanently`。
- 导出只接受活跃素材 ID，下载内容来自 Runtime 内的原文件，不接受调用方传入路径。
- 日常客户端不创建 Runtime、不启动或停止服务；服务进程由服务器维护入口与进程管理器管理。
- 命令行请求禁止重定向，个人密钥不会被带到其他地址。
- Runtime 目录使用仅当前用户可访问的权限创建。

## 构建单元

`app/package.json` 是版本源和构建入口，构建 React 前端与 HTTP 服务；命令行是单个 Python 文件，不需要构建。
