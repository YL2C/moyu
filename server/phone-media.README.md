# 墨游 Phone 媒体服务

独立 Node 24 服务，使用 sharp 转码。Docker 构建时按锁文件安装依赖。服务不读取 relay 或 Vault 配置。

## 隐私与备份

Phone 文字、结构数据与 assetId 进入 Vault，使用墨游既有端到端加密。媒体服务保存的图片首版不做端到端加密。文件由独立 Bearer、HTTPS、独立服务用户及磁盘权限保护。拥有服务器磁盘访问权限的管理员可以读取原文件。应用只保存资产 ID，设备本地的媒体口令保存在 IndexedDB cloudBackupMeta，Vault 与迁移包均不含该口令。

独立备份 /var/lib/moyu-phone-media。单靠 Vault 无法还原图片，删除旧快照仍引用的资产会让这些快照显示占位。单用户的独立媒体口令可管理该服务的全部资产。

## 配置

| 变量 | 用途 |
|---|---|
| MEDIA_TOKEN | 至少 32 个可打印 ASCII 字符。独立随机口令，可用 openssl rand -hex 32 生成。 |
| MEDIA_ORIGINS | 逗号分隔的完整 Origin，例如 https://yl2c.github.io。不要添加路径或通配符。 |
| MEDIA_DIR | 绝对数据目录。默认 /var/lib/moyu-phone-media，目录权限 0700，资产 0600。 |
| MEDIA_MAX_CONCURRENT | 读取、上传、导入和删除共享的并发上限，默认 24，须为正整数。 |
| MEDIA_MAX_BYTES | 单文件字节上限。默认 8388608，允许配置到 33554432。 |

支持静态 JPEG、PNG 和 WebP。最大单边 8192 像素，最大总像素数 33554432。解码前先校验类型、基本结构与尺寸。拒绝动画 PNG 和 WebP。上传与 URL 响应受大小、超时及并发限制。远程导入只接受 HTTPS 公网地址，拒绝重定向。

新上传和 URL 导入的图片经 sharp 自动校正方向，等比缩至最长边 1024 像素以内，不放大，编码为 WebP（质量 82）。尺寸合规的 WebP 直接复用。转码独立串行执行，避免 24 个网络请求同时解码。若转码失败或结果超过文件上限，则保留经原有校验的原图。可通过接口返回的 mime、width、height 和 bytes 验证。WebP 文件名为 assetId.webp，接口仍只传 assetId。旧版无扩展名资产仍可读写和删除，不批量重编码。

## Docker

在与既有 relay 相同的 Ubuntu 主机使用独立的 Compose 项目。以下命令从仓库的 server 目录执行。

~~~sh
sudo install -d -o 1000 -g 1000 -m 0700 /var/lib/moyu-phone-media
docker compose --env-file .env.phone-media -f compose.phone-media.yaml -p moyu-phone-media up -d --build --force-recreate phone-media
curl --fail --silent http://127.0.0.1:8790/health
~~~

首次启动前在 server 目录创建权限为 0600 的 .env.phone-media，填入 MEDIA_TOKEN、MEDIA_ORIGINS 和可选的 MEDIA_MAX_BYTES、MEDIA_MAX_CONCURRENT。升级前保留原 .env.phone-media、Compose 项目名及宿主机数据目录。将 server 目录中的 Dockerfile.phone-media、Dockerfile.phone-media.dockerignore、package.json、package-lock.json、compose.phone-media.yaml 和三个 phone-media*.mjs 文件一起更新。使用支持 BuildKit 的 Docker Compose v2，构建机需能下载 node:24-alpine 和 npm 包。保留 optional 依赖以安装 Alpine 对应的 sharp 与 libvips。构建只包含白名单文件，代码内置于只读镜像，不挂载宿主机 node_modules。进程 UID/GID 为 1000:1000，数据目录独立读写，宿主机端口仅绑定回环地址。

已有部署直接执行上面的 compose 与 curl 两行。仅 restart 无法更新镜像。健康接口应返回 ok 为 true 且 version 为 1.0.1。用一张新 PNG 验证返回 image/webp，另抽查一张旧图能正常读取。

## systemd

创建专用 moyu-phone-media 用户和组。将三个媒体模块、package.json 和 package-lock.json 复制到 /opt/moyu-phone-media，在该目录执行 npm ci --omit=dev --include=optional，确保服务用户能读。用权限为 0600 的 /etc/moyu-phone-media.env 配置口令与 Origin。安装 moyu-phone-media.service，然后执行。

~~~sh
sudo systemctl daemon-reload
sudo systemctl enable --now moyu-phone-media
curl --fail --silent http://127.0.0.1:8790/health
~~~

systemd 创建权限为 0700 的默认数据目录。Docker 与 systemd 两种方式选择其一。

## HTTPS 与验收

将 phone-media.Caddyfile.example 中的域名换成独立媒体子域名，合入现有 Caddy，校验配置后 reload。反代保留 /media/* 路径。本机 /health 不对公网开放。Caddy 日志不要记录 Authorization 或导入请求体。

墨游手机设置填媒体子域名的 HTTPS 地址和独立口令。通过浏览器验证预检、带口令上传、读取、删除及重启后回读。端点为 POST /media/assets（multipart 单个 file）、POST /media/import（JSON 含 url）、GET/DELETE /media/assets/:assetId。上传与导入返回 assetId、mime、width、height、bytes。在仓库根目录先执行 npm ci --prefix server --include=optional，再运行 node --test tests/phone-media.test.mjs。
