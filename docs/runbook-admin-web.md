# Admin Web 运行手册

## 入口

- URL：`http://<host>:8788/admin/`
- 登录：粘贴 Server `admin_token`（env `AWB_ADMIN_TOKEN` / TOML `admin_token`）
- 元数据：**MySQL 8**；文件树仍在 `data_dir/operators/`

## 本地开发

```bash
# MySQL（示例）
docker run -d --name awb-mysql \
  -e MYSQL_ROOT_PASSWORD=awbroot \
  -e MYSQL_DATABASE=awb -e MYSQL_USER=awb -e MYSQL_PASSWORD=awbpass \
  -p 3306:3306 mysql:8.0

export AWB_MYSQL_HOST=127.0.0.1
export AWB_MYSQL_USER=awb
export AWB_MYSQL_PASSWORD=awbpass
export AWB_MYSQL_DATABASE=awb

pip install -r server/requirements.txt
python -m awb_server --data-dir ./data --port 8788 --admin-token admin-dev

# Admin UI 热更新
cd admin-ui && npm install && npm run dev
# 或构建进 Server 静态目录
npm run build   # → server/awb_server/static/admin
```

## 日常操作（管理端）

1. 登录 `/admin/`
2. **账号** → 创建 Operator（默认勾选 `default` 工作区 + 立即签发连接包）
3. 弹层复制 JSON / 下载 / 复制领取链接发给用户
4. 用户 Cindy 导入连接包；或打开 `/claim/<code>` 一次领取
5. 人走 / 丢 token：账号详情或 Token 页吊销；或停用账号

## 连接包字段

```json
{
  "server_url": "http://host:8788",
  "access_token": "awb_...",
  "operator": "alice",
  "display_name": "Alice"
}
```

明文 token 只在签发响应中出现一次；领取码 redeem 后清空载荷。

## 工作目录

- 建号自动 Personal Root：`data/operators/<name>/`
- 默认 workspace：`workspaces/default/`
- 详情页可代建更多 workspace（仅名称，路径由服务端计算）

## API 自测

```bash
export AWB_MYSQL_HOST=127.0.0.1 AWB_MYSQL_USER=awb AWB_MYSQL_PASSWORD=awbpass AWB_MYSQL_DATABASE=awb
python scripts/smoke_admin_api.py   # SMOKE_ADMIN_API_OK
```

## Docker

```bash
docker compose -f deploy/docker/docker-compose.yml --env-file deploy/docker/.env.lab up --build -d
# Admin: http://127.0.0.1:8788/admin/  token 见 AWB_ADMIN_TOKEN
```
