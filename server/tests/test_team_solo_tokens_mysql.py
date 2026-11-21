from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from awb_common.db import make_engine
from awb_cp.control_store import ControlStore
from awb_cp.models import User
from awb_cp.team import models as tm
from awb_cp.team.core import sha256_hex
from awb_cp.team.solo_tokens import issue_token
from test_mysql_util import mysql_from_env, unique_db_name


def test_concurrent_solo_sessions_can_rotate_their_tokens() -> None:
    engine = make_engine(mysql_from_env())
    store = ControlStore(engine=engine)
    users = [store.create_user(username=unique_db_name("acc"), password="example")["id"] for _ in range(2)]
    # 同一用户的不同会话、同一会话重签、不同用户首次签发三种情形同时出现。
    callers = [(user, name) for user in users for name in ("one", "one", "two")]
    gate = Barrier(len(callers), timeout=30)

    def rotate(caller, turn):
        user, name = caller
        with Session(engine) as session, session.begin():
            if turn == 0:
                session.connection(execution_options={"isolation_level": "READ COMMITTED"})
            session.scalar(select(User.id).where(User.id == user))  # 重签前已建立 RR 读视图
            gate.wait()
            return sha256_hex(issue_token(session, user, name))

    try:
        with ThreadPoolExecutor(max_workers=len(callers)) as pool:
            for turn in range(8):
                results = list(pool.map(rotate, callers, [turn] * len(callers)))
        with Session(engine) as session:
            tokens = tm.TeamSoloToken
            rows = session.execute(select(tokens.user_id, tokens.session_id, tokens.token_hash)
                                   .where(tokens.user_id.in_(users))).all()
            assert {(user, name) for user, name, _ in rows} == set(callers)
            assert len(rows) == len(set(callers))
            for user, name, token_hash in rows:
                assert token_hash in {result for caller, result in zip(callers, results) if caller == (user, name)}
    finally:
        with Session(engine) as session, session.begin():
            session.execute(delete(tm.TeamSoloToken).where(tm.TeamSoloToken.user_id.in_(users)))
            session.execute(delete(User).where(User.id.in_(users)))
        engine.dispose()
