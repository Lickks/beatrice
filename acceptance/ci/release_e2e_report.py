"""Combine the candidate's lab and desktop JUnit reports into a release verdict."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from check_cases import ID, rows


def read_report(path, suite):
    for node in ET.parse(path).iter("testcase"):
        name = node.get("name", "")
        case_id = node.find("./properties/property[@name='case_id']")
        desktop_id = re.match(rf"({ID})\s", name) if suite == "linux" else None
        code = case_id.get("value") if case_id is not None else desktop_id[1] if desktop_id else None
        if node.find("failure") is not None or node.find("error") is not None:
            status = "failed"
        elif node.find("skipped") is not None:
            status = "not_run"
        else:
            status = "passed"
        group = "web" if node.get("classname", "").split(".")[-1].startswith("test_web_") else suite
        result = dict(id=code, name=name, suite=group, status=status, report=path.name)
        skipped = node.find("skipped")
        if (os.environ.get("BEATRICE_RELEASE_SKIP_CODEX_SUBSCRIPTION") == "1"
                and group == "lab"
                and node.get("classname", "").split(".")[-1] == "test_codex_subscription"
                and skipped is not None
                and skipped.get("message") == "release: Codex subscription not tested"):
            result["status"] = "approved_skip"
            result["reason"] = "Codex 订阅验证按本次发版要求跳过"
        yield result


def summarize(output, sha, stages, require_windows):
    tests = []
    errors = []
    groups = [
        ("lab", [output / "lab.xml"]),
        ("linux", sorted((output / "desktop").glob("*.xml"))),
    ]
    for suite, reports in groups:
        for path in reports:
            try:
                tests.extend(read_report(path, suite))
            except (ET.ParseError, OSError) as exc:
                errors.append(f"{path.name}: {exc}")

    listed = rows()
    windows = {code for code, body, _, desktop in listed if desktop and "[Windows 原生]" in body}
    tests = [test for test in tests if test["id"] not in windows]
    seen = {(test["suite"], test["id"]) for test in tests}
    for code, body, _, desktop in listed:
        if desktop:
            suite = "windows" if code in windows else "linux"
        else:
            suite = "web" if "[网页]" in body else "lab"
        if (suite, code) not in seen:
            tests.append(dict(id=code, name="未收到用例结果", suite=suite, status="not_run", report=None))

    counts = {suite: dict(Counter(test["status"] for test in tests if test["suite"] == suite))
              for suite in ("lab", "web", "linux", "windows")}
    passed = not errors and all(rc == 0 for rc in stages.values()) and all(
        test["status"] in {"passed", "approved_skip"} or (test["suite"] == "windows" and not require_windows)
        for test in tests
    )
    result = dict(candidate_sha=sha, passed=passed, windows_required=require_windows,
                  stages=stages, counts=counts, errors=errors, cases=tests)
    (output / "summary.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for suite, counts_by_status in counts.items():
        print(f"{suite} 通过 {counts_by_status.get('passed', 0)} / "
              f"失败 {counts_by_status.get('failed', 0)} / 未执行 {counts_by_status.get('not_run', 0)} / "
              f"明确跳过 {counts_by_status.get('approved_skip', 0)}")
    print(f"发版端到端{'通过' if passed else '未通过'}，报告：{output / 'summary.json'}")
    return 0 if passed else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("sha")
    parser.add_argument("catalog", type=int)
    parser.add_argument("lab", type=int)
    parser.add_argument("linux", type=int)
    parser.add_argument("restore", type=int)
    parser.add_argument("--require-windows", action="store_true")
    args = parser.parse_args()
    stages = dict(catalog=args.catalog, lab_web=args.lab, linux=args.linux, restore=args.restore)
    sys.exit(summarize(args.output, args.sha, stages, args.require_windows))
