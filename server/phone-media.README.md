# 墨游 Phone 媒体服务

独立 Node 24 服务，生产环境无需 npm 安装。服务不读取 relay 或 Vault 配置。

## 隐私与备份

Phone 文字、结构数据与 assetId 进入 Vault，使用墨游既有端到端加密。媒体服务的 JPEG、PNG、WebP 原文件首版不做端到端加密。文件由独立 Bearer、HTTPS、独立服务用户及磁盘权限保护。拥有服务器磁盘访问权限的管理员可以读取原文件。应用只保存资产 ID，设备本地的媒体口令保存在 IndexedDB cloudBackupMeta，Vault 与迁移包均不含该口令。

独立备份 /var/lib/moyu-phone-media。单靠 Vault 无法还原图片，删除旧快照仍引用的资产会让这些快照显示占位。单用户的独立媒体口令可管理该服务的全部资产。

## 配置

| 变量 | 用途 |
|---|---|
| MEDIA_TOKEN | 至少 32 个可打印 ASCII 字符。独立随机口令，可用 openssl rand -hex 32 生成。 |
| MEDIA_ORIGINS | 逗号分隔的完整 Origin，例如 https://yl2c.github.io。不要添加路径或通配符。 |
| MEDIA_DIR | 绝对数据目录。默认 /var/lib/moyu-phone-media，目录权限 0700，资产 0600。 |
| MEDIA_MAX_CONCURRENT | 读取、上传、导入和删除共享的并发上限，默认 12，须为正整数。 |
| MEDIA_MAX_BYTES | 单文件字节上限。默认 8388608，允许配置到 33554432。 |

支持静态 JPEG、PNG 和 WebP。最大单边 8192 像素，最大总像素数 33554432。文件头校验用于确认类型、基本结构与尺寸，不做完整图像解码。拒绝动画 PNG 和 WebP。上传与 URL 响应受大小、超时及并发限制。远程导入只接受 HTTPS 公网地址，拒绝重定向。

## Docker

在与既有 relay 相同的 Ubuntu 主机使用独立的 Compose 项目。以下命令从仓库的 server 目录执行。

~~~sh
sudo install -d -o 1000 -g 1000 -m 0700 /var/lib/moyu-phone-media
docker compose --env-file .env.phone-media -f compose.phone-media.yaml -p moyu-phone-media up -d
curl --fail --silent http://127.0.0.1:8790/health
~~~

首次启动前在 server 目录创建权限为 0600 的 .env.phone-media，填入 MEDIA_TOKEN、MEDIA_ORIGINS 和可选的 MEDIA_MAX_BYTES、MEDIA_MAX_CONCURRENT。容器使用 node:24-alpine，进程 UID/GID 为 1000:1000，只读挂载三个媒体模块，数据目录独立读写，宿主机端口仅绑定回环地址。更新三个媒体模块后重建该项目的 phone-media 容器，沿用原数据目录。

## systemd

创建专用 moyu-phone-media 用户和组。将三个媒体模块复制到 /opt/moyu-phone-media，确保服务用户能读。用权限为 0600 的 /etc/moyu-phone-media.env 配置口令与 Origin。安装 moyu-phone-media.service，然后执行。

~~~sh
sudo systemctl daemon-reload
sudo systemctl enable --now moyu-phone-media
curl --fail --silent http://127.0.0.1:8790/health
~~~

systemd 创建权限为 0700 的默认数据目录。Docker 与 systemd 两种方式选择其一。

## HTTPS 与验收

将 phone-media.Caddyfile.example 中的域名换成独立媒体子域名，合入现有 Caddy，校验配置后 reload。反代保留 /media/* 路径。本机 /health 不对公网开放。Caddy 日志不要记录 Authorization 或导入请求体。

墨游手机设置填媒体子域名的 HTTPS 地址和独立口令。通过浏览器验证预检、带口令上传、读取、删除及重启后回读。端点为 POST /media/assets（multipart 单个 file）、POST /media/import（JSON 含 url）、GET/DELETE /media/assets/:assetId。上传与导入返回 assetId、mime、width、height、bytes。独立测试可运行 node --test tests/phone-media.test.mjs。
