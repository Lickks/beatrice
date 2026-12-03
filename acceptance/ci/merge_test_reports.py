#!/usr/bin/env python3
"""Merge test reports that use the same embedded reportData template."""

import argparse
import base64
from hashlib import sha256
from html import escape
from io import BytesIO
import json
from pathlib import Path
import re

DATA = re.compile(r'(<script\b(?=[^>]*\bid=["\']reportData["\'])[^>]*>)(.*?)(</script\s*>)', re.S | re.I)
TITLE = re.compile(r'(<title\b[^>]*>).*?(</title\s*>)', re.S | re.I)


def read_report(path):
    source = path.read_text(encoding="utf-8-sig")
    matches = list(DATA.finditer(source))
    if len(matches) != 1:
        raise ValueError(f"{path.name} 应有且仅有一段 reportData")
    report = json.loads(matches[0][2])
    required = {"title", "task_id", "run_id", "environment", "cases", "media"}
    if not isinstance(report, dict) or not required <= report.keys():
        raise ValueError(f"{path.name} 缺少测试报告数据")
    if not isinstance(report["cases"], list) or not isinstance(report["media"], dict):
        raise ValueError(f"{path.name} 的用例或媒体格式不正确")
    return source, report


def template_signature(source):
    source = DATA.sub(r"\1\3", source)
    return TITLE.sub(r"\1\2", source)


def compact_image(asset, image_module):
    if asset.get("type") not in {"image/png", "image/jpeg"}:
        return asset
    header, separator, data = asset["url"].partition(",")
    if not separator or header != f"data:{asset['type']};base64":
        return asset
    original = base64.b64decode(data, validate=True)
    with image_module.open(BytesIO(original)) as image:
        output = BytesIO()
        image.save(output, format="WEBP", quality=78, method=3)
    encoded = output.getvalue()
    if len(encoded) >= len(original):
        return asset
    return {
        **asset,
        "name": Path(asset["name"]).with_suffix(".webp").name,
        "type": "image/webp",
        "url": "data:image/webp;base64," + base64.b64encode(encoded).decode("ascii"),
        "bytes": len(encoded),
        "sha256": sha256(encoded).hexdigest(),
    }


def merge(paths, summary, image_module=None):
    template, first = read_report(paths[0])
    signature = template_signature(template)
    title = f"{first['task_id']} 最终测试报告"
    environment = [["最终结论", summary]] if summary else []
    environment.append(["原报告份数", str(len(paths))])
    if image_module:
        environment.append(["截图说明", "合并稿内嵌截图使用 WebP 压缩，原图见各轮原始报告。"])
    cases, media, ids = [], {}, set()
    for index, path in enumerate(paths, 1):
        source, report = read_report(path) if index > 1 else (template, first)
        if report["task_id"] != first["task_id"]:
            raise ValueError(f"{path.name} 属于其他任务")
        if template_signature(source) != signature:
            raise ValueError(f"{path.name} 使用了不同的原始 HTML 模板")
        round_id = f"R{index:02d}"
        environment.append([round_id + " · 原报告", f"{path.name} | {report['title']} | {report['run_id']}"])
        environment.extend([f"{round_id} · {label}", value] for label, value in report["environment"])
        keys = {key: f"{round_id}/{key}" for key in report["media"]}
        for key, asset in report["media"].items():
            media[keys[key]] = compact_image(asset, image_module) if image_module else asset
        for case in report["cases"]:
            case["id"] = f"{case['id']} · {round_id}"
            if case["id"] in ids:
                raise ValueError(f"{path.name} 含重复用例编号 {case['id']}")
            ids.add(case["id"])
            scenario = case.get("scenario")
            case["scenario"] = f"{round_id} · {report['title']}" + (f" · {scenario}" if scenario else "")
            for step in case["steps"]:
                for shot in step["screenshots"]:
                    shot["file"] = keys[shot["file"]]
            if case.get("video"):
                case["video"]["file"] = keys[case["video"]["file"]]
            cases.append(case)
    merged = {
        **first,
        "title": title + (f" · {summary}" if summary else ""),
        "run_id": f"{len(paths)} 份原始报告",
        "environment": environment,
        "cases": cases,
        "media": media,
    }
    # A label with '</script>' remains JSON data inside the original document.
    payload = json.dumps(merged, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    source = DATA.sub(lambda match: match[1] + payload + match[3], template)
    return TITLE.sub(lambda match: match[1] + escape(title) + match[2], source), len(cases), len(media)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reports", nargs="+", type=Path, help="按轮次从早到晚传入原始 HTML")
    parser.add_argument("-o", "--output", required=True, type=Path)
    parser.add_argument("--summary", help="显示在原版报告标题栏和环境页的最终结论")
    parser.add_argument("--compact", action="store_true", help="用 WebP 压缩内嵌图片，需 Pillow")
    parser.add_argument("--limit-mib", type=float, help="验证输出小于等于指定 MiB")
    args = parser.parse_args()
    try:
        if args.output.resolve() in {path.resolve() for path in args.reports}:
            raise ValueError("输出路径不能覆盖任何原始报告")
        image_module = None
        if args.compact:
            from PIL import Image
            image_module = Image
        document, cases, assets = merge(args.reports, args.summary, image_module)
        data = document.encode("utf-8")
        if args.limit_mib is not None and not 0 < len(data) <= args.limit_mib * 1024**2:
            raise ValueError(f"合并后 {len(data) / 1024**2:.2f} MiB，超过指定限额")
        args.output.write_bytes(data)
        print(f"{args.output} · {len(args.reports)} 份报告 · {cases} 条用例记录 · {assets} 项媒体 · {len(data) / 1024**2:.2f} MiB")
    except (OSError, ImportError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"报告合并失败：{error}\n")


if __name__ == "__main__":
    main()
