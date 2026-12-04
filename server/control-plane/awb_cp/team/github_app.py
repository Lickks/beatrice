"""GitHub App transport. OAuth and installation credentials stay in the control plane."""
from __future__ import annotations

import base64
import os
import re
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, TypedDict
from urllib.parse import urlencode, urlsplit

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from awb_common import json_codec
from awb_cp.team.core import TeamError

API = "https://api.github.com"
GITHUB = "https://github.com"
MAX_RESPONSE_BYTES = 10 << 20
PAGE_SIZE = 100
MAX_PAGES = 25


class RepositoryGrant(TypedDict):
    name: str
    private: bool


@dataclass(frozen=True)
class GitHubApp:
    slug: str
    app_id: str
    private_key: str = field(repr=False)
    client_id: str
    client_secret: str = field(repr=False)
    webhook_secret: str = field(repr=False)
    public_url: str

    @classmethod
    def configured(cls) -> GitHubApp | None:
        values = [os.environ.get("AWB_TEAM_GITHUB_" + key, "").strip() for key in (
            "APP_SLUG", "APP_ID", "PRIVATE_KEY", "CLIENT_ID", "CLIENT_SECRET", "WEBHOOK_SECRET", "PUBLIC_URL",
        )]
        parsed = urlsplit(values[-1])
        if (not all(values) or not re.fullmatch(r"[a-zA-Z0-9-]+", values[0]) or not values[1].isdigit()
                or parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.query or parsed.fragment):
            return None
        return cls(*values)

    def install_url(self, state: str) -> str:
        return GITHUB + f"/apps/{self.slug}/installations/new?" + urlencode({"state": state})

    def setup_url(self, state: str) -> str:
        return self.public_url.rstrip("/") + "/team/hooks/github/start?" + urlencode({"state": state})

    @property
    def callback_url(self) -> str:
        return self.public_url.rstrip("/") + "/team/hooks/github/authorize"

    def authorize_url(self, state: str) -> str:
        return GITHUB + "/login/oauth/authorize?" + urlencode({
            "client_id": self.client_id, "redirect_uri": self.callback_url, "state": state,
        })

    def jwt(self) -> str:
        def encode(raw: bytes) -> str:
            return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

        now = int(time.time())
        try:
            key = serialization.load_pem_private_key(self.private_key.replace("\\n", "\n").encode(), password=None)
            if not isinstance(key, rsa.RSAPrivateKey):
                raise ValueError("expected RSA")
            value = encode(b'{"alg":"RS256","typ":"JWT"}') + "." + encode(
                json_codec.dump_bytes({"iat": now - 60, "exp": now + 480, "iss": self.app_id})
            )
            return value + "." + encode(key.sign(value.encode(), padding.PKCS1v15(), hashes.SHA256()))
        except (TypeError, ValueError) as error:
            raise TeamError("GitHub App key is invalid", "team_github_unconfigured", status=503) from error

    def installation_token(self, installation: int) -> str:
        result = request(API, f"/app/installations/{installation}/access_tokens", self.jwt(), body={
            "permissions": {"metadata": "read", "pull_requests": "read", "checks": "read", "statuses": "read"},
        })
        return access_token(result, "token")

    def approve_installation(self, installation: int | None, code: str, *,
                             repository: str | None = None) -> tuple[int, str, dict[str, RepositoryGrant]]:
        oauth = access_token(request(GITHUB, "/login/oauth/access_token", body={
            "client_id": self.client_id, "client_secret": self.client_secret, "code": code,
            "redirect_uri": self.callback_url,
        }), "access_token")
        if installation is None:
            if repository is None:
                raise forbidden()
            installation = self.repository_installation(repository)
        details = request(API, f"/app/installations/{installation}", self.jwt())
        if not isinstance(details, dict) or details.get("suspended_at") or details.get("id") != installation:
            raise forbidden()
        account = details.get("account") or {}
        me = request(API, "/user", oauth)
        repositories = self.repositories(installation)
        if account.get("type") == "User":
            if not me.get("id") or me["id"] != account.get("id"):
                raise forbidden()
        elif account.get("type") == "Organization":
            managed = {str(row["id"]) for row in paginate(
                f"/user/installations/{installation}/repositories", oauth, "repositories",
            ) if (row.get("permissions") or {}).get("admin") is True}
            if not repositories or not repositories.keys() <= managed:
                raise forbidden()
        else:
            raise forbidden()
        login = account.get("login")
        if not isinstance(login, str) or not login:
            raise forbidden()
        return installation, login[:256], repositories

    def repositories(self, installation: int) -> dict[str, RepositoryGrant]:
        result: dict[str, RepositoryGrant] = {}
        for row in paginate("/installation/repositories", self.installation_token(installation), "repositories"):
            repo_id, name = row.get("id"), row.get("full_name")
            if type(repo_id) is not int or repo_id <= 0 or not isinstance(name, str):
                raise forbidden()
            result[str(repo_id)] = {"name": name, "private": row.get("private") is not False}
        return result

    def current_repositories(self, installation: int) -> dict[str, RepositoryGrant]:
        details = request(API, f"/app/installations/{installation}", self.jwt())
        if not isinstance(details, dict) or details.get("id") != installation:
            raise forbidden()
        return {} if details.get("suspended_at") else self.repositories(installation)

    def repository_installation(self, repository: str) -> int:
        details = request(API, f"/repos/{repository}/installation", self.jwt())
        installation = details.get("id") if isinstance(details, dict) else None
        if type(installation) is not int or installation <= 0 or details.get("suspended_at"):
            raise forbidden()
        return installation


def forbidden() -> TeamError:
    return TeamError("GitHub installation management permission is required", "team_github_forbidden", status=403)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def access_token(result: Any, key: str) -> str:
    token = result.get(key) if isinstance(result, dict) else None
    if not isinstance(token, str) or not token:
        raise forbidden()
    return token


def request(host: str, path: str, token: str = "", *, body: dict | None = None,
            repository_token: bool = False) -> Any:
    headers = {"Accept": "application/json", "User-Agent": "Beatrice-GitHub-App"}
    if host == API:
        headers.update({"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/json"
    data = json_codec.dump_bytes(body) if body is not None else None
    req = urllib.request.Request(host + path, headers=headers, data=data)
    try:
        opener = urllib.request.build_opener(_NoRedirect())
        with opener.open(req, timeout=12) as response:
            raw = response.read(MAX_RESPONSE_BYTES + 1)
        if len(raw) > MAX_RESPONSE_BYTES:
            raise ValueError("response too large")
        return json_codec.loads(raw)
    except urllib.error.HTTPError as error:
        if repository_token and (error.code in (401, 404) or
                                 (error.code == 403 and error.headers.get("X-RateLimit-Remaining") != "0"
                                  and not error.headers.get("Retry-After"))):
            from awb_cp.team.github_repository import token_rejected

            raise token_rejected() from error
        raise TeamError("GitHub API request failed", "team_github_unavailable", status=502) from error
    except (OSError, ValueError) as error:
        raise TeamError("GitHub API request failed", "team_github_unavailable", status=502) from error


def paginate(path: str, token: str, member: str | None = None,
             *, max_pages: int = MAX_PAGES) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    separator = "&" if "?" in path else "?"
    for page in range(1, max_pages + 1):
        data = request(API, f"{path}{separator}per_page={PAGE_SIZE}&page={page}", token)
        batch = data.get(member) if member and isinstance(data, dict) else data
        if not isinstance(batch, list) or any(not isinstance(row, dict) for row in batch):
            break
        rows.extend(batch)
        if len(batch) < PAGE_SIZE:
            return rows
    raise TeamError("GitHub results could not be read completely", "team_github_incomplete", status=502)
