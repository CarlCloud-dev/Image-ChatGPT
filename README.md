# Image Web / Image-ChatGPT

用自己的 ChatGPT 或 Gemini 网页账号运行文生图、图生图和批量任务。项目通过 Chrome 或 Edge 操作网页，提供 Windows 桌面版和 Debian Web 版。两版共用浏览器驱动、参考图上传和队列核心，各自管理浏览器资料、账号和任务记录。

| | Windows 桌面版 | Debian Web 版 |
| --- | --- | --- |
| 使用方式 | Electron 应用，可从源码启动或构建便携目录 | Docker Compose 部署，浏览器访问管理页 |
| 浏览器 | ChatGPT、Gemini 各自选择本机 Chrome 或 Edge | 每个账号有独立的 Chrome 环境 |
| 并发 | 每个平台 1–5 个环境 | 每个可用账号 1–5 个环境，平台分别调度 |
| API | 本机回环地址，默认端口 8765 | 使用部署配置中的访问地址 |
| 图片与历史 | 保存到本地，保留至手动清理 | 已完成记录和生成图保留 2 小时 |

## Windows 桌面版

源码运行需要 Node.js 和 npm。应用运行需要 Chrome 或 Edge，以及能使用图片生成功能的 ChatGPT 或 Gemini 账号。

```bat
npm ci
npm start
```

也可双击 `run.bat`。首次使用时选择平台，点击「显示浏览器」并登录。完成后可隐藏浏览器，在应用里提交任务。应用使用独立浏览器资料目录，平时使用的 Chrome 或 Edge 账号不会出现在这里。

- 支持单次生成 1–4 张、按行批量提交、额外提示词和预设风格。
- 图生图的所有参考图作为同一任务，支持继续拖入和拖动排序。队列里的「复制」会恢复提示词和该任务的参考图。
- 可查看进度、停止、重试和下载结果。关掉应用窗口会收进托盘，真正退出请用托盘菜单。
- 打包使用 `npm run build` 或 `build.bat`，生成 `dist-electron/Image-ChatGPT/`。使用时保留整个目录。给其他人分发时用 `npm run build:clean` 构建干净目录。

本机开发时，运行资料保存在仓库根目录。目录版便携应用运行时，资料保存在 EXE 同级目录。账号资料在 `browser_profile*/` 和 `config/snapshots/`，任务、API 设置在 `config/`，默认生成图片在 `output/`，日志在 `logs/`。备份或清理前先退出托盘应用。

[Windows 使用教程](./使用说明教程.md)

## Debian Web 版

在 Linux amd64 主机上安装 Docker 和 Compose 后，从仓库根目录运行：

```bash
cd server
cp .env.example .env
docker compose -f compose.standalone.yaml up -d --build
```

默认从服务器本机访问 `http://127.0.0.1:8080`。需要局域网访问时，在 `.env` 中填写该主机的实际监听地址和访问来源。单机 Compose 的管理页默认免密码，部署到可信局域网、回环或私有 Tailscale 网络内。

在管理页的「账号管理」打开对应环境完成登录，再启用账号。ChatGPT 与 Gemini 分开调度，可管理多个账号。可从任务历史打开或下载结果，生成文件和已结束记录按 2 小时保留规则清理。服务器配置与浏览器资料挂载在 `server/data/`，重建容器时保留该目录。

[服务端部署与 API 说明](./server/部署说明.md) · [迁移与长期运行](./server/本地服务器迁移与长期运行.md)

## API 调用

在对应版本的设置中手动开启 API，并使用页面提供的地址和密钥。请求带 `Authorization: Bearer <api_key>`。提交 JSON 需要 `Content-Type: application/json`。

| 操作 | Windows 本地 API | Debian 服务端 API |
| --- | --- | --- |
| 文生图 | `POST /api/generate`，传 `model`、`prompt` 和可选的 `count` | 同左 |
| 图生图 | 提交时传 `input_images`，值为本机绝对路径数组 | 逐张发原始图片到 `POST /api/uploads`，按原顺序传返回的 `reference_ids` |
| 查询结果 | `GET /api/jobs/<id>` | 同左 |
| 下载 | 使用任务返回的 `images` 地址，下载也带密钥 | 同左，注意链接的保留时间 |

`model` 可为 `chatgpt` 或 `gemini`。提交成功返回 HTTP 202 和 `jobs` 数组。已拿到任务 ID 时继续查询该任务，避免重复提交。状态可为 `queued`、`running`、`done` 或 `failed`。

## 源码结构

- `electron/`：共用的 ChatGPT、Gemini 驱动，上传、队列与本地 API，Windows 入口为 `electron/main.js`。
- `renderer/`：Windows 桌面界面。
- `server/`：Debian 服务入口、多账号调度、维护、部署文件、验证用例，以及 `server/public/` 管理页面。
- `config/`：公开的网页选择器和预设。运行时生成的账号资料、API 密钥、任务记录和图片不属于源码。

ChatGPT 和 Gemini 的网页会更新。如果网页操作异常，先看任务记录和日志，再确认浏览器页面状态。本项目由社区维护，与 OpenAI 或 Google 无隶属关系。
