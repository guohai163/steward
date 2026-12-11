# 部署 Steward

<a href="assets/steward-icon.svg"><img src="assets/steward-icon.svg" width="72" alt="Steward 正式 Logo"></a>

## GitHub Actions 与镜像发布

[CI 工作流](../.github/workflows/ci.yml)检查 Go、React 前端和容器构建。镜像发布到当前仓库对应的 GitHub Container Registry 路径 `ghcr.io/<owner>/<repo>`，仓库路径统一转为小写。镜像包含 Go 服务和已构建的 React 静态文件，支持 Linux `amd64` 和 `arm64`。

| 触发条件 | CI 通过后发布的镜像标签 |
| --- | --- |
| 以 `main` 为目标的 Pull Request | 仅验证 |
| 推送到 `main` | `main`、`sha-<完整提交 SHA>` |
| 推送 `v*` Git 标签 | 对应的版本标签（如 `v1.2.3`）、`sha-<完整提交 SHA>` |

将工作流及构建文件推送到 GitHub 仓库后，在仓库的 **Actions** 查看构建和发布结果，在 **Packages** 获取镜像地址与摘要。发布任务使用仓库的 `GITHUB_TOKEN`。如果同名包已经存在，须在包设置中让该仓库拥有 Actions 写入权限。首次发布的包默认是私有的。公开包可匿名拉取。私有包使用有包读取权限且包含 `read:packages` 的 classic PAT 登录。启用组织 SSO 时还需授权该令牌。 [GitHub Container Registry 说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

私有包在部署主机上执行以下命令。按提示粘贴 PAT，输入不会显示在终端。

```bash
printf 'GHCR 访问令牌：'
IFS= read -rs ghcr_token
printf '\n'
printf '%s\n' "$ghcr_token" | docker login ghcr.io --username '你的GitHub用户名' --password-stdin
unset ghcr_token
```

## 首次部署

在有 Docker 和 Compose v2 的主机上，把同一版本的 [docker-compose.yaml](../docker-compose.yaml) 与 [.env.example](../.env.example) 放在同一目录，并保持后续部署使用同一个 Compose 项目。Compose 启动三个服务。

| 服务 | 用途 | 存储 |
| --- | --- | --- |
| `steward` | Go API、React `/live` 工作空间和 `/s3` 网关 | `steward-data` 挂在 `/var/lib/steward`，实际数据路径为 `/var/lib/steward/data` |
| `postgres` | 账户、目录、授权、审核任务和审计的持久化数据库 | `postgres-data` |
| `redis` | 预置缓存服务，当前应用尚未接入 | 缓存可丢弃，关闭 RDB 和 AOF 持久化 |

创建部署配置。

```sh
(umask 077 && cp .env.example .env)
chmod 600 .env
```

编辑 `.env`。`STEWARD_IMAGE` 填写 Actions 发布的完整镜像引用，例如 `ghcr.io/example-org/steward:main`。可以用 `sha-<完整提交 SHA>` 标签定位提交，或用 `@sha256:<镜像摘要>` 固定镜像。`STEWARD_ADMIN_EMAIL` 填写实际的管理员邮箱。将 `POSTGRES_PASSWORD` 和 `REDIS_PASSWORD` 分别设为独立随机值，例如各运行一次 `openssl rand -hex 32` 生成。运行 `openssl rand -hex 16` 生成 `STEWARD_LOGIN_TOKEN`，写入部署主机的 `.env`，同时更新部署目录的 Compose 文件以传入该变量。留空时正式登录页返回 404。按需私下分发登录地址。部署配置应保存在部署主机的私有配置目录。

首次使用空数据库时，Steward 在启动过程中自动创建管理员，并在容器日志中输出随机生成的 32 位复杂密码、TOTP 设置密钥和当前六位 OTP 验证码。启动后查看日志获取这些信息。

```sh
docker compose config --quiet
docker compose pull
docker compose up -d --wait
docker compose logs steward
```

凭据在管理员创建成功后输出一次。后续启动复用数据库中的管理员，邮箱配置仅用于首次创建。将日志中的 Base32 设置密钥导入身份验证器，选择 TOTP、30 秒周期和 6 位验证码。日志中的当前验证码带有过期时间，之后从身份验证器获取新验证码。

### 迁移旧 JSON 部署

迁移时先停止旧服务并留存备份，在启动新版 Steward 前，把旧数据导入空数据库与应用卷。使用独立挂载盘的旧桶还需在 Compose 中挂载对应目录，并在 `STEWARD_STORAGE_ROOTS` 中配置容器内路径。[JSON 迁移说明](server.md#从旧-json-存储迁移)

```sh
docker compose up -d --wait postgres redis
tar -C /path/to/old/.steward-data -cpf - . |
  docker compose run --rm --no-deps -T --entrypoint tar steward -C /var/lib/steward/data -xpf -
docker compose run --rm -T steward migrate -data /var/lib/steward/data
```

启动服务并检查工作空间是否可访问。

```sh
docker compose up -d --wait
docker compose ps
curl --fail --silent --show-error --output /dev/null http://127.0.0.1:8080/
```

在部署主机打开 `http://127.0.0.1:8080/login/<随机值>`，用管理员邮箱、密码和动态验证码进入 `/live`，再登记远程 S3 桶。根路径显示「审计改造中」，交互原型位于 `/demo/`。调整 `STEWARD_PORT` 后，将这里的 `8080` 换成实际端口。开发时可在仓库根目录执行 `docker build -t steward:local .`，将 `STEWARD_IMAGE` 改成 `steward:local`，然后执行 `docker compose up -d --wait`。[首次接入文件的步骤](server.md#首次文件接入)

### 对外访问

Compose 仅在宿主机的 `127.0.0.1` 发布 Steward 端口。PostgreSQL 与 Redis 通过 Docker 内网访问。对外部署时，在宿主机配置 HTTPS 反向代理，转发到 `http://127.0.0.1:8080`，并将 `STEWARD_PUBLIC_ORIGIN` 设为用户实际访问的 HTTPS 站点，例如 `https://storage.example.com`。该站点的正式登录路径为 `/login/<随机值>`，S3 客户端使用 `/s3` 作为 Endpoint。

代理需保留客户端原始 `Host`、请求路径和查询参数，供 S3 SigV4 验签，并用实际客户端 IP 覆盖 `X-Real-IP`。如需在审计与登录限流中使用原始客户端 IP，把 `STEWARD_TRUSTED_PROXY_IP` 设置为应用容器看到的代理源 IP。桥接网络中通常是网桥网关地址。设置信任前，确保只有可信的宿主机进程能够通过该来源直连应用。按上传大小和耗时配置代理请求体上限与超时。 [服务的代理和 S3 约定](server.md#s3-客户端)

## 备份与更新

停止 Steward 后，在同一时段导出数据库和完整应用卷。应用卷包含本地对象、隔离区和目录标识 `.catalog-id`。另外备份配置的磁盘挂载及远程桶文件或版本，并保护备份及 `.env` 的访问权限。

```sh
umask 077
mkdir -p backup
steward_backup=$(mktemp -d backup/steward.XXXXXXXX)
docker compose stop steward
docker compose exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$steward_backup/steward.pg.dump"
docker compose run --rm --no-deps -T --entrypoint tar steward -C /var/lib/steward/data -cpf - . > "$steward_backup/steward-data.tar"
```

常规更新在 `.env` 中设置新镜像引用后执行下列命令。PostgreSQL 跨大版本需先完成数据库升级或导入到新卷。`docker compose down -v` 会删除两个持久卷。 [Compose 卷删除行为](https://docs.docker.com/reference/cli/docker/compose/down/)

```sh
docker compose pull steward
docker compose up -d --wait --no-deps steward
docker compose ps
docker compose logs --tail=100 steward
```

需要恢复时，在新建的空数据库和应用卷中使用同一批次的数据库与数据目录备份，并恢复对应的额外挂载和远程桶版本。下列命令使用当前 shell 中的 `steward_backup`，新会话中将该变量设为所选备份目录。

```sh
docker compose up -d --wait postgres redis
docker compose exec -T postgres sh -c 'pg_restore --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$steward_backup/steward.pg.dump"
docker compose run --rm --no-deps -T --entrypoint tar steward -C /var/lib/steward/data -xpf - < "$steward_backup/steward-data.tar"
docker compose up -d --wait
```

## Redis 缓存方案

当前是单实例部署。服务从 PostgreSQL 恢复已提交的目录，在内存中维护运行状态，由磁盘或 S3 保存对象。Compose 的 Redis 设置密码、128 MiB 缓存上限及 `allkeys-lru`。建议按命中率与请求耗时逐项接入以下可重算数据。

| 优先级 | 建议缓存的内容 | 过期与一致性 |
| --- | --- | --- |
| 先做 | 监控页面的桶用量趋势和索引状态摘要。接入按 AppID 聚合的 60 秒和 300 秒流量后，也可缓存其展示结果。 | 容量和索引摘要可试用 15–30 秒 TTL，流量页面可试用 5–10 秒 TTL。保留原采样时间。继续在 Go 内存中对 I/O 采样，定期写汇总值，避免每个上传或下载数据块都访问 Redis。 |
| 按耗时接入 | 大目录的高频分页与搜索结果，包括从已提交的索引推导出的子目录和文件摘要 | 每次请求先鉴权。按桶、已提交目录版本及规范化查询参数隔离缓存。涉及授权范围的投影还需包含授权范围与当前授权版本。发布、索引替换、删除和对象共享变更提交后，使用新版本读取或失效旧键。TTL 可先设为 15–30 秒。 |
| 按轮询压力接入 | 审核状态页面可重建的展示结果 | 每次轮询复核访问权限，以应用或桶与任务 ID 隔离。使用约 5 秒 TTL，状态提交后失效旧键。上传结果、下载放行仍从当前目录和审核状态判断。 |

Redis 超时或未命中时回到现有计算路径。为缓存访问设置短超时，并在目录全局锁外执行网络 I/O。写入 Redis 使用已提交的数据，限制条目大小和键数量。性能验证覆盖命中率、P95 延迟以及停 Redis 时的请求行为。

账户、组权限、Key 撤销、应用路由、对象归属和引用计数、配额预留、待发布记录、深检与回收任务、审计事件均由当前数据库事务维护。文件原文、隔离文件与分片继续使用磁盘或 S3。缓存的展示数据不能作为授权、审核放行、扣减配额或物理删除的依据。

登录会话、登录限流及单次票据现在由单实例内存管理。未来确需跨实例共享时，按独立的安全状态设计。会话检查撤销与账户状态，限流使用原子计数及确定的故障处理方式，单次票据需原子消费并继续复核当前授权。应为这些状态选择独立的实例或资源策略，使其避开 `allkeys-lru` 的缓存驱逐。
