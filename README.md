# PeerTube for Dopame OS

> **当前状态：搭框架。** 原项目已作为子模块固定在 v8.3.2，迁移工作还没开始，现在打出来的包只是一个占位页面。
> 下面「改了什么」「服务」各节写的是计划，标着「计划」的条目还没做；做完一条改一条，并对应到 `patches/` 里的补丁。

把视频平台 [PeerTube](https://github.com/Chocobozzz/PeerTube) 迁移成 Dopame OS 应用：上传、转码、播放、频道、播放列表、
评论和任务队列都在本机运行，PostgreSQL、Redis、ffmpeg 随应用一起带上，不用另外安装。联邦（和其他实例互通）不在本次范围内。

## 原项目

| | |
|---|---|
| 地址 | https://github.com/Chocobozzz/PeerTube |
| 版本 | `v8.3.2`（提交 `b8055f508370eba1bb41ac657816738cd4e0105c`，2026-10-26） |
| 许可证 | AGPL-3.0（[LICENSE](LICENSE)） |

选 v8.3.2 而不是最新的 v9.0.0：v9.0.0 是 2026-12-03 刚发的大版本，v8.3.x 是已经稳定的发布线。

原项目在 `upstream/`（git 子模块，固定在上面的提交）。对它的改动都在 `patches/`，构建时由 `scripts/patches.sh apply` 打上去，不直接改原项目源码。
按 AGPL-3.0，本仓库的全部改动以同一许可证公开。

## 改了什么

| 补丁 | 改了什么 | 为什么 | 状态 |
|---|---|---|---|
| — | 转码默认只出「网页视频」（直接 MP4），关掉 HLS | Dopame OS 页面里没有 MediaSource，HLS 播放不了 | 计划 |
| — | 播放器关掉 P2P（WebRTC）和 WebTorrent 追踪器 | Dopame OS 页面里没有 WebRTC | 计划 |
| — | 后端启动时初始化并拉起随包的 PostgreSQL、Redis，数据库连接改走 AF_UNIX 套接字；ffmpeg、ffprobe 改用随包的程序 | 应用里自带数据库、缓存和转码工具，不对外开端口 | 计划 |
| — | 站点地址（`webserver`）按页面来源 `http://acde.local` 配置 | Dopame OS 应用页面的来源固定是它 | 计划 |
| — | 首次启动时让使用者在页面里设置管理员密码 | 原项目把随机生成的 root 密码打在后端日志里，应用里看不到 | 计划 |
| — | 前端产物、迁移脚本、语言包用 `backend.files` 随应用带上；数据、上传和转码文件写应用数据目录 | 后端打成单文件后按目录读的文件要单独列出；安装目录只读 | 计划 |
| — | 外部链接和分享链接交给系统浏览器打开 | 应用窗口没有地址栏 | 计划 |

`bcrypt` 6.0.0 已经是 N-API 扩展，计划先验证它在 Bun 下能否加载；不能的话换成 `bcryptjs`，到时补进上表。

## 服务

**随包带的：**

| 服务 | 版本 | 通信方式 |
|---|---|---|
| PostgreSQL | 计划 17（与原项目 `support/docker/production/docker-compose.yml` 一致） | AF_UNIX 套接字：`unix_socket_directories` 设为 `$ACDE_APP_SOCKETS`，套接字文件 `.s.PGSQL.5432` |
| Redis | 计划 8（与原项目 `support/docker/production/docker-compose.yml` 一致） | AF_UNIX 套接字：`unixsocket` 设为 `$ACDE_APP_SOCKETS/redis.sock` |
| ffmpeg / ffprobe | 计划 ≥ 4.3（原项目要求） | 由后端按需作为子进程调用，不监听端口 |

PostgreSQL 和 Redis 由后端作为子进程启动；首次启动时在应用数据目录里初始化（PostgreSQL `initdb`）。关闭应用时随后端一起退出。

**现场安装的：** 无。

## 核心功能怎么验

编号对应推荐清单里 PeerTube 的核心功能。

1. **管理员登录**
   全新安装后打开应用 → 按提示设置管理员密码 → 用 `root` 和这个密码登录。
   应看到：登录成功，右上角菜单里有「管理」。
2. **上传视频并等转码完成**
   点「发布」→ 选一个本机 MP4 视频上传 → 等待处理。
   应看到：处理完成后视频页可以播放，不再显示「转码中」。
3. **播放并拖动进度**
   在视频页播放 → 把进度条拖到中间。
   应看到：从拖到的位置继续播放，画面和声音正常。
4. **频道和播放列表**
   在「我的库」里新建一个频道 → 新建一个播放列表 → 把第 2 步的视频加进播放列表。
   应看到：频道页能看到新频道；播放列表里有这个视频，点进去能播放。
5. **发评论**
   在视频页下方发一条评论。
   应看到：评论出现在评论区；关掉应用再打开，评论还在。

## 新功能

暂无。

## 总管

**总管能操作：** 计划。按钮、输入框、视频列表项、对话框都给出可读的名字和角色，图标按钮补 `aria-label`。

**总管能调用：** 计划（接口随 acdev 下一个发布版提供）。打算声明的功能：搜索视频、新建播放列表并加入视频、发表评论。

## AI 工具

- Claude Code（模型 Claude Opus 5.5）：阅读原项目代码、搭仓库框架、写补丁和 README。

## 安装与使用

迁移完成后补全。

## 已知问题

- 只出 MP4 网页视频，没有 HLS 自适应码率。
- 不做 P2P 分发和联邦（ActivityPub 与其他实例互通）。

## 仓库结构

```
upstream/            原项目（git 子模块，固定在 v8.3.2）
patches/             对原项目的改动，一个补丁一件事（写法见 patches/README.md）
scripts/patches.sh   把补丁打到 upstream/ 上（apply / check / reset）
src/                 适配层
acde.config.jsonc    应用配置
LICENSE              原项目的许可证
```

取代码时带上子模块：

```sh
git clone https://github.com/0x00-Migration/app-peertube-0x7C45.git
cd app-peertube-0x7C45
git submodule update --init
```
