#!/usr/bin/env python3
"""Publish one post to GONKA.BLOG as the restricted Prometheus agent.

Allowed: news, videos. The token is read from ~/.config/gonka-admin/prometheus.token.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.request
from datetime import date
from pathlib import Path

BASE = os.environ.get("GONKA_ADMIN_BASE", "https://admin.gonka.blog").rstrip("/")
TOKEN_FILE = Path.home() / ".config" / "gonka-admin" / "prometheus.token"


def token() -> str:
    raw = os.environ.get("GONKA_ADMIN_TOKEN", "").strip()
    if raw:
        return raw
    try:
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        sys.exit(f"Нет токена: {TOKEN_FILE}")


TOKEN = token()


def request(method: str, path: str, body=None, content_type="application/json", timeout=180):
    data = None
    headers = {"Authorization": f"Bearer {TOKEN}"}
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        else:
            data = body
            headers["Content-Type"] = content_type
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read()
            try:
                return res.status, json.loads(raw.decode("utf-8"))
            except Exception:
                return res.status, raw.decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw)
        except Exception:
            payload = raw
        sys.exit(json.dumps({"ok": False, "status": e.code, "error": payload}, ensure_ascii=False))


def slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower().replace("ё", "e")).strip("-")
    return s[:60] or "post"


def preflight():
    status, data = request("GET", "/api/preflight")
    if status != 200 or not isinstance(data, dict):
        return {"ok": False, "status": status, "error": data}
    return data


def publish_gate(allow_foreign: bool):
    """Проверка перед публикацией: активный релиз, точка отката, чужие черновики."""
    pf = preflight()
    if not pf.get("ok"):
        sys.exit(json.dumps({"ok": False, "stage": "preflight", "error": pf}, ensure_ascii=False))
    foreign = [c for c in pf.get("pendingChanges", []) if not c.get("mine")]
    if foreign and not allow_foreign:
        sys.exit(json.dumps({
            "ok": False,
            "stage": "preflight",
            "error": "есть чужие неопубликованные изменения",
            "foreign": foreign,
            "hint": "публикация выпустит и их. Нужно подтверждение владельца, затем --allow-foreign",
        }, ensure_ascii=False))
    return {
        "currentRelease": pf.get("currentRelease"),
        "rollbackTarget": pf.get("rollbackTarget"),
        "pendingCount": pf.get("pendingCount"),
        "foreignCount": pf.get("foreignCount"),
        "lastPublish": pf.get("lastPublish"),
    }


def add_news(title: str, text: str, url: str, attachment: str, publish: bool, allow_foreign: bool = False):
    summary = publish_gate(allow_foreign) if publish else None
    status, data = request("GET", "/api/data")
    if status != 200:
        sys.exit(json.dumps({"ok": False, "status": status, "error": data}, ensure_ascii=False))
    news = data["data"].get("news")
    if not isinstance(news, dict):
        sys.exit("В ответе нет news")
    etag = data.get("etags", {}).get("news")
    items = news.setdefault("items", [])
    item = {
        "section": "lab",
        "title": title,
        "summary": text,
        "date": date.today().isoformat(),
        "published": True,
    }
    if url:
        if not url.startswith("https://"):
            sys.exit("Ссылка должна начинаться с https://")
        item["url"] = url
    if attachment:
        path = Path(attachment).expanduser()
        if not path.is_file():
            sys.exit(f"Файл не найден: {path}")
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        with path.open("rb") as f:
            up_status, up = request("POST", "/api/news-upload", f.read(), content_type=mime)
        if up_status != 200 or not isinstance(up, dict) or not up.get("path"):
            sys.exit(json.dumps({"ok": False, "status": up_status, "error": up}, ensure_ascii=False))
        item["attachment"] = up["path"]
    items.insert(0, item)
    save_status, saved = request("POST", "/api/save", {
        "file": "news",
        "data": news,
        "ifMatch": etag,
    })
    if save_status != 200:
        sys.exit(json.dumps({"ok": False, "status": save_status, "error": saved}, ensure_ascii=False))
    result = {"ok": True, "section": "news", "title": title, "save": save_status, "attachment": item.get("attachment", "")}
    if summary:
        result["preflight"] = summary
    if publish:
        pub_status, pub = request("POST", "/api/publish", timeout=300)
        result["publish"] = pub_status
        result["publish_result"] = pub
        if pub_status != 200:
            result["ok"] = False
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


def add_video(title: str, text: str, url: str, publish: bool, allow_foreign: bool = False):
    if not url.startswith("https://"):
        sys.exit("Ссылка на видео должна начинаться с https://")
    summary = publish_gate(allow_foreign) if publish else None
    status, data = request("GET", "/api/data")
    if status != 200:
        sys.exit(json.dumps({"ok": False, "status": status, "error": data}, ensure_ascii=False))
    projects = data["data"].get("projects")
    if not isinstance(projects, dict):
        sys.exit("В ответе нет projects")
    etag = data.get("etags", {}).get("projects")
    videos = projects.setdefault("videos", [])
    used = {str(v.get("id", "")) for v in videos}
    base = slug(title)
    vid = base
    n = 2
    while vid in used:
        vid = f"{base}-{n}"
        n += 1
    item = {
        "type": "video",
        "id": vid,
        "title": title,
        "youtubeUrl": url,
        "desc": text,
        "status": "published",
    }
    videos.insert(0, item)
    save_status, saved = request("POST", "/api/save", {
        "file": "projects",
        "data": {"videos": videos},
        "ifMatch": etag,
    })
    if save_status != 200:
        sys.exit(json.dumps({"ok": False, "status": save_status, "error": saved}, ensure_ascii=False))
    result = {"ok": True, "section": "video", "title": title, "id": vid, "save": save_status}
    if summary:
        result["preflight"] = summary
    if publish:
        pub_status, pub = request("POST", "/api/publish", timeout=300)
        result["publish"] = pub_status
        result["publish_result"] = pub
        if pub_status != 200:
            result["ok"] = False
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


def add_batch(section: str, items: list[dict], publish: bool, dry_run: bool, position: str, allow_foreign: bool = False):
    if not isinstance(items, list) or not items:
        sys.exit("Пакет должен быть непустым массивом")
    summary = publish_gate(allow_foreign) if (publish and not dry_run) else None
    status, data = request("GET", "/api/data")
    if status != 200:
        sys.exit(json.dumps({"ok": False, "status": status, "error": data}, ensure_ascii=False))

    if section == "news":
        news = data["data"].get("news")
        if not isinstance(news, dict):
            sys.exit("В ответе нет news")
        etag = data.get("etags", {}).get("news")
        built = []
        for raw in items:
            title = str(raw.get("title", "")).strip()
            text = str(raw.get("text", "")).strip()
            url = str(raw.get("url", "")).strip()
            if not title:
                sys.exit("В пакете нет заголовка у одного из элементов")
            if not text and not url:
                sys.exit(f"Нет текста или ссылки: {title}")
            item = {"section": "lab", "title": title, "summary": text, "date": date.today().isoformat(), "published": True}
            if url:
                if not url.startswith("https://"):
                    sys.exit(f"Ссылка должна начинаться с https://: {url}")
                item["url"] = url
            built.append(item)
        old = news.setdefault("items", [])
        news["items"] = built + old if position == "top" else old + built
        result = {"ok": True, "section": "news", "count": len(built), "items": built}
        if dry_run:
            print(json.dumps(result, ensure_ascii=False))
            return 0
        save_status, saved = request("POST", "/api/save", {"file": "news", "data": news, "ifMatch": etag})
        if save_status != 200:
            sys.exit(json.dumps({"ok": False, "status": save_status, "error": saved}, ensure_ascii=False))
        result["save"] = save_status
    else:
        projects = data["data"].get("projects")
        if not isinstance(projects, dict):
            sys.exit("В ответе нет projects")
        etag = data.get("etags", {}).get("projects")
        videos = projects.setdefault("videos", [])
        used = {str(v.get("id", "")) for v in videos}
        built = []
        for raw in items:
            title = str(raw.get("title", "")).strip()
            text = str(raw.get("text", "")).strip()
            url = str(raw.get("url", "")).strip()
            if not title or not url:
                sys.exit("Для видео нужны title и url")
            if not url.startswith("https://"):
                sys.exit(f"Ссылка на видео должна начинаться с https://: {url}")
            base = slug(title)
            vid = base
            n = 2
            while vid in used:
                vid = f"{base}-{n}"
                n += 1
            used.add(vid)
            built.append({"type": "video", "id": vid, "title": title, "youtubeUrl": url, "desc": text, "status": "published"})
        projects["videos"] = built + videos if position == "top" else videos + built
        result = {"ok": True, "section": "video", "count": len(built), "items": built}
        if dry_run:
            print(json.dumps(result, ensure_ascii=False))
            return 0
        save_status, saved = request("POST", "/api/save", {"file": "projects", "data": {"videos": projects["videos"]}, "ifMatch": etag})
        if save_status != 200:
            sys.exit(json.dumps({"ok": False, "status": save_status, "error": saved}, ensure_ascii=False))
        result["save"] = save_status

    if summary:
        result["preflight"] = summary

    if publish:
        pub_status, pub = request("POST", "/api/publish", timeout=300)
        result["publish"] = pub_status
        result["publish_result"] = pub
        if pub_status != 200:
            result["ok"] = False
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


def main():
    ap = argparse.ArgumentParser(description="Publish one post or a batch to GONKA.BLOG")
    ap.add_argument("--section", choices=["news", "video"], required=False)
    ap.add_argument("--title")
    ap.add_argument("--text", default="")
    ap.add_argument("--url", default="")
    ap.add_argument("--attachment", default="")
    ap.add_argument("--batch-json", help="JSON-файл с массивом {title,text,url}")
    ap.add_argument("--position", choices=["top", "bottom"], default="top")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-publish", action="store_true")
    ap.add_argument("--preflight", action="store_true", help="только показать состояние публикации и выйти")
    ap.add_argument("--allow-foreign", action="store_true", help="публиковать, даже если есть чужие неопубликованные изменения")
    a = ap.parse_args()
    if a.preflight:
        pf = preflight()
        print(json.dumps(pf, ensure_ascii=False))
        return 0 if pf.get("ok") else 1
    if not a.section:
        sys.exit("Нужен --section news|video")
    if a.batch_json:
        try:
            items = json.loads(Path(a.batch_json).read_text(encoding="utf-8"))
        except Exception as e:
            sys.exit(f"Не прочитан JSON пакета: {e}")
        return add_batch(a.section, items, not a.no_publish, a.dry_run, a.position, a.allow_foreign)
    if not a.title or not a.title.strip():
        sys.exit("Нужен заголовок")
    if not a.text.strip() and not a.url.strip():
        sys.exit("Нужен текст или ссылка")
    if a.section == "news":
        return add_news(a.title.strip(), a.text.strip(), a.url.strip(), a.attachment, not a.no_publish, a.allow_foreign)
    return add_video(a.title.strip(), a.text.strip(), a.url.strip(), not a.no_publish, a.allow_foreign)


if __name__ == "__main__":
    sys.exit(main())
