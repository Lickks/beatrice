"""turns 表：记账写入与用量报表。"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session as SASession

from awb_common.engine import DEFAULT_ENGINE
from awb_common.store.models import TurnRow
from awb_common.store.types import _TZ, Operator, _as_int, _days_ago_iso, _now, new_id

#: 唯一「算在用户自己账上」的记账来源。用户可见口径——桌面用量页、5 小时额度——
#: 只认它，其余一律当平台内部辅助调用：不显示、不扣额度。
#:
#: 方向是白名单，不是「等于 oneshot 就排除」：以后再加语义索引、记忆审阅这类内部
#: 调用，不用回来改这里就自动落在内部一侧。判定看的是**谁发起的调用**，不是哪个
#: 模型答的，所以辅助模型换成任何一档都不影响口径。
USER_TURN_SOURCE = "cc-mgr"

#: 服务端自己写的辅助调用来源（``model_oneshot``）。客户端不得自称——来源决定要不要
#: 扣额度，rpc.usage_report 因此忽略客户端传的来源。
INTERNAL_ONESHOT_SOURCE = "oneshot"


def usage_note(
    source: str,
    desktop_session_id: str | None = None,
    session_resume: str | None = None,
    engine: str = "claude",
) -> str:
    """``turns.note`` 的正文：来源标签 + 会话标识。不落对话正文。

    这里的格式和 :data:`USER_TURN_NOTE_LIKE` 是同一条不变量的两半，必须一起改。

    会话标识的标签跟引擎走：Claude 那侧是 CLI ``--resume`` 的 uuid，codex 那侧是
    app-server 的 threadId，两者不是一回事，管理端读到 ``claude_session=<threadId>``
    会照着去查一条不存在的 Claude 会话。
    """
    note = f"[usage_report source={source}]"
    if desktop_session_id:
        note += f" desktop_session={desktop_session_id}"
    if session_resume:
        note += f" {'codex' if engine == 'codex' else 'claude'}_session={session_resume}"
    return note


#: 匹配用户对话行的 note。``]`` 收尾，免得来源名以 ``cc-mgr`` 开头的其他来源被误算
#: 进来；MySQL LIKE 只有 ``%`` 和 ``_`` 是通配符，这段模式里都没有。
USER_TURN_NOTE_LIKE = f"%source={USER_TURN_SOURCE}]%"

#: 拼进 :func:`sqlalchemy.text` 的 WHERE 片段（含前导 AND）。模式来自模块常量，
#: 不含外部输入。``%`` 按字面写一遍就好：SQLAlchemy 编译 ``text()`` 时会按方言自己
#: 处理 DBAPI 的百分号转义。
_USER_TURNS_ONLY = " AND note LIKE '" + USER_TURN_NOTE_LIKE + "'"


def _token_total(row: dict[str, Any] | None = None, **fields: Any) -> int:
    """Processed tokens: input + output + cache read + cache write.

    Anthropic buckets are mutually exclusive; summing them is the product
    usage total (not a billing equivalent).
    """
    src = dict(row or {})
    src.update(fields)
    return (
        _as_int(src.get("input_tokens"))
        + _as_int(src.get("output_tokens"))
        + _as_int(src.get("cache_read_tokens"))
        + _as_int(src.get("cache_creation_tokens"))
    )


# --- 报表 SQL ---
#
# 全是模块常量：``{}`` 占位只由本模块的白名单片段填（时间桶表达式、来源过滤、
# 时间窗），外部输入一律走 ``:name`` 绑定参数。

_SUMS = (
    "COALESCE(SUM(input_tokens),0) AS input_tokens, "
    "COALESCE(SUM(output_tokens),0) AS output_tokens, "
    "COALESCE(SUM(cache_read_tokens),0) AS cache_read_tokens, "
    "COALESCE(SUM(cache_creation_tokens),0) AS cache_creation_tokens, "
    "COALESCE(SUM(total_cost_usd),0) AS total_cost_usd, "
)
_TURNS = "COUNT(DISTINCT COALESCE(turn_group, id)) AS turns"
_SESSIONS = "COUNT(DISTINCT session_id) AS sessions"

#: 模型 id 的网关路由后缀（`[1m]` 等）。Claude Code 按目录窗口决定要不要加：窗口
#: ≥1M 才带（见桌面 ``awb-model-window.ts``），而同一轮里主线和子代理的请求可以一个
#: 带、一个不带。按原串分组就会把同一个模型拆成「带后缀」和「裸 id」两行。
_MODEL_SUFFIX_RE = re.compile(r"\[[^\]]*\]\s*$")


def normalize_model_id(model: str | None) -> str:
    """模型 id 去掉尾部方括号路由后缀，用于**归组与展示**。

    只剥方括号段，不碰 ``-YYYYMMDD`` 这类日期别名——``deepseek-v4-flash-0731`` 是
    另一个模型，不是同一种写法的两种拼法。空串与全是后缀的串统一落到 ``unknown``。
    """
    stripped = _MODEL_SUFFIX_RE.sub("", (model or "").strip()).strip()
    return stripped or "unknown"


def _model_expr(prefix: str = "") -> str:
    """SQL 里同一个口径的写法，供 GROUP BY 用。

    读侧必须在 SQL 里归一，不能取回来在 Python 里合并：``turns`` 是
    ``COUNT(DISTINCT turn_group)``，同一轮跨两种写法各有一次计数，Python 侧相加会
    **多算轮次**。

    ``TRIM`` 与 :func:`normalize_model_id` 的 strip 对齐——正则允许后缀后带空白，
    不 trim 会让 ``"foo[1m] "`` 这类脏值和 ``"foo"`` 分到两组。``prefix`` 给带表别名
    的查询（``t.model`` 那种）。反斜杠写四层是因为它要先后穿过 Python 字面量与 MySQL
    字符串字面量两道解析，最后才是正则里的 ``\\[``。
    """
    return (
        "COALESCE(NULLIF(TRIM(REGEXP_REPLACE("
        + prefix
        + "model, '\\\\[[^]]*\\\\]$', '')), ''), 'unknown')"
    )


_MODEL = _model_expr()
_WITH_USAGE = (
    "COUNT(DISTINCT CASE WHEN input_tokens IS NOT NULL OR output_tokens IS NOT NULL "
    "OR total_cost_usd IS NOT NULL THEN COALESCE(turn_group, id) END) AS turns_with_usage"
)

_TOKEN_SUM_DESC = (
    " ORDER BY (COALESCE(SUM({p}input_tokens),0) + COALESCE(SUM({p}output_tokens),0) "
    "+ COALESCE(SUM({p}cache_read_tokens),0) + COALESCE(SUM({p}cache_creation_tokens),0)) DESC"
)

#: 一个账号的窗口总计。
_SQL_OP_TOTALS = (
    "SELECT " + _SUMS + _TURNS + ", " + _SESSIONS + ", " + _WITH_USAGE
    + " FROM turns WHERE operator_id = :op AND created_at >= :since"
)

#: 一个账号按时间桶的序列；``{bucket}`` 是天或小时，``{window}`` 可加上界。
_SQL_OP_BUCKET = (
    "SELECT {bucket} AS day, " + _SUMS + _TURNS + ", " + _SESSIONS
    + " FROM turns WHERE operator_id = :op AND created_at >= :since{window}{user_only}"
    " GROUP BY {bucket} ORDER BY day"
)

#: 同上，再切一维模型。
_SQL_OP_BUCKET_MODEL = (
    "SELECT {bucket} AS day, " + _MODEL + " AS model, " + _SUMS + _TURNS
    + " FROM turns WHERE operator_id = :op AND created_at >= :since{window}{user_only}"
    " GROUP BY {bucket}, " + _MODEL + " ORDER BY day, model"
)

#: 一个账号按 (engine, model) 的窗口聚合。管理端口径，不做来源过滤。
_SQL_OP_MODELS = (
    "SELECT engine, " + _MODEL + " AS model, " + _SUMS + _TURNS
    + " FROM turns WHERE operator_id = :op AND created_at >= :since"
    " GROUP BY engine, " + _MODEL + _TOKEN_SUM_DESC.format(p="")
)

#: 额度判定的口径：输入+输出+缓存读+缓存写，NULL 当 0。
_SQL_TOKEN_TOTAL = (
    "COALESCE(SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0) + "
    "COALESCE(cache_read_tokens,0) + COALESCE(cache_creation_tokens,0)),0) AS total"
)

_SQL_OP_RECENT = (
    "SELECT id, session_id, status, created_at, finished_at, input_tokens, output_tokens, "
    "cache_read_tokens, cache_creation_tokens, total_cost_usd, model "
    "FROM turns WHERE operator_id = :op ORDER BY created_at DESC LIMIT :limit"
)

#: 这里**不**查 COUNT(DISTINCT operator_id)：账号数由下面按人×天分桶的结果
#: 直接 len() 出来，值一样，但省掉一次全表去重（36 万条 turns 上约 250ms）。
#: 控制面那侧本来也是这么算的，它会用自己的 len(operator_map) 覆盖掉节点回的值。
_SQL_ALL_TOTALS = (
    "SELECT " + _SUMS + _TURNS + ", " + _SESSIONS + ", " + _WITH_USAGE
    + " FROM turns WHERE created_at >= :since AND created_at < :until"
)

_SQL_ALL_BUCKET = (
    "SELECT {bucket} AS day, " + _SUMS + _TURNS + ", " + _SESSIONS
    + " FROM turns t WHERE t.created_at >= :since AND t.created_at < :until"
    " GROUP BY {bucket} ORDER BY day"
)

_SQL_ALL_MODELS = (
    "SELECT t.engine AS engine, " + _model_expr("t.") + " AS model, "
    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
    "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
    "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, " + _TURNS
    + " FROM turns t WHERE t.created_at >= :since AND t.created_at < :until "
    "GROUP BY t.engine, " + _model_expr("t.")
    + _TOKEN_SUM_DESC.format(p="t.")
)

_SQL_ALL_OP_BUCKET = (
    "SELECT COALESCE(o.name, CONCAT('op#', t.operator_id)) AS operator, t.operator_id, "
    "{bucket} AS day, "
    "COALESCE(SUM(t.input_tokens),0) AS input_tokens, "
    "COALESCE(SUM(t.output_tokens),0) AS output_tokens, "
    "COALESCE(SUM(t.cache_read_tokens),0) AS cache_read_tokens, "
    "COALESCE(SUM(t.cache_creation_tokens),0) AS cache_creation_tokens, "
    "COALESCE(SUM(t.total_cost_usd),0) AS total_cost_usd, "
    "COUNT(DISTINCT COALESCE(t.turn_group, t.id)) AS turns "
    "FROM turns t LEFT JOIN operators o ON o.id = t.operator_id "
    "WHERE t.created_at >= :since AND t.created_at < :until "
    "GROUP BY t.operator_id, {bucket} ORDER BY operator, day"
)


def _rows(s: SASession, sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
    return [dict(r) for r in s.execute(text(sql), params).mappings().all()]


def _row1(s: SASession, sql: str, params: dict[str, Any]) -> dict[str, Any]:
    return dict(s.execute(text(sql), params).mappings().first() or {})


def _bucket_tokens(row: dict[str, Any] | None = None) -> dict[str, int]:
    src = row or {}
    return {
        "input_tokens": _as_int(src.get("input_tokens")),
        "output_tokens": _as_int(src.get("output_tokens")),
        "cache_read_tokens": _as_int(src.get("cache_read_tokens")),
        "cache_creation_tokens": _as_int(src.get("cache_creation_tokens")),
        "total_tokens": _token_total(src),
    }


def _fill_series(keys: list[str], rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按 ``keys`` 的顺序出序列，没有数据的桶补 0——图表要稳定的横轴。"""
    by_key = {r["day"]: r for r in rows if r.get("day")}
    out: list[dict[str, Any]] = []
    for key in keys:
        row = by_key.get(key) or {}
        out.append(
            {
                "day": key,
                **_bucket_tokens(row),
                "total_cost_usd": float(row.get("total_cost_usd") or 0),
                "turns": _as_int(row.get("turns")),
                "sessions": _as_int(row.get("sessions")),
            }
        )
    return out


def _day_keys(end: date, days: int) -> list[str]:
    return [(end - timedelta(days=i)).isoformat() for i in range(days - 1, -1, -1)]


def _hour_keys(day: str) -> list[str]:
    return [f"{day} {h:02d}" for h in range(24)]


def _model_entry(head: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    """一条 (维度, 模型) 聚合行。``head`` 是前置维度：engine 或 day。"""
    return {
        **head,
        "model": str(row.get("model") or "unknown"),
        **_bucket_tokens(row),
        "total_cost_usd": float(row.get("total_cost_usd") or 0),
        "turns": _as_int(row.get("turns")),
    }


def _totals_block(totals: dict[str, Any]) -> dict[str, Any]:
    tin = _as_int(totals.get("input_tokens"))
    tout = _as_int(totals.get("output_tokens"))
    tread = _as_int(totals.get("cache_read_tokens"))
    tcreate = _as_int(totals.get("cache_creation_tokens"))
    out: dict[str, Any] = {
        "input_tokens": tin,
        "output_tokens": tout,
        "total_tokens": _token_total(
            input_tokens=tin,
            output_tokens=tout,
            cache_read_tokens=tread,
            cache_creation_tokens=tcreate,
        ),
        "cache_read_tokens": tread,
        "cache_creation_tokens": tcreate,
        "total_cost_usd": float(totals.get("total_cost_usd") or 0),
        "turns": _as_int(totals.get("turns")),
        "turns_with_usage": _as_int(totals.get("turns_with_usage")),
        "sessions": _as_int(totals.get("sessions")),
    }
    return out


class UsageMixin:
    def record_usage(
        self,
        operator: Operator,
        *,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        total_cost_usd: float | None = None,
        model: str | None = None,
        session_id: str | None = None,
        source: str = USER_TURN_SOURCE,
        desktop_session_id: str | None = None,
        resume_id: str | None = None,
        turn_group: str | None = None,
        engine: str = DEFAULT_ENGINE,
    ) -> dict[str, Any]:
        """Record one product turn's model usage for an operator (cc-mgr path).

        Creates a lightweight turns row so admin aggregation keeps working without
        coupling product chat to RPC turn execution.

        When a real Claude ``resume_id`` (SDK session uuid) is provided, persist it on
        the bound AWB session so admin can show the true Claude session.

        模型 id 落库前先剥掉网关路由后缀（见 :func:`normalize_model_id`）——客户端上报
        的是 wire 串，同一模型带不带 `[1m]` 会并存。读侧同样归一，所以这里只负责让新
        行不再制造新的两种写法；老行不用回填。
        """
        from awb_common.resume_id import normalize_claude_resume_id, normalize_codex_resume_id

        model = normalize_model_id(model) if (model or "").strip() else None

        normalize_resume = (
            normalize_codex_resume_id if engine == "codex" else normalize_claude_resume_id
        )

        # Prefer binding to an existing AWB session when provided; else create a
        # synthetic workspace/session bucket for usage-only accounting.
        ws_list = self.list_workspaces(operator)
        if not ws_list:
            ws = self.create_workspace(operator, "default")
        else:
            ws = ws_list[0]

        sess_id = (session_id or "").strip() or None
        if sess_id:
            sess = self.get_session(operator, sess_id)
            if not sess:
                sess_id = None

        # Prefer the durable desktop→AWB session (title = desktop id) over the
        # synthetic usage: bucket when desktop_session_id is known.
        if not sess_id and desktop_session_id:
            bound = self.find_session_by_desktop_id(operator, desktop_session_id)
            if bound:
                sess_id = bound["id"]

        if not sess_id:
            title = f"usage:{desktop_session_id[:48]}" if desktop_session_id else "usage"
            # 按标题复用记账会话。辅助调用不带会话号，不复用就每次上报新建一条空会话，
            # 把 sessions 表和管理端会话列表撑满。
            for s in self.list_sessions(operator):
                if str(s.get("title") or "") == title:
                    sess_id = s["id"]
                    break
            if not sess_id:
                sess = self.create_session(operator, ws, title=title, engine=engine)
                sess_id = sess["id"]

        session_resume = normalize_resume(resume_id)
        if session_resume and sess_id:
            # 让 admin / compact 与该会话真实的 transcript 对齐。
            prev = None
            bound = self.get_session(operator, sess_id)
            if bound:
                prev = normalize_resume(bound.get("resume_id"))
            if prev != session_resume:
                self.update_session(sess_id, resume_id=session_resume)

        tid = new_id("turn_")
        now = _now()
        note = usage_note(source, desktop_session_id, session_resume, engine)
        with self._session() as s:
            s.add(
                TurnRow(
                    id=tid,
                    session_id=sess_id,
                    operator_id=operator.id,
                    status="done",
                    note=note,
                    created_at=now,
                    finished_at=now,
                    input_tokens=int(input_tokens or 0),
                    output_tokens=int(output_tokens or 0),
                    cache_read_tokens=int(cache_read_tokens or 0),
                    cache_creation_tokens=int(cache_creation_tokens or 0),
                    total_cost_usd=float(total_cost_usd) if total_cost_usd is not None else None,
                    model=(model or None),
                    turn_group=(turn_group or None),
                    engine=engine,
                )
            )
        return {
            "turn_id": tid,
            "session_id": sess_id,
            "operator": operator.name,
            "input_tokens": int(input_tokens or 0),
            "output_tokens": int(output_tokens or 0),
            "total_cost_usd": float(total_cost_usd) if total_cost_usd is not None else None,
            "model": model,
            "resume_id": session_resume,
            "engine": engine,
            "created_at": now,
        }

    def token_usage_since(self, operator_id: str, since_iso: str) -> int:
        """某账号从 ``since_iso`` 起处理的 token 总数（输入+输出+缓存读+缓存写）。

        额度判定走这条：走 (operator_id, created_at) 索引，一次聚合。只算用户自己的
        对话——平台内部的辅助调用（起标题、任务摘要之类）不该啃用户额度。
        """
        sql = (
            "SELECT " + _SQL_TOKEN_TOTAL + " FROM turns WHERE operator_id = :operator_id "
            "AND created_at >= :since" + _USER_TURNS_ONLY
        )
        with self._session() as s:
            total = s.execute(
                text(sql), {"operator_id": operator_id, "since": since_iso}
            ).scalar()
        return _as_int(total)

    def token_usage_since_all(self, since_iso: str) -> dict[str, int]:
        """全账号从 ``since_iso`` 起的 token 总数，口径同 ``token_usage_since``。

        管理端额度总表用：一次 GROUP BY 顶掉逐账号查询。没有用量的账号不在返回里。
        """
        sql = (
            "SELECT operator_id, " + _SQL_TOKEN_TOTAL + " FROM turns WHERE created_at >= :since"
            + _USER_TURNS_ONLY
            + " GROUP BY operator_id"
        )
        with self._session() as s:
            rows = _rows(s, sql, {"since": since_iso})
        return {str(row["operator_id"]): _as_int(row["total"]) for row in rows}

    def operator_usage(
        self,
        operator_name: str,
        *,
        days: int = 30,
        recent_limit: int = 20,
        slim: bool = False,
    ) -> dict[str, Any] | None:
        """Per-operator model token usage: totals + daily series + recent turns.

        ``slim`` 是桌面用量页的口径：它只渲染日/小时两组序列，totals、models、
        recent_turns 一个都不读，按天×模型也只看最近 30 天。带上它就跳过那三条
        扫满 ``days`` 的聚合，按天×模型也收窄——管理端仍走默认的全量口径。

        ``slim`` 同时把平台内部的辅助调用整个排除：用户在用量页只该看见自己的对话，
        不该在饼图里撞见一个自己从没选过的辅助模型。管理端的全量口径照旧带上它们，
        排查成本要靠那份数。
        """
        op = self.get_operator_by_name(operator_name)
        if not op:
            return None
        days = max(1, min(int(days), 280))
        recent_limit = max(1, min(int(recent_limit), 100))
        since = _days_ago_iso(days)
        by_model_since = _days_ago_iso(min(days, 30)) if slim else since
        user_only = _USER_TURNS_ONLY if slim else ""
        # 「当天」档要 24 根小时柱：created_at 是 ISO 串，把 T 归一成空格好和零填充对齐
        today = datetime.now(_TZ).date()
        today_iso = today.isoformat()
        tomorrow_iso = (today + timedelta(days=1)).isoformat()
        day_fmt = {"bucket": "LEFT(created_at, 10)", "window": "", "user_only": user_only}
        hour_fmt = {
            "bucket": "REPLACE(LEFT(created_at, 13), 'T', ' ')",
            "window": " AND created_at < :until",
            "user_only": user_only,
        }
        day_window = {"op": op.id, "since": since}
        model_window = {"op": op.id, "since": by_model_since}
        hour_window = {"op": op.id, "since": today_iso, "until": tomorrow_iso}
        with self._session() as s:
            totals: dict[str, Any] = {} if slim else _row1(s, _SQL_OP_TOTALS, day_window)
            daily_rows = _rows(s, _SQL_OP_BUCKET.format(**day_fmt), day_window)
            daily_model_rows = _rows(s, _SQL_OP_BUCKET_MODEL.format(**day_fmt), model_window)
            hourly_rows = _rows(s, _SQL_OP_BUCKET.format(**hour_fmt), hour_window)
            hourly_model_rows = _rows(s, _SQL_OP_BUCKET_MODEL.format(**hour_fmt), hour_window)
            model_rows: list[dict[str, Any]] = []
            recent: list[dict[str, Any]] = []
            if not slim:
                model_rows = _rows(s, _SQL_OP_MODELS, day_window)
                recent = _rows(s, _SQL_OP_RECENT, {"op": op.id, "limit": recent_limit})

        payload: dict[str, Any] = {
            "operator": op.name,
            "days": days,
            "since": since,
            "daily": _fill_series(_day_keys(today, days), daily_rows),
            "daily_by_model": [
                _model_entry({"day": str(r.get("day") or "")}, r)
                for r in daily_model_rows
                if r.get("day")
            ],
            "hourly": _fill_series(_hour_keys(today_iso), hourly_rows),
            "hourly_by_model": [
                _model_entry({"day": str(r.get("day") or "")}, r)
                for r in hourly_model_rows
                if r.get("day")
            ],
        }
        if slim:
            return payload
        payload.update(
            {
                "totals": _totals_block(totals),
                "models": [_model_entry({"engine": str(r["engine"])}, r) for r in model_rows],
                "recent_turns": recent,
            }
        )
        return payload

    def usage_overview(
        self,
        *,
        days: int = 30,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, Any]:
        """Global token usage across all operators: totals + daily + models + per-operator.

        Filter by calendar-day window. Pass ``start_date``/``end_date`` as
        ``YYYY-MM-DD`` (both inclusive); without them, fall back to the last
        ``days`` days. Daily series is zero-filled for the whole window.
        """
        today = datetime.now(_TZ).date()

        def _parse_day(v: str | None, *, default: date) -> date:
            if v:
                try:
                    return date.fromisoformat(str(v).strip())
                except ValueError:
                    raise ValueError(f"invalid date {v!r}, expected YYYY-MM-DD")
            return default

        start: date
        end: date
        if start_date or end_date:
            start = _parse_day(start_date, default=date(2020, 1, 1))
            end = _parse_day(end_date, default=today)
            if start > end:
                raise ValueError("start_date must not be after end_date")
            days = max(1, (end - start).days + 1)
        else:
            days = max(1, min(int(days), 280))
            end = today
            start = end - timedelta(days=days - 1)

        since = start.isoformat()
        until = (end + timedelta(days=1)).isoformat()
        # 单日区间按小时聚合（24 根柱），多日区间按天聚合
        hourly = start == end
        # created_at 存的是 ISO 串（"2026-08-28T10:23:45"），小时桶要把 T 归一成空格，
        # 否则和下面零填充的 "YYYY-MM-DD HH" 对不上，单日趋势会整排是 0。
        bucket = (
            "REPLACE(LEFT(t.created_at, 13), 'T', ' ')" if hourly else "LEFT(t.created_at, 10)"
        )
        window = {"since": since, "until": until}
        with self._session() as s:
            totals = _row1(s, _SQL_ALL_TOTALS, window)
            daily_rows = _rows(s, _SQL_ALL_BUCKET.format(bucket=bucket), window)
            model_rows = _rows(s, _SQL_ALL_MODELS, window)
            op_day_rows = _rows(s, _SQL_ALL_OP_BUCKET.format(bucket=bucket), window)

        # global daily series with zero-filled buckets (hours for single-day range)
        keys = _hour_keys(end.isoformat()) if hourly else _day_keys(end, days)
        daily = _fill_series(keys, daily_rows)

        # per-operator: aggregate over days + per-day series for mini trends
        op_map: dict[str, dict[str, Any]] = {}
        for r in op_day_rows:
            name = str(r.get("operator") or "unknown")
            if name not in op_map:
                op_map[name] = {
                    "operator": name,
                    "input_tokens": 0,
                    "output_tokens": 0,
                    "cache_read_tokens": 0,
                    "cache_creation_tokens": 0,
                    "total_tokens": 0,
                    "total_cost_usd": 0.0,
                    "turns": 0,
                    "daily": [],
                }
            entry = op_map[name]
            buckets = _bucket_tokens(r)
            entry["input_tokens"] += buckets["input_tokens"]
            entry["output_tokens"] += buckets["output_tokens"]
            entry["cache_read_tokens"] += buckets["cache_read_tokens"]
            entry["cache_creation_tokens"] += buckets["cache_creation_tokens"]
            entry["total_tokens"] += buckets["total_tokens"]
            entry["total_cost_usd"] += float(r.get("total_cost_usd") or 0)
            entry["turns"] += _as_int(r.get("turns"))
            entry["daily"].append(
                {
                    "day": str(r.get("day") or ""),
                    "total_tokens": buckets["total_tokens"],
                    "total_cost_usd": float(r.get("total_cost_usd") or 0),
                }
            )
        per_operator = sorted(
            op_map.values(), key=lambda e: e["total_tokens"], reverse=True
        )

        return {
            "days": days,
            "since": since,
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
            "granularity": "hour" if hourly else "day",
            "totals": {**_totals_block(totals), "operators": len(op_map)},
            "daily": daily,
            # 按 (engine, model) 出：管理端要能说清「这笔钱烧在哪个引擎上」。模型 id
            # 不跨引擎，所以多这一维不会把同一个模型拆成两条。
            "models": [_model_entry({"engine": str(r["engine"])}, r) for r in model_rows],
            "per_operator": per_operator,
        }
