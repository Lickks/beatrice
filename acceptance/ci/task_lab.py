#!/usr/bin/env python3
"""Run one verification session against a task-owned Beatrice lab on 227."""
from __future__ import annotations

import argparse
import contextlib
import fcntl
from ipaddress import IPv4Address
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit


CI = Path(__file__).resolve().parent
MYSQL = "mysql:8.0"
MINIO = "bitnamilegacy/minio:2025.4.22-debian-12-r2"
CP_URL = "http://cp:8788"
SHARED_CP = "beatrice-control-plane"
SHARED_MODEL = "beatrice-fake-model"
SHARED_MODEL_URL = "http://fake-model:3000"
TASK_MODEL_URL = "http://model-gateway:3000"
TEST_MODEL = "glm-5.3-flash"
MODEL_RELAY_IMAGE = "python:3.11-slim-bookworm"
RESOURCE_LABEL = "beatrice.task-lab.run"
SLOT_COUNT = 6
DESKTOP_IDLE_SECONDS = 300


class Busy(RuntimeError):
    pass


def command(*args, check=True, capture=False, env=None, input=None, timeout=1800, pass_fds=()):
    try:
        return subprocess.run(args, check=check, text=True, capture_output=capture, env=env,
                              input=input, stdin=subprocess.DEVNULL if input is None else None,
                              timeout=timeout, pass_fds=pass_fds)
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(f"{' '.join(args[:2])} exited with status {exc.returncode}") from None
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{' '.join(args[:2])} timed out") from None


@contextlib.contextmanager
def reserve(locks, task_id, desktop, capacity_fd=None):
    with contextlib.ExitStack() as stack:
        task = stack.enter_context((locks / f"task-lab-issue-{task_id}.lock").open("a"))
        try:
            fcntl.flock(task, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy("同一任务已有独立 lab 在运行") from None
        capacity_lock = locks / "task-lab-capacity.lock"
        if capacity_fd is None:
            capacity = stack.enter_context(capacity_lock.open("a"))
        else:
            if not desktop or not os.path.samestat(os.fstat(capacity_fd), capacity_lock.stat()):
                raise ValueError("独立桌面作业的容量锁不匹配")
            capacity = capacity_fd
        try:
            fcntl.flock(capacity, (fcntl.LOCK_EX if desktop else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy("等待独立 lab 桌面编译时段或已有联调结束") from None
        for index in range(SLOT_COUNT):
            slot = stack.enter_context((locks / f"task-lab-slot-{index}.lock").open("a"))
            try:
                fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            yield capacity
            return
        raise Busy("独立 lab 名额已满")


@contextlib.contextmanager
def reserve_when_ready(locks, task_id, desktop, capacity_fd, wait_seconds):
    deadline = time.monotonic() + wait_seconds
    with contextlib.ExitStack() as leases:
        while True:
            try:
                capacity = leases.enter_context(reserve(locks, task_id, desktop, capacity_fd))
            except Busy as error:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise
                print(f"工位等待：{error}", flush=True)
                time.sleep(min(30, remaining))
            else:
                break
        yield capacity


def checkout(source, dest, sha):
    command("git", "clone", "--quiet", "--local", "--shared", "--no-checkout", str(source), str(dest))
    if command("git", "-C", str(dest), "cat-file", "-e", sha + "^{commit}", check=False, capture=True).returncode:
        origin = command("git", "-C", str(source), "remote", "get-url", "origin", capture=True).stdout.strip()
        command("git", "-C", str(dest), "fetch", "--quiet", "--depth=1", origin, sha)
    env = dict(os.environ, GIT_LFS_SKIP_SMUDGE="1")
    command("git", "-C", str(dest), "checkout", "--quiet", "--detach", sha, env=env)
    if command("git", "-C", str(dest), "rev-parse", "HEAD", capture=True).stdout.strip() != sha:
        raise RuntimeError("任务检出版本不匹配")


def task_image(repo, sha, role):
    tag = f"beatrice-task-{role}:{sha}"
    current = command("docker", "image", "inspect", "--format",
                      '{{index .Config.Labels "beatrice.task-lab.sha"}}', tag, check=False, capture=True)
    if current.returncode or current.stdout.strip() != sha:
        build_args = []
        for name in ("DEBIAN_MIRROR", "PYTHON_PACKAGE_INDEX", "NPM_REGISTRY", "OBSCURA_RELEASE_BASE"):
            value = os.environ.get(f"AWB_TASK_LAB_{name}")
            if value:
                build_args.extend(("--build-arg", f"{name}={value}"))
        obscura = Path(os.environ.get("AWB_TASK_LAB_OBSCURA_DIR") or Path.home() / "beatrice-obscura-release")
        if role == "execution-node" and (obscura / "obscura.tar.gz").is_file():
            build_args.extend(("--build-context", f"obscura_source={obscura}"))
        command("docker", "build", "--target", role, "--label", f"beatrice.task-lab.sha={sha}",
                "--build-arg", "AWB_SERVER_VERSION=0.0.0-task", *build_args,
                "-f", str(repo / "deploy/docker/Dockerfile"), "-t", tag, str(repo))
    return tag


def wait_until(description, attempt, seconds=180):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if attempt():
            return
        time.sleep(2)
    raise RuntimeError(f"{description}未就绪")


def cleanup(name):
    failed = []
    for kind, list_args, remove_args in (
        ("container", ("ps", "-aq"), ("rm", "-fv")),
        ("network", ("network", "ls", "-q"), ("network", "rm")),
        ("volume", ("volume", "ls", "-q"), ("volume", "rm")),
    ):
        try:
            ids = command("docker", *list_args, "--filter", f"label={RESOURCE_LABEL}={name}",
                          capture=True, timeout=30).stdout.splitlines()
            if ids:
                command("docker", *remove_args, *ids, capture=True, timeout=70)
        except RuntimeError:
            failed.append(kind)
    if failed:
        raise RuntimeError(f"lab {name} 未完全回收：{', '.join(failed)}")
    print(f"已回收任务 lab {name}", flush=True)


def recover_abandoned_labs(locks):
    names = set()
    for resource in ("network", "volume"):
        result = command("docker", resource, "ls", "--filter", f"label={RESOURCE_LABEL}", "--format",
                         '{{.Label "beatrice.task-lab.run"}}', capture=True, timeout=30)
        names.update(result.stdout.splitlines())
    for name in names:
        if not re.fullmatch(r"beatrice-task-[a-f0-9]{16}", name):
            continue
        lease = locks / f"{name}.lock"
        if not lease.exists():
            continue
        with lease.open("a") as owner:
            try:
                fcntl.flock(owner, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            cleanup(name)


def shared_model_config(source):
    """Read only model settings from the documented shared test deployment."""
    result = command("docker", "exec", "-i", SHARED_CP, "python3", "-",
                     input=READ_SHARED_MODELS, capture=True, check=False, timeout=20)
    if result.returncode:
        raise RuntimeError("无法读取 227 共享 lab 的模型配置")
    try:
        settings = json.loads(result.stdout)
        env_file = source / "deploy/docker/.env.lab"
        config = {}
        for line in env_file.read_text().splitlines():
            name, _, value = line.partition("=")
            if name in {"ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"}:
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
                    value = value[1:-1]
                config[name] = value
        key = config.get("ANTHROPIC_API_KEY", "")
        upstream = config.get("ANTHROPIC_BASE_URL", "")
        fingerprint = hashlib.sha256(key.encode()).hexdigest()[:12]
        if not key or fingerprint != settings["fingerprint"]:
            raise RuntimeError("227 共享 lab 的部署密钥与生效模型配置不一致")
        if (settings["base_url"] != SHARED_MODEL_URL
                or settings["engines"] != {"claude": "gateway", "codex": "gateway"}):
            raise RuntimeError("227 共享 lab 需配置双引擎测试网关")
        parsed = urlsplit(upstream)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname
                or parsed.username is not None or parsed.query or parsed.fragment):
            raise RuntimeError("227 共享 lab 的测试网关上游地址无效")
        active_upstream = command(
            "docker", "exec", SHARED_MODEL, "python3", "-c",
            'import hashlib, os; print(hashlib.sha256(os.environ["FAKE_MODEL_UPSTREAM"].encode()).hexdigest())',
            capture=True, check=False, timeout=15,
        )
        if active_upstream.returncode or active_upstream.stdout.strip() != hashlib.sha256(upstream.encode()).hexdigest():
            raise RuntimeError("227 共享 lab 的部署上游与生效模型配置不一致")
        return upstream, {
            "gateway_base_url": TASK_MODEL_URL, "gateway_api_key": key,
            "auth_mode": "gateway", "codex_auth_mode": "gateway",
            "model_overrides": {
                engine: {model: override for model, override in settings["model_overrides"][engine].items()
                         if model == TEST_MODEL}
                for engine in ("claude", "codex")
            },
        }
    except (OSError, ValueError, KeyError, TypeError):
        raise RuntimeError("227 共享 lab 的模型配置缺失或格式无效") from None


class Lab:
    def __init__(self, root, task_id, sha):
        self.root = root
        self.task_id = task_id
        self.sha = sha
        self.name = "beatrice-task-" + secrets.token_hex(8)
        self.label = f"{RESOURCE_LABEL}={self.name}"
        self.db_secret = secrets.token_hex(24)
        self.object_secret = secrets.token_hex(24)
        self.admin = secrets.token_hex(24)
        self.node_secret = secrets.token_hex(24)

    def container(self, role):
        return f"{self.name}-{role}"

    def start(self, role, image, variables, *options, entrypoint=()):
        env_file = self.root / f"{role}.env"
        with os.fdopen(os.open(env_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as out:
            for key, value in variables.items():
                print(f"{key}={value}", file=out)
        try:
            command("docker", "run", "-d", "--init", "--pull=never", "--name", self.container(role),
                    "--label", self.label, "--network", self.name, "--network-alias", role,
                    "--env-file", str(env_file), *options, image, *entrypoint, capture=True)
        finally:
            env_file.unlink(missing_ok=True)

    def exec(self, role, *args, options=(), **kwargs):
        return command("docker", "exec", *options, self.container(role), *args, **kwargs)

    def ready(self, role, url):
        wait_until(f"{role} ", lambda: self.exec(role, "curl", "-fsS",
                   "--max-time", "3", url, check=False, capture=True, timeout=12).returncode == 0)

    def setup_models(self, upstream, model_config):
        # The gateway has egress but cannot load code from the candidate checkout.
        proxy = self.root / "fake_model.py"
        command("docker", "cp", f"{SHARED_MODEL}:/app/fake_model.py", str(proxy), capture=True, timeout=20)
        proxy.chmod(0o644)
        egress = self.container("model-egress")
        command("docker", "network", "create", "--label", self.label, egress, capture=True, timeout=20)
        task_key = secrets.token_hex(24)
        relay_env = {
            "FAKE_MODEL_UPSTREAM": upstream,
            "TASK_MODEL_KEY": task_key,
            "UPSTREAM_MODEL_KEY": model_config["gateway_api_key"],
        }
        self.start("model-gateway", MODEL_RELAY_IMAGE, relay_env,
                   "--user", "65534:65534", "--cap-drop", "ALL", "--read-only",
                   "--security-opt", "no-new-privileges", "--sysctl", "net.ipv4.ip_forward=0",
                   "--mount", f"type=bind,source={proxy},target=/fake_model.py,readonly",
                   "--entrypoint", "/usr/local/bin/python3", entrypoint=("-B", "-c", MODEL_RELAY))
        command("docker", "network", "connect", egress, self.container("model-gateway"),
                capture=True, timeout=20)
        result = self.exec("cp", "python3", "-c", SEED_TASK_MODELS, options=("-i",),
                           input=json.dumps(dict(model_config, gateway_api_key=task_key)),
                           capture=True, check=False, timeout=65)
        if result.returncode:
            raise RuntimeError("独立 lab 模型配置初始化失败")

    def up(self, repo, cp_image, node_image, model_config):
        command("docker", "network", "create", "--internal", "--label", self.label,
                "--label", f"beatrice.task-lab.id={self.task_id}",
                "--label", f"beatrice.task-lab.sha={self.sha}", self.name, capture=True)
        signing = self.container("signing")
        command("docker", "volume", "create", "--label", self.label, signing, capture=True)
        self.start("mysql", MYSQL, {"MYSQL_ROOT_PASSWORD": self.db_secret})
        self.start("objects", MINIO, {"MINIO_ROOT_USER": "tasklab", "MINIO_ROOT_PASSWORD": self.object_secret},
                   "--entrypoint", "/opt/bitnami/minio/bin/minio", entrypoint=("server", "/bitnami/minio/data"))
        mysql_env = dict(os.environ, MYSQL_PWD=self.db_secret)
        mysql = ("mysql", "--protocol=TCP", "-h", "127.0.0.1", "-uroot")
        mysql_options = ("-i", "-e", "MYSQL_PWD")
        wait_until("MySQL ", lambda: self.exec("mysql", *mysql, "-e", "SELECT 1", options=mysql_options, env=mysql_env,
                   check=False, capture=True, timeout=12).returncode == 0, seconds=360)
        app_password = secrets.token_hex(24)
        sql = f"CREATE USER 'tasklab'@'%' IDENTIFIED BY '{app_password}';\n"
        for schema in ("control", "node"):
            sql += (f"CREATE DATABASE {schema} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;\n"
                    f"GRANT ALL ON {schema}.* TO 'tasklab'@'%';\n")
        self.exec("mysql", *mysql, options=mysql_options, env=mysql_env, input=sql, capture=True, timeout=60)
        for schema in ("control", "node"):
            sql = (repo / f"deploy/production/sql/init-schema-{schema}.sql").read_text()
            self.exec("mysql", *mysql, schema, options=mysql_options, env=mysql_env, input=sql, capture=True, timeout=360)
        self.ready("objects", "http://127.0.0.1:9000/minio/health/ready")
        db = dict(AWB_MYSQL_HOST="mysql", AWB_MYSQL_USER="tasklab", AWB_MYSQL_PASSWORD=app_password)
        self.start("cp", cp_image, dict(
            db, AWB_MYSQL_DATABASE="control", AWB_CONTROL_MYSQL_DATABASE="control",
            AWB_PUBLIC_BASE_URL=CP_URL, AWB_OBJECT_STORE_ENDPOINT="objects:9000",
            AWB_OBJECT_STORE_SECURE="false", AWB_OBJECT_STORE_ACCESS_KEY="tasklab",
            AWB_OBJECT_STORE_SECRET_KEY=self.object_secret, AWB_OBJECT_STORE_BUCKET="task-lab",
            AWB_ADMIN_TOKEN=self.admin, AWB_TOKEN_SIGNING_PRIVATE_KEY="/data/signing/node-token.key",
            AWB_TOKEN_SIGNING_PUBLIC_KEY="/data/signing/node-token.pub",
            AWB_BOOTSTRAP_NODES_JSON=json.dumps([{
                "node_id": "node_a", "name": "Task node", "public_url": "http://node:8788",
                "credential": self.node_secret,
            }]),
        ), "-v", f"{signing}:/data/signing")
        self.ready("cp", "http://127.0.0.1:8788/ready")
        self.setup_models(*model_config)
        self.start("node", node_image, dict(
            db, AWB_MYSQL_DATABASE="node", AWB_CONTROL_PLANE_URL=CP_URL,
            AWB_NODE_ID="node_a", AWB_NODE_NAME="Task node",
            AWB_NODE_PUBLIC_URL="http://node:8788", AWB_NODE_MANAGEMENT_URL="http://node:8788",
            AWB_NODE_CREDENTIAL=self.node_secret, AWB_TOKEN_SIGNING_PUBLIC_KEY="/keys/node-token.pub",
            AWB_ISOLATION_SANDBOX="bwrap", AWB_CC_MGR_BUNDLE="/opt/awb/cc-mgr/cc-mgr.mjs",
            AWB_CC_MGR_ENABLED="true",
        ), "--cap-add", "SYS_ADMIN", "--security-opt", "seccomp=unconfined",
           "--security-opt", "apparmor=unconfined", "-v", f"{signing}:/keys:ro")
        self.ready("node", "http://127.0.0.1:8788/ready")

    def account(self):
        env = dict(os.environ, ACC_ADMIN_TOKEN=self.admin, ACC_TEAM_MODEL=TEST_MODEL)
        result = self.exec("node", "node", "-", options=("-i", "-e", "ACC_ADMIN_TOKEN", "-e", "ACC_TEAM_MODEL"),
                           input=CREATE_ACCOUNT, env=env, capture=True, check=False, timeout=270)
        if result.returncode:
            message = {
                2: f"临时账号的双引擎目录必须各只列出 {TEST_MODEL}",
                3: f"临时账号的 {TEST_MODEL} 双引擎短请求未通过",
            }.get(result.returncode, "临时账号或节点验权失败")
            raise RuntimeError(message)
        account = json.loads(result.stdout)
        return dict(os.environ, ACC_USER=account["username"], ACC_PASSWORD=account["password"],
                    ACC_TEAM_MODEL=TEST_MODEL,
                    ACC_ADMIN_TOKEN=self.admin, ACC_CP_URL=CP_URL,
                    ACC_TASK_LAB_NETWORK=self.name, ACC_TASK_LAB_ID=self.task_id)

    def web(self, script, env):
        evidence = "/tmp/beatrice-task-evidence"
        self.exec("node", "mkdir", "-m", "700", evidence, options=("--user", "awb"))
        env = dict(env, ACC_EVIDENCE_DIR=evidence)
        try:
            self.exec("node", "node", "-", options=("-i", "--user", "awb", "-e", "ACC_CP_URL",
                      "-e", "ACC_USER", "-e", "ACC_PASSWORD", "-e", "ACC_EVIDENCE_DIR"),
                      input=script, env=env)
        finally:
            report = Path.home() / "beatrice-task-lab" / "results" / self.name
            report.mkdir(parents=True, mode=0o700)
            command("docker", "cp", f"{self.container('node')}:{evidence}/.", str(report), timeout=45)
            print(f"网页证据目录 {report}", flush=True)


READ_SHARED_MODELS = r"""
import json, os, urllib.request

request = urllib.request.Request(
    "http://127.0.0.1:8788/rpc",
    data=b'{"method":"admin_platform_settings_get","params":{"refresh_catalogs":false}}',
    headers={"Content-Type": "application/json", "Authorization": "Bearer " + os.environ["AWB_ADMIN_TOKEN"]},
)
with urllib.request.urlopen(request, timeout=12) as response:
    result = json.load(response)["result"]
print(json.dumps({
    "base_url": result["gateway"]["base_url"],
    "fingerprint": result["gateway"]["api_key_fingerprint"],
    "engines": result["auth"]["engines"],
    "model_overrides": result["model_overrides"],
}))
"""


SEED_TASK_MODELS = r"""
import json, os, sys, urllib.request

def rpc(method, params):
    request = urllib.request.Request(
        "http://127.0.0.1:8788/rpc",
        data=json.dumps({"method": method, "params": params}).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + os.environ["AWB_ADMIN_TOKEN"]},
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        if "error" in json.load(response):
            sys.exit(1)

settings = json.load(sys.stdin)
overrides = settings.pop("model_overrides")
rpc("admin_platform_settings_set", settings)
for engine in ("claude", "codex"):
    for model_id, override in overrides[engine].items():
        fields = {name: override[name] for name in ("display_name", "context_window", "efforts", "oneshot", "manual")
                  if name in override}
        if fields:
            rpc("admin_global_model_override_set", {**fields, "engine": engine, "model_id": model_id})
"""


MODEL_RELAY = r"""
import hmac, os, socket, urllib.parse
from http.server import ThreadingHTTPServer
from fake_model import Handler

class ModelRelay(Handler):
    upstream = urllib.parse.urlsplit(os.environ["FAKE_MODEL_UPSTREAM"])
    task_key = os.environ["TASK_MODEL_KEY"].encode()
    upstream_key = os.environ["UPSTREAM_MODEL_KEY"]

    def request_path(self):
        url = urllib.parse.urlsplit(self.path)
        return url.path if not (url.scheme or url.netloc or url.fragment) else None

    def authenticate(self):
        auth = self.headers.get_all("Authorization", [])
        api_keys = self.headers.get_all("X-API-Key", [])
        if (len(auth) > 1 or len(api_keys) > 1 or not (auth or api_keys)
                or any(not hmac.compare_digest(value.encode(), b"Bearer " + self.task_key) for value in auth)
                or any(not hmac.compare_digest(value.encode(), self.task_key) for value in api_keys)):
            self.send_error(401)
            return False
        if auth:
            self.headers.replace_header("Authorization", "Bearer " + self.upstream_key)
        if api_keys:
            self.headers.replace_header("X-API-Key", self.upstream_key)
        return True

    def do_GET(self):
        if self.request_path() != "/v1/models":
            self.send_error(404)
            return
        if "Transfer-Encoding" in self.headers or self.headers.get_all("Content-Length", []) not in ([], ["0"]):
            self.send_error(400)
            return
        if self.authenticate():
            super().do_GET()

    def do_POST(self):
        if self.request_path() not in {"/v1/messages", "/v1/messages/count_tokens", "/v1/responses"}:
            self.send_error(404)
            return
        lengths = self.headers.get_all("Content-Length", [])
        if ("Transfer-Encoding" in self.headers or len(lengths) != 1
                or not lengths[0].isascii() or not lengths[0].isdecimal()):
            self.send_error(400)
            return
        if self.authenticate():
            super().do_POST()

    def log_message(self, *args):
        pass

# The alias exists only on the task network. The shared lab cannot connect back.
socket.setdefaulttimeout(60)
ThreadingHTTPServer((socket.gethostbyname("model-gateway"), 3000), ModelRelay).serve_forever()
"""


CREATE_ACCOUNT = r"""
const { setTimeout: pause } = require('node:timers/promises');
(async () => {
  async function req(url, body, bearer, timeout = 5000) {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json',
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (data.error) throw new Error('RPC rejected');
    return data.result ?? data;
  }
  const username = 'lab_tester';
  const created = await req('http://cp:8788/rpc', {
    jsonrpc:'2.0', id:1, method:'admin_operator_create',
    params:{username, display_name:'Lab tester', node_id:'node_a'},
  }, process.env.ACC_ADMIN_TOKEN);
  const password = created.initial_password;
  if (!password) throw new Error('Missing temporary password');
  const session = await req('http://cp:8788/auth/login', {username,password});
  if (!session.node_token) throw new Error('Missing node token');
  for (let attempt=0; attempt<24; attempt++) {
    try {
      await req('http://node:8788/rpc', {jsonrpc:'2.0',id:1,method:'whoami',params:{}}, session.node_token);
      break;
    } catch (error) {
      if (attempt === 23) throw error;
      await pause(2000);
    }
  }
  const model = process.env.ACC_TEAM_MODEL;
  const agents = ['claude-code', 'codex'];
  const inCatalog = async (agent) => {
    for (let attempt = 0; attempt < 14; attempt++) {
      try {
        const result = await req('http://node:8788/rpc', {
          jsonrpc:'2.0', id:1, method:'agent_capabilities', params:{agent},
        }, session.node_token);
        if (result.source === 'gateway' && !result.error &&
            result.availableModels.length === 1 && result.availableModels[0].id === model) {
          return true;
        }
      } catch {}
      await pause(2000);
    }
    return false;
  };
  if (!(await Promise.all(agents.map(inCatalog))).every(Boolean)) {
    process.exitCode = 2;
    return;
  }
  const replies = await Promise.allSettled(agents.map(agent => req('http://node:8788/rpc', {
    jsonrpc:'2.0', id:1, method:'model_oneshot',
    params:{agent, model, prompt:'只回复 OK', max_tokens:128},
  }, session.node_token, 45000)));
  if (!replies.every(reply => reply.status === 'fulfilled' &&
      reply.value.model === model && typeof reply.value.text === 'string' && reply.value.text.trim())) {
    process.exitCode = 3;
    return;
  }
  console.log(JSON.stringify({username,password}));
})().catch(() => { console.error('task lab account or node authentication failed'); process.exitCode=1; });
"""


def stop(signum, frame):
    raise InterruptedError(f"收到信号 {signum}")


def desktop_requests(fd):
    pending = b""
    while True:
        deadline = time.monotonic() + DESKTOP_IDLE_SECONDS
        while b"\n" not in pending:
            remaining = max(0, deadline - time.monotonic())
            if not select.select([fd], [], [], remaining)[0]:
                print("桌面联调空闲超时", flush=True)
                return
            data = os.read(fd, 4096)
            if not data:
                if pending:
                    raise ValueError("桌面联调请求必须以换行结束")
                return
            pending += data
            if len(pending.partition(b"\n")[0]) > 16384:
                raise ValueError("桌面联调请求过长")
        line, pending = pending.split(b"\n", 1)
        request = json.loads(line)
        if request == {"close": True}:
            return
        if not isinstance(request, dict) or set(request) != {"sha", "cases"}:
            raise ValueError("桌面联调请求需要 sha 和 cases")
        sha, cases = request["sha"], request["cases"]
        if not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{40}", sha):
            raise ValueError("桌面联调请求需要完整提交号")
        if not isinstance(cases, list) or not all(
            isinstance(case, str) and re.fullmatch(r"acceptance/desktop/[\w.-]+\.test\.mjs", case)
            for case in cases
        ):
            raise ValueError("桌面用例路径不符合要求")
        yield sha, cases or ["--check-window"]


def desktop_session(capacity, base_sha, env):
    env = dict(env, ACC_TASK_LAB_KEEP_WINDOW="1", ACC_TASK_LAB_BACKEND_SHA=base_sha)
    fcntl.flock(capacity, fcntl.LOCK_UN)
    print("桌面联调会话就绪，等待请求", flush=True)
    for sha, cases in desktop_requests(sys.stdin.fileno()):
        try:
            fcntl.flock(capacity, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({"sha": sha, "exit": 75}), flush=True)
            continue
        try:
            result = command("bash", str(CI / "linux_selftest.sh"), sha, *cases, env=env, check=False)
            print(json.dumps({"sha": sha, "exit": result.returncode}), flush=True)
        finally:
            fcntl.flock(capacity, fcntl.LOCK_UN)


def desktop_peer(sha, lab, env, display_fds):
    peer_env = dict(env, ACC_TASK_LAB_PEER="1", ACC_TASK_LAB_KEEP_WINDOW="1")
    print("准备独立对照窗口", flush=True)
    command("bash", str(CI / "linux_selftest.sh"), sha, "--check-window", env=peer_env, pass_fds=display_fds)
    peer = f"beatrice-selftest-{os.getuid()}-peer"
    info = json.loads(command("docker", "inspect", peer, capture=True, timeout=15).stdout)[0]
    if (info["Config"]["Labels"] or {}).get(RESOURCE_LABEL) != lab.name:
        raise RuntimeError("对照窗口不属于本次独立 lab")
    address = IPv4Address(info["NetworkSettings"]["Networks"][lab.name]["IPAddress"])
    # Publish the peer CDP inside this task's private Docker network only.
    command("docker", "exec", "-d", peer, "node", "-e", """
const net = require('node:net');
net.createServer(client => {
  const browser = net.connect(9222, '127.0.0.1');
  for (const [stream, other] of [[client, browser], [browser, client]]) {
    stream.on('error', () => other.destroy());
    stream.on('close', () => other.destroy());
    stream.pipe(other);
  }
}).listen(9333, process.argv[1]);
""", str(address), timeout=15)
    print("对照窗口已就绪", flush=True)
    return f"http://{address}:9333"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task_id")
    parser.add_argument("sha")
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--check", action="store_true")
    modes.add_argument("--web", metavar="JS")
    modes.add_argument("--desktop", nargs="+", metavar="CASE")
    modes.add_argument("--window", action="store_true")
    modes.add_argument("--desktop-session", action="store_true")
    parser.add_argument("--peer-window", action="store_true")
    parser.add_argument("--wait-capacity", type=int, default=0, metavar="SECONDS")
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,100}", args.task_id) or not re.fullmatch(r"[a-f0-9]{40}", args.sha):
        parser.error("请提供任务 ID 和已推送的完整提交号")
    if args.peer_window and not args.desktop:
        parser.error("对照窗口仅用于桌面用例")
    if not 0 <= args.wait_capacity <= 10800:
        parser.error("容量等待时间须在 0 至 10800 秒之间")
    desktop = args.window or args.desktop_session or bool(args.desktop)
    locks = Path.home() / ".beatrice-locks"
    locks.mkdir(exist_ok=True)
    source = Path.home() / "beatrice-lab" / "repo"
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, stop)
    try:
        leased = os.environ.get("ACC_TEAM_TASK_CAPACITY_FD")
        desktop_fd = os.environ.get("ACC_TEAM_LINUX_DESKTOP_FD")
        if leased is not None and (not args.desktop or desktop_fd is None):
            raise ValueError("持独立桌面工位票时须提交桌面用例")
        if args.peer_window and leased is None:
            raise ValueError("双窗口作业须先持独立桌面工位票")
        capacity_fd = int(leased) if leased is not None else None
        display_fds = (int(desktop_fd),) if leased is not None else ()
        stdin_script = sys.stdin.read() if args.web == "-" else None
        if stdin_script is not None and not stdin_script.strip():
            raise RuntimeError("未收到网页用例")
        with reserve_when_ready(locks, args.task_id, desktop, capacity_fd, args.wait_capacity) as capacity, \
                tempfile.TemporaryDirectory(prefix="beatrice-task-lab.") as temp:
            recover_abandoned_labs(locks)
            model_config = shared_model_config(source)
            root = Path(temp)
            repo = root / "checkout"
            checkout(source, repo, args.sha)
            with (locks / "task-lab-image-build.lock").open("a") as build_lock:
                try:
                    fcntl.flock(build_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise Busy("已有任务正在构建 lab 镜像") from None
                cp_image = task_image(repo, args.sha, "control-plane")
                node_image = task_image(repo, args.sha, "execution-node")
            lab = Lab(root, args.task_id, args.sha)
            with (locks / f"{lab.name}.lock").open("x") as owner:
                fcntl.flock(owner, fcntl.LOCK_EX)
                try:
                    print(f"准备任务 lab {lab.name}，提交 {args.sha}", flush=True)
                    lab.up(repo, cp_image, node_image, model_config)
                    env = lab.account()
                    print(f"任务 lab 已就绪，登录、节点验权和 {TEST_MODEL} 双引擎目录及短请求通过，任务 {args.task_id}", flush=True)
                    if args.desktop_session:
                        desktop_session(capacity, args.sha, env)
                    elif desktop:
                        checks = ["--check-window"] if args.window else args.desktop
                        if args.peer_window:
                            env["ACC_PEER_CDP_URL"] = desktop_peer(args.sha, lab, env, display_fds)
                        print("准备主窗口并运行用例", flush=True)
                        command("bash", str(CI / "linux_selftest.sh"), args.sha, *checks, env=env, pass_fds=display_fds)
                    elif args.web:
                        if args.web == "-":
                            script = stdin_script
                        else:
                            path = (repo / args.web).resolve()
                            if not path.is_relative_to(repo):
                                raise RuntimeError("网页用例路径须在任务检出内")
                            script = path.read_text()
                        if not script.strip():
                            raise RuntimeError("未收到网页用例")
                        lab.web(script, env)
                finally:
                    cleanup(lab.name)
    except Busy as error:
        print(error, file=sys.stderr)
        return 75
    except (RuntimeError, OSError, ValueError) as error:
        print(f"独立 lab 未完成：{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
