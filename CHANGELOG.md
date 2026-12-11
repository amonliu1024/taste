# Changelog

## Unreleased

### Added

- `taste backup [ssh 主机]`：把服务器 Runtime 手动拉回本机，数据库每次留一份一致快照，素材与预览增量同步且只增不删。

### Changed

- Taste 可以部署在 Linux 服务器上，经 systemd 套接字接收登录入口转来的请求；访问控制全部交给入口，`TASTE_PUBLIC_URL` 只用于资源地址和来源检查。
- 命令行改用 Python 标准库实现，随 amon-lab-cli 安装为 `lab taste`，始终连接服务器；`taste import` 与 `taste asset add` 改为上传文件内容，入库后默认删除本机源文件。
- 导出改为浏览器下载：单个素材下载原文件，多选下载一个 zip。
- 数据库改存相对路径，Runtime 目录可以整体迁移到另一台机器，旧库打开时自动转换。
- 图片预览统一生成 WebP（质量 85，尺寸规则不变），体积约为原先的三成；复制与导出仍取原图。既有素材需执行 `taste regenerate-previews` 重建预览。

### Removed

- 按服务器路径导入的 `/api/import/paths` 接口，服务端不再读取调用方指定的本地路径。
- 服务端的客户端 Token、登录页和浏览器会话，以及 JSON Base64 上传格式。
- 独立的客户端安装与打包脚本，以及 `taste config`、`taste status`。

## 1.0.0

> 发布日期：2026-08-30

### Added

- 提供本机视觉内容库，支持图片与单体 HTML 的分组、备注、标签、搜索和瀑布流浏览。
- 提供持久化无限画布，支持多选、框选、拖动、四角缩放、对齐吸附、原图按需显示和图片复制。
- 提供内容组、暂存区与废纸篓之间的文件生命周期，以及带永久删除保护的清空流程。
- 提供与浏览器共享同一数据和规则的 `taste` CLI。
