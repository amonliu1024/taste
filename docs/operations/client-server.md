# 客户端连接与服务维护

Taste 的 SQLite、素材、缩略图和服务进程都在服务器上。Mac 通过 amon-lab-cli 安装的 `lab taste` 连接服务器，缺少密钥或断线时直接报错。

## 连接和权限

浏览器和命令行都经 Lab 入口访问：浏览器由入口的登录会话放行，命令行带个人密钥，由入口核对后转发。换发密钥在 Lab 账户页完成，Mac 上运行 `lab key` 保存到钥匙串。Taste 服务本身不做鉴权，只经 `/run/taste.sock` 接收请求，套接字只对入口所在的 `amon-web` 组开放。`lab taste doctor` 检查连接和密钥；`lab taste` 或 `lab taste open` 打开网页。

## 写入和重试

每次命令行写入带一个 UUID 请求编号。成功结果与业务数据在同一 SQLite 事务中保存；用相同编号和相同请求内容重试，返回原结果，内容不同返回冲突。回执保留在服务器数据库中，重启后仍有效。

连接中断、超时或响应不可读时，命令输出请求编号。恢复连接后，将编号放在原命令前重试：

```bash
lab taste --request-id <原 UUID> create --title "参考"
lab taste --request-id <原 UUID> import ./reference.png
```

命令行不会自动重试写入。重试导入时保持文件名、文件内容和参数一致；只有服务器确认回执，且本机源文件仍与上传内容一致时才删除源文件。源文件变化、权限错误或连接中断时保留源文件；`--copy` 始终保留。

## 部署与更新

服务器上的 systemd 服务设置 `TASTE_PUBLIC_URL=https://lab.amonliu.art/taste`，由 [taste.socket](../../scripts/taste.socket) 传入监听；入口把 `/taste/` 去掉前缀后转到该套接字。标准 `pnpm build` 会从 `TASTE_PUBLIC_URL` 取出子路径，构建和运行进程读取同一份环境配置。

上线前先取得刘顺确认，再运行 `lab taste backup`，留存一致数据库快照。构建、重启后核对服务器提交和健康状态，再核对 Lab 入口的网页与命令行。服务进程和日志由 systemd 管理。

## 备份和恢复

`lab taste backup` 经 `ssh lab` 生成 SQLite 一致快照并增量拉取素材和预览，请求回执与数据库一起备份。恢复时停止服务，将快照复制为 Runtime 的 `db/taste.sqlite`，配合同一备份目录的 `files/`、`previews/`，再启动服务。

在服务所在机器重建预览时，使用维护入口：

```bash
TASTE_HOME=/path/to/runtime node dist-node/server/maintenance.js regenerate-previews
```

开发测试使用临时目录，服务监听回环端口：

```bash
TASTE_HOME="$(mktemp -d)" TASTE_PORT=14178 node dist-node/server/index.js
```
