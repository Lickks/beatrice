#!/usr/bin/env python3
"""Merge test reports that use the same embedded reportData template."""

import argparse
import base64
from hashlib import sha256
import mimetypes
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


def render_recordings(template):
    replacements = {
        '...(item.video ? [item.video.file] : [])': '...item.recordings.map(video => video.file)',
        'renderVideo(item.video)': 'item.recordings.map(renderVideo).join("")',
    }
    for before, after in replacements.items():
        if template.count(before) != 1:
            raise ValueError("原模板缺少支持的录屏渲染入口")
        template = template.replace(before, after, 1)
    return template


def local_recording(path):
    media_type = mimetypes.guess_type(path.name)[0]
    if media_type not in {"video/webm", "video/mp4"}:
        raise ValueError(f"{path.name} 须为 WebM 或 MP4")
    raw = path.read_bytes()
    if ((media_type == "video/webm" and not raw.startswith(bytes.fromhex("1a45dfa3")))
            or (media_type == "video/mp4" and raw[4:8] != b"ftyp")):
        raise ValueError(f"{path.name} 内容与录屏格式不符")
    return {
        "name": path.name,
        "type": media_type,
        "url": f"data:{media_type};base64," + base64.b64encode(raw).decode("ascii"),
        "bytes": len(raw),
        "sha256": sha256(raw).hexdigest(),
    }


def merge(paths, manifest_path, summary, image_module=None):
    template, first = read_report(paths[0])
    signature = template_signature(template)
    sources = {}
    for path in paths:
        source, report = read_report(path) if path != paths[0] else (template, first)
        if report["task_id"] != first["task_id"]:
            raise ValueError(f"{path.name} 属于其他任务")
        if template_signature(source) != signature:
            raise ValueError(f"{path.name} 使用了不同的原始 HTML 模板")
        if path.name in sources:
            raise ValueError(f"原始报告文件名重复：{path.name}")
        source_cases = {case["id"]: case for case in report["cases"]}
        if len(source_cases) != len(report["cases"]):
            raise ValueError(f"{path.name} 含重复用例编号")
        sources[path.name] = (report, source_cases)

    title = f"{first['task_id']} 最终测试报告"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not manifest["cases"]:
        raise ValueError("最终通过用例清单不能为空")
    media, cases, ids, used_sources = {}, [], set(), set()
    for final in manifest["cases"]:
        case_id = final["id"]
        if case_id in ids:
            raise ValueError(f"最终用例编号重复：{case_id}")
        ids.add(case_id)
        steps, recordings = [], []
        for selection in final["evidence"]:
            name = selection["report"]
            original, originals = sources[name]
            case = originals[selection["case"]]
            used_sources.add(name)
            selected = selection["steps"]
            if (case["status"] not in {"pass", "partial"} or
                    not isinstance(selected, list) or len(set(selected)) != len(selected) or
                    any(type(n) is not int or not 1 <= n <= len(case["steps"]) for n in selected)):
                raise ValueError(f"{name} 的 {case['id']} 含不可采纳的步骤选择")
            for n in selected:
                step = case["steps"][n - 1]
                shots = []
                for shot in step["screenshots"]:
                    key = f"{name}/{shot['file']}"
                    if key not in media:
                        asset = original["media"][shot["file"]]
                        media[key] = compact_image(asset, image_module) if image_module else asset
                    shots.append({**shot, "file": key})
                steps.append({**step, "screenshots": shots})

            if selection.get("include_original_recording"):
                if not case.get("video"):
                    raise ValueError(f"{name} 的 {case['id']} 无内嵌录屏")
                video = case["video"]
                key = f"{name}/{video['file']}"
                media[key] = original["media"][video["file"]]
                recordings.append({**video, "file": key})
            for filename in selection.get("recordings", []):
                path = (manifest_path.parent / filename).resolve()
                key = f"{name}/recording/{len(media)}/{path.name}"
                media[key] = local_recording(path)
                recordings.append({"file": key, "caption": path.stem})

        if not any(step["screenshots"] for step in steps) or not recordings:
            raise ValueError(f"{case_id} 缺最终通过截图或录屏")
        cases.append({
            "id": case_id, "title": final["title"], "summary": final["summary"],
            "status": "pass", "steps": steps, "recordings": recordings, "terminal": [],
        })

    environment = [["最终结论", summary]] if summary else []
    for name, (report, _) in sources.items():
        if name in used_sources:
            environment.append(["取证来源", f"{name} | {report['title']} | {report['run_id']}"])
            environment.extend([f"{report['title']} · {label}", value] for label, value in report["environment"])
    if image_module:
        environment.append(["截图说明", "合并稿内嵌截图使用 WebP 压缩，原图见各轮原始报告。"])
    merged = {
        "task_id": first["task_id"], "title": title + (f" · {summary}" if summary else ""),
        "run_id": f"{len(used_sources)} 份通过证据来源", "environment": environment,
        "cases": cases, "media": media,
    }
    # A label with '</script>' remains JSON data inside the original document.
    payload = json.dumps(merged, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    template = render_recordings(template)
    source = DATA.sub(lambda match: match[1] + payload + match[3], template)
    return TITLE.sub(lambda match: match[1] + escape(title) + match[2], source), merged


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reports", nargs="+", type=Path, help="按轮次从早到晚传入原始 HTML")
    parser.add_argument("-o", "--output", required=True, type=Path)
    parser.add_argument("--manifest", required=True, type=Path, help="最终通过用例与证据选择 JSON")
    parser.add_argument("--summary", help="显示在原版报告标题栏和环境页的最终结论")
    parser.add_argument("--compact", action="store_true", help="用 WebP 压缩内嵌图片，需 Pillow")
    parser.add_argument("--limit-mib", type=float, help="验证输出小于等于指定 MiB")
    args = parser.parse_args()
    try:
        if args.output.resolve() in {path.resolve() for path in [*args.reports, args.manifest]}:
            raise ValueError("输出路径不能覆盖任何原始报告")
        image_module = None
        if args.compact:
            from PIL import Image
            image_module = Image
        document, report = merge(args.reports, args.manifest, args.summary, image_module)
        data = document.encode("utf-8")
        if args.limit_mib is not None and not 0 < len(data) <= args.limit_mib * 1024**2:
            raise ValueError(f"合并后 {len(data) / 1024**2:.2f} MiB，超过指定限额")
        args.output.write_bytes(data)
        recordings = sum(len(case["recordings"]) for case in report["cases"])
        print(f"{args.output} · {len(report['cases'])} 条通过用例 · {recordings} 段录屏 · {len(data) / 1024**2:.2f} MiB")
    except (OSError, ImportError, KeyError, TypeError, ValueError) as error:
        parser.exit(1, f"报告合并失败：{error}\n")


if __name__ == "__main__":
    main()
