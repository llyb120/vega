# 每用户独立 Docker 执行后端（单机 Linux）

## 选择哪一种

- **原方式（默认）**：原 `docker run`、原 `docker-compose.mysql.yml`、原 `.env.docker`、原 SQLite/MySQL 都不用改。仍由容器内可信启动器按原独立 UID/GID 执行。
- **独立执行容器（选用）**：一个网站容器、一个受信 manager、每个实际授权归属用户按需启动一个 worker。同一用户多个 BOT 共用其 worker 内的私有 HOME，并继续按原事项/任务工作区隔离。不是每个任务一个容器，不改变本机客户端执行路径。
- 只有 manager 挂单机 Docker socket。**网站容器、用户 worker 都不挂 Docker socket**。worker 只有该用户原工作卷子目录和私有只读 relay 子目录；没有主数据库、服务凭据、全局 HOME、宿主根、其他用户卷，容器内用户任务仍是非 root、无附加组、无能力、禁止提权。manager 是高权限控制平面，必须由部署管理员维护，不能给 BOT 或其他应用复用其控制 socket。
- 需要 **Linux rootful Docker Engine 28+ / API 1.48+**、支持 POSIX UID/GID 以及 `volume-subpath` 的本机命名卷。同一部署必须是同一 Docker daemon；不支持任意远程 Docker endpoint。镜像需同一 Vega 源码版本构建。manager 启动检查引擎、挂载、镜像协议；出错明确拒绝，不回退公共 UID。
- worker 无外部网络接口（`--network none`），通过本用户私有环回 SOCKS5 / HTTP(S) CONNECT 网关出网。浏览器扩展和 CDP 仍使用原私有通道，不发布端口。普通公网 HTTPS、代理感知的 Git/npm/curl、SSH ProxyCommand 和配置的 MCP 使用这些代理；**裸 TCP/UDP、未配置代理的第三方程序不能直接出网**。主服务直接拨号拒绝环回、内网、link-local、metadata、非公开 IP；检查 DNS 解析后的数字 IP。原同账号已有明确授权客户端中继规则仍可访问该账号有权访问的精确域名及端口；不能通过任意服务器内网地址访问主 DB/Docker/其他用户。此方案不是宿主防火墙的替代，仍应关闭未授权的公网控制端口。HTTP MCP 的 SDK/OAuth 控制逻辑仍在可信服务中，但其新模式网络请求通过所属用户的 HTTP 代理；stdio MCP 实际在 worker 中运行。OAuth 管理界面仍保持原服务控制面行为。
- worker 保留容器、卷和用户目录，不按照空闲时间自动暂停/清除容器，防止未知后台 bash、守护子进程、浏览器、MCP 或 RSI 被误杀。每个 worker 有内存、CPU 和进程数上限，manager 有最大 worker 数。管理员停机前应从 Vega 停止/等待相关事项和后台进程，不在有任务运行时切换。manager 正常退出会停止已启动的 worker；manager 崩溃/重启后经原私有身份数据库记录与卷绑定证明的上一次容器代次会明确停止（未知代次或标签/卷碰撞会拒绝启动，需管理员核实后处理，不自动删除），不能假装保留内存中的进程或自动重放不明的命令。磁盘内容保留，旧 PID 不能在新代次执行 signal（代次含 Docker ID 与本次真实启动时间，即使管理员外部重启同一 ID 也不接受旧进程操作），真正的旧容器死亡由 Docker 证实。新模式没有自动空闲回收。
- Chromium 继续遵循已有 `VEGA_CHROMIUM_NO_SANDBOX`，默认 0，不自动禁用；若主机内核/容器沙箱配置不支持，启动会明确报错。不要为了浏览器而开启 `--privileged`、host network、host PID 或给 worker Docker socket。

## 配置方式：沿用现有配置和命名卷

在项目根目录构建与原服务**同一版本**的三个镜像：

```sh
# SQLite 原方式的应用镜像；原 MySQL 部署继续使用 Dockerfile.mysql。
docker build -t vega:local .
docker build -f Dockerfile.owner-manager -t vega-owner-manager:local .
docker build -f Dockerfile.owner-worker -t vega-owner-worker:local .
```

切换前确认原应用容器已经停止、没有正在执行或准备重试的任务。**备份现有数据、工作卷和数据库**；SQLite 停机后复制两个卷，MySQL 还须按原 MySQL 备份方式导出/验证数据库。保留 `/data/.vega-identities/users.sqlite` 与 workspace 的对应版本（UID/GID 映射必须一起保留）。

不要覆盖原 `.env.docker`。另外建立管理员选择的 `.env.owner`（以下是示例，卷名必须是实际原部署使用的命名卷，而非重新猜测创建同名卷）：

```dotenv
VEGA_APP_IMAGE=vega:local
VEGA_ENV_FILE=../.env.docker
VEGA_OWNER_DATA_VOLUME=vega-data
VEGA_OWNER_WORKSPACE_VOLUME=vega-workspace
VEGA_OWNER_CONTROL_VOLUME=vega-owner-control
VEGA_OWNER_DEPLOYMENT=vega
VEGA_OWNER_MEMORY_MB=2048
VEGA_OWNER_CPU=2
VEGA_OWNER_PIDS=512
VEGA_OWNER_MAX_CONTAINERS=32
```

资源设置均为整数（MB、CPU 核份额、进程数、容器个数）；内存 256–65536 MB、CPU 1–64、PIDs 64–4096、容器 1–512。选择合适的上限，内存不会因增加任意 BOT 自动无限扩容。镜像名/版本自定义时也可设置 `VEGA_OWNER_MANAGER_IMAGE`、`VEGA_OWNER_WORKER_IMAGE`；manager 只启动部署管理员配置并核验过协议标签的本地不可变 image ID，不允许用户传镜像、mount、特权参数。

```sh
# 确认旧命名卷实际存在，不要创建新的空数据/工作卷冒充旧数据。
docker volume inspect vega-data vega-workspace
# 新建一次独立控制卷，绝不放其他应用的内容。
docker volume create vega-owner-control
docker compose --env-file .env.owner -f docker/docker-compose.owner.yml config --quiet
docker compose --env-file .env.owner -f docker/docker-compose.owner.yml up -d --no-build
docker compose --env-file .env.owner -f docker/docker-compose.owner.yml ps
```

使用原地址访问 Vega，原初始化令牌、HTTPS、Cookie、BOT 配置仍由原 `.env.docker` 和数据库提供。只对外发布原网站端口，manager 与 worker 不发布任何端口。首次该用户真正需要云端执行时才创建其 worker。manager 出错时云端任务明确失败，不以旧公共身份偷偷执行。

### MySQL

原有 MySQL 容器/外部数据库及设置不变；应用镜像仍用 `Dockerfile.mysql`。如果使用原 MySQL Compose，保留其**相同 Compose project**、MySQL 密码与原命名卷，先停止原 Vega 应用（不要删除 MySQL 卷）。把 `.env.owner` 中应用镜像改为 `vega:mysql`，数据/工作卷填原 Compose 实际名称，并保持原环境变量。原 `MYSQL_PASSWORD` / `VEGA_TOKEN` 必须仍通过原方式传入 Compose：

```sh
docker build -f Dockerfile.mysql -t vega:mysql .
# 叠加文件，不改原 docker-compose.mysql.yml；用户需要保留原 project 名。
docker compose -p <原项目名> --env-file .env.owner \
  -f docker/docker-compose.mysql.yml \
  -f docker/docker-compose.owner.yml \
  -f docker/docker-compose.owner.mysql.override.yml config --quiet
docker compose -p <原项目名> --env-file .env.owner \
  -f docker/docker-compose.mysql.yml \
  -f docker/docker-compose.owner.yml \
  -f docker/docker-compose.owner.mysql.override.yml up -d --no-build
```

对于已有外部 MySQL，原 `MYSQL_URL` / `MYSQL_HOST` 等连接配置继续只交给网站容器。若原站点使用自定义 Docker network 或端口，将原网站的网络/端口设定保留到部署 Compose 的管理员 override；不要把该网络连接到 worker。manager 不需要接入数据库网络。

### 原 Docker run 用户

可以把原应用的 `--env-file`、`-p`、`-v` 选项保留，另运行固定 manager；只在新的应用容器上增加 `--env VEGA_CLOUD_BACKEND=owner-docker`、`--env VEGA_CLOUD_ISOLATION=1`、`-v vega-owner-control:/run/vega-control`，确保 manager 已通过 healthcheck。manager 的命令及卷参数等价于上述 Compose，通过 Compose 更不易把 Docker socket 错挂给应用。直接 docker run 时不要为应用添加 Docker socket。

## 数据、迁移与回退

原有已正确归属的工作区仍为 `/workspace/.vega-users/<owner>/workspace`，HOME、浏览器 Profile、临时目录和 UID/GID 映射也继续用原绝对路径。新 worker 只挂这一段卷，在容器内仍是同一路径，不复制或重写历史会话的 cwd。控制卷不存用户工作数据。主数据库仍在原 `/data`（MySQL 时在原外部数据库）。

已在旧公共目录、旧宿主路径、非 POSIX 卷或某用户外的历史 cwd 不会自动归属给任何用户。管理员需离线确认归属、备份原件，复制到该用户私有工作区，保持原 UID/GID/文件模式，使用原件和副本文件大小/内容哈希逐项对比，再确认更新相关任务工作目录；不能仅凭目录名猜所属用户，不能把整个旧公共根挂给某用户。禁止将生产秘密、其他用户卷移入 worker。无法确认的历史任务应保持原记录，重新选择已授权私有目录继续。

回退到旧模式：先等待/停止正在运行事物，停止新网站与 manager（manager 会停止其 worker），确认该 deployment 的 worker 均未运行，使用原 Docker run/Compose **原数据和原工作卷**重启，去掉新选择的 `VEGA_CLOUD_BACKEND=owner-docker`（或设 `uid`）。不删除卷、不使用 `compose down -v`。原 UID/GID、DB、用户目录路径都不变，新加入的代次记录表旧版本会忽略；保留控制卷便于排查，不需要将其挂回旧模式。若切换发生在失败过程中，先确认没有残留 worker 正使用浏览器 Profile 或文件，再进行原方式恢复。永远不要两个执行后端同时使用同一套用户卷。

## 验证边界

应先在专用隔离 Docker runner 以合成账号验证：相同用户并发创建仅一个 worker、两个用户卷严格隔离、实际 stdout/stderr/退出码、stdin 和 CDP fd3/fd4、真实浏览器/后台命令、跨用户拒绝、旧代次恢复、配置/数据回退。源代码单元或模拟不是实际 Docker 验证；未通过真实 Docker CI 不应称新后端可生产启用。此次只发布兼容的代码，**不会替任何现有部署自动启用新模式或迁移数据**。
