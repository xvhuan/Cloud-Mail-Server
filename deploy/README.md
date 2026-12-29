# Cloud Mail Docker 部署（PG/Redis 走容器内网）

## 升级与转发规则

1. 备份 PostgreSQL、Redis、对象存储及现有 `.env`。升级使用原来的数据卷和密钥，不要用示例文件覆盖 `.env`。
2. 在 `deploy` 目录执行 `./deploy.sh`。初始化步骤会补齐数据列和索引，刷新设置缓存。直接运行 Node 时，先使用 `AUTO_INIT=true` 启动一次。
3. 旧转发规则保存在原有列中，不再参与匹配。进入「系统设置 → 转发规则」，填写用户的登录邮箱并保存，或明确选择全部转发。规则同时影响外部来信和站内信的邮件转发、Telegram 和 Webhook。新规则为空时不转发。
4. 反向代理需将同源 `/realtime` 的 WebSocket Upgrade 请求转给 Web 服务，并保留 Host。推送连接断开后，客户端每 10 秒检查新邮件，恢复连接后停止轮询。实时推送仅覆盖当前 Node 进程的连接。

## 文件夹与回收站

- 在「权限控制」为已有角色勾选「文件夹添加」并设置数量上限，0 表示不限。新安装的默认角色可创建 5 个文件夹。删除文件夹只移除分类，邮件仍保留。
- 在「更多 → 回收站」恢复邮件或彻底删除。回收站默认从移入时起保留 30 天，到期由定时任务处理。「系统设置 → 回收站清理」设为 0 可关闭到期清理。
- 彻底删除与到期清理沿用「同步删除」开关：开启时删除数据，关闭时保留逻辑删除记录。「全局自动清理」独立按邮件创建时间执行。

## 可选设置

- `SEND_PROVIDER=smtp`：网页发信默认直连 MX。改为 `resend` 后在邮件设置中为发件域名填写 Token；改为 `cloudflare` 后提供 `CF_ACCOUNT_ID` 和 `CF_EMAIL_TOKEN`。SMTP 客户端提交和原始 MIME 转发仍走 SMTP。
- `ADMIN_PASSWORD`：仅在初始化时为不存在的 `ADMIN` 创建管理员和主邮箱，不重置已有密码。创建后可清空。
- `ANALYSIS_CACHE=true`：按时区缓存统计数据一小时。设置 `PROJECT_LINK=false` 隐藏登录页项目链接。
- LinuxDo、GitHub、Google 登录可在系统设置中配置，默认回调为站点的 `/login`。已有 LinuxDo 环境变量可继续使用。
- 验证码识别仅在本机处理主题和正文。识别规则可以指定发件地址或域名。
- Webhook 会发送邮件正文和识别出的验证码。开启前请核对目标地址及转发范围。
- 同步删除默认关闭，开启后删除不再保留软删除记录。自动清理的保留天数为 0 时不启用；按用户排除时填写登录邮箱，任务执行时间沿用 `CRON_EXPR`。

本方案特点：

- 前后端一体：`mail-vue` 在构建 `cloud-mail-server` 镜像时自动打包
- `postgres`、`redis` 在 Docker 网络内提供服务
- **不映射 PostgreSQL/Redis 到宿主机端口**（不占用宿主机 `5432/6379`）
- 发件改为服务器直连目标邮箱 `MX`（不依赖 Resend/CF）
- 你可继续使用自己的 Nginx 反代 `8787`

## 1. 服务组成

- `cloud-mail-server`
- `postgres`
- `redis`
- `minio`
- 初始化任务容器：`cloud-mail-init`、`cloud-mail-configure-storage`、`cloud-mail-refresh-cache`

## 2. 准备文件

```bash
cd deploy
cp .env.example .env
```

编辑 `.env`，至少修改：

- `DOMAIN`：收信域名数组，如 `["a.com","b.com"]`
- `ADMIN`：管理员邮箱（例如 `admin@a.com`）
- `JWT_SECRET`
- `POSTGRES_PASSWORD`
- `DATABASE_URL`（密码要和 `POSTGRES_PASSWORD` 一致）
- `PG_POOL_MAX / PG_POOL_MIN / PG_IDLE_TIMEOUT_MS / PG_CONNECT_TIMEOUT_MS / PG_MAX_USES`（建议按机器配置限制连接池）
- `MINIO_ROOT_PASSWORD`

关键点：

- `DATABASE_URL` 默认是 `@postgres:5432`，表示通过 Docker 内网访问 `postgres` 服务
- `REDIS_URL` 默认是 `redis://redis:6379/0`，表示通过 Docker 内网访问 `redis` 服务

## 3. 启动

```bash
./deploy.sh
```

查看状态：

```bash
docker compose ps
docker compose logs -f cloud-mail-server
```

说明：

- `deploy.sh` 只启动常驻服务：`postgres / redis / minio / cloud-mail-server`
- 初始化步骤使用 `docker compose run --rm` 串行执行：
  - `minio-init`
  - `cloud-mail-init`
  - `cloud-mail-configure-storage`
  - `cloud-mail-refresh-cache`
- 因为带 `--rm`，部署完成后**不会残留这些已完成的初始化容器**

## 4. 端口说明

会暴露到宿主机（仅这两个）：

- `${SMTP_BIND_PORT}`（默认 `25`，用于收信）
- `${SMTP_SECURE_BIND_PORT}`（默认 `465`，用于 SMTPS 提交，可选）
- `${API_BIND_PORT}`（默认 `8787`，前端页面 + API）

不会暴露到宿主机：

- PostgreSQL `5432`（仅容器内网）
- Redis `6379`（仅容器内网）
- MinIO `9000/9001`（仅容器内网）

## 5. 域名和 MX（多域名可共用一台）

示例：

1. `A` 记录
- `mail.example.com -> 你的服务器公网 IP`（DNS only，不要走代理）

2. `MX` 记录
- `a.com -> mail.example.com`
- `b.com -> mail.example.com`

3. 出站 25 端口
- 使用 SMTP 直投或中继时需要允许 **出站 TCP 25**。

4. 如果把本程序当作其他系统的 SMTP 提交服务器
- 监听端口默认仍是 `25`
- 可额外开启 `465` SMTPS 提交（`SMTP_SECURE_ENABLED=true`）
- 已支持 **认证后的外发 relay**（提交到站外收件人时转发到目标 MX）
- 若调用方支持 `STARTTLS`，建议开启 `SMTP_ENABLE_STARTTLS=true` 并配置证书
- 若调用方要求隐式 TLS，可配置 `SMTP_SECURE_ENABLED=true` 与 `SMTP_SECURE_PORT=465`
- 证书文件可放在 `deploy/certs/`，容器内挂载到 `/app/certs`
- 若调用方只能明文在 25 端口做 `AUTH`，可为可信内网客户端设置 `SMTP_ALLOW_INSECURE_AUTH=true`
- 未认证客户端仍只能投递到本站域名，避免开放中继

## 6. Nginx 反代示例

```nginx
server {
    listen 80;
    server_name mail.example.com;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /api {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /attachments/ {
        proxy_pass http://127.0.0.1:8787;
    }

    location /static/ {
        proxy_pass http://127.0.0.1:8787;
    }
}
```

## 7. 验收

```bash
curl -fsS http://127.0.0.1:8787/healthz
ss -lntp | grep ':25'
```

外部检查（Windows PowerShell）：

```powershell
Test-NetConnection -ComputerName mail.example.com -Port 25
```

## 8. 常见问题

1. 收不到信
- MX 是否生效
- `mail` 子域名是否指向服务器公网 IP
- 25 端口是否放行
- DNS 不能走代理（灰云）

2. 注册报错/登录异常
- 先看 `docker compose logs -f cloud-mail-server`

3. 想重置数据库
- 停服务后删除 `postgres-data` 卷再重启（会清空数据）
