#!/usr/bin/env python3
"""任务台 TaskDesk：本地任务面板。

只用 Python 标准库，不需要 pip 安装任何东西。
运行：python3 server.py   （Windows：py server.py）
数据保存在本文件夹的 data/ 里，只监听本机 127.0.0.1。
"""
import base64
import json
import os
import re
import shutil
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

FROZEN = getattr(sys, "frozen", False)  # 打包成 exe 时为 True
APP_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(getattr(sys, "_MEIPASS", APP_DIR), "web")


def _default_data_dir():
    if not FROZEN:
        return os.path.join(APP_DIR, "data")
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~\\AppData\\Local")
        return os.path.join(base, "TaskDesk", "data")
    return os.path.join(os.path.expanduser("~"), ".taskdesk", "data")


DATA_DIR = os.environ.get("TASKDESK_DATA") or _default_data_dir()
STATE_FILE = os.path.join(DATA_DIR, "tasks.json")
SETTINGS_FILE = os.path.join(DATA_DIR, "settings.json")
BACKUP_DIR = os.path.join(DATA_DIR, "backups")
SERVER_FILE = os.path.join(DATA_DIR, "server.json")
DEFAULT_PORT = int(os.environ.get("TASKDESK_PORT") or 8765)
MAX_BODY = 30 * 1024 * 1024

DEFAULT_SETTINGS = {
    "openai_key": "",
    "openai_base": "https://api.openai.com/v1",
    "transcribe_model": "gpt-transcribe",
    "deepseek_key": "",
    "deepseek_base": "https://api.deepseek.com",
    "deepseek_model": "deepseek-flash",
    "proxy": "",
}

DEFAULT_STATE = {
    "rev": 0,
    "seq": 0,
    "pseq": 0,
    "lastActive": 0,
    "tasks": [],
    "periods": [],
    "events": [],
    "prefs": {
        "projects": ["科研", "游戏", "APP", "其他"],
        "tools": ["Claude", "ChatGPT", "DeepSeek", "自己"],
        "gapHours": 3,
        "autoSort": True,
    },
}

LOCK = threading.Lock()
PORT = DEFAULT_PORT
QUIT_HOOKS = []  # 退出时要做的事（关服务器、关托盘图标）


class AppError(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.msg = msg
        self.status = status


class ApiError(AppError):
    def __init__(self, msg, http_status):
        super().__init__(msg, 502)
        self.http_status = http_status


# ---------------------------------------------------------------- storage

def _read_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return json.loads(json.dumps(default))
    except (json.JSONDecodeError, OSError):
        # 文件坏了：留一份，再从默认开始
        try:
            shutil.copy(path, path + ".broken-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
        except OSError:
            pass
        return json.loads(json.dumps(default))


def _write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def load_state():
    st = _read_json(STATE_FILE, DEFAULT_STATE)
    for k, v in DEFAULT_STATE.items():
        st.setdefault(k, json.loads(json.dumps(v)))
    for k, v in DEFAULT_STATE["prefs"].items():
        st["prefs"].setdefault(k, v)
    return st


def save_state(st):
    _write_json(STATE_FILE, st)
    # 每天留一份备份，保留最近 14 份
    try:
        os.makedirs(BACKUP_DIR, exist_ok=True)
        day = os.path.join(BACKUP_DIR, "tasks-" + datetime.now().strftime("%Y%m%d") + ".json")
        if not os.path.exists(day):
            shutil.copy(STATE_FILE, day)
            old = sorted(f for f in os.listdir(BACKUP_DIR) if f.startswith("tasks-"))
            for f in old[:-14]:
                os.remove(os.path.join(BACKUP_DIR, f))
    except OSError:
        pass


def load_settings():
    s = _read_json(SETTINGS_FILE, DEFAULT_SETTINGS)
    for k, v in DEFAULT_SETTINGS.items():
        if not s.get(k) and k not in ("openai_key", "deepseek_key", "proxy"):
            s[k] = v
        s.setdefault(k, v)
    return s


def mask(key):
    if not key:
        return ""
    return key[:3] + "…" + key[-4:] if len(key) > 10 else "已保存"


def public_settings():
    s = load_settings()
    return {
        "hasOpenAI": bool(s["openai_key"]),
        "hasDeepSeek": bool(s["deepseek_key"]),
        "openaiKeyHint": mask(s["openai_key"]),
        "deepseekKeyHint": mask(s["deepseek_key"]),
        "openai_base": s["openai_base"],
        "transcribe_model": s["transcribe_model"],
        "deepseek_base": s["deepseek_base"],
        "deepseek_model": s["deepseek_model"],
        "proxy": s["proxy"],
        "packaged": bool(FROZEN),
        "dataDir": DATA_DIR,
    }


# ---------------------------------------------------------------- outbound http

def _ssl_context():
    ctx = ssl.create_default_context()  # Windows 上会读系统证书
    try:
        import certifi  # 有就再加一份，没有也行
        ctx.load_verify_locations(certifi.where())
    except Exception:
        pass
    return ctx


def _opener(proxy):
    handlers = [urllib.request.HTTPSHandler(context=_ssl_context())]
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers)


def _api_call(url, key, body, content_type, proxy, timeout=90, method="POST"):
    req = urllib.request.Request(url, data=body, method=method)
    req.add_header("Authorization", "Bearer " + key)
    if content_type:
        req.add_header("Content-Type", content_type)
    req.add_header("Accept", "application/json")
    host = urlparse(url).netloc
    try:
        with _opener(proxy).open(req, timeout=timeout) as r:
            raw = r.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            j = json.loads(e.read().decode("utf-8", "replace"))
            err = j.get("error", j)
            detail = err.get("message") if isinstance(err, dict) else str(err)
        except Exception:
            pass
        hint = {
            401: "API Key 不对或已失效",
            402: "账户余额不足",
            403: "没有权限用这个模型或接口",
            404: "地址或模型名不对",
            429: "请求太频繁，或额度用完了",
        }.get(e.code, "接口返回错误")
        msg = f"{host}：{hint}（{e.code}）"
        if detail:
            msg += "。" + str(detail)[:200]
        raise ApiError(msg, e.code)
    except urllib.error.URLError as e:
        reason = e.reason
        if isinstance(reason, ssl.SSLCertVerificationError) or "CERTIFICATE" in str(reason).upper():
            raise AppError(
                f"连 {host} 时证书验证失败。Mac 用户可双击 Python 文件夹里的“Install Certificates.command”后重试。",
                502,
            )
        raise AppError(f"连不上 {host}：{reason}。检查网络；需要代理的话在 设置 > 高级 里填。", 502)
    except (socket.timeout, TimeoutError):
        raise AppError(f"{host} 太久没回应，等会儿再试。", 504)
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception:
        raise AppError(f"{host} 返回的内容看不懂。", 502)


def _multipart(fields, files):
    boundary = "----taskdesk" + uuid.uuid4().hex
    out = []
    for name, value in fields:
        out.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode("utf-8")
        )
    for name, filename, ctype, content in files:
        out.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
            f"Content-Type: {ctype}\r\n\r\n".encode("utf-8")
            + content
            + b"\r\n"
        )
    out.append(f"--{boundary}--\r\n".encode("utf-8"))
    return b"".join(out), "multipart/form-data; boundary=" + boundary


# ---------------------------------------------------------------- OpenAI: speech to text

def _clean_keywords(words):
    seen, out = set(), []
    for w in words or []:
        w = re.sub(r"[<>\r\n\t]", " ", str(w)).strip()[:40]
        if w and w not in seen:
            seen.add(w)
            out.append(w)
        if len(out) >= 40:
            break
    return out


def transcribe(audio, mime, keywords):
    s = load_settings()
    if not s["openai_key"]:
        raise AppError("还没填 OpenAI API Key：点右上角“设置”。")
    if len(audio) < 800:
        raise AppError("没录到声音，检查一下麦克风。")
    base_mime = (mime or "audio/webm").split(";")[0].strip()
    ext = {
        "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "mp4", "audio/mpeg": "mp3",
        "audio/wav": "wav", "audio/x-wav": "wav", "audio/aac": "m4a", "audio/x-m4a": "m4a",
    }.get(base_mime, "webm")
    model = s["transcribe_model"] or "gpt-transcribe"
    new_style = model.startswith("gpt-transcribe") or model.startswith("gpt-live")
    prompt = "用户在口述自己的待办任务和进度，中文为主，会夹杂英文词，比如 Claude、ChatGPT、DeepSeek、API、APP。"
    full = [("model", model), ("prompt", prompt)]
    if new_style:
        full += [("languages[]", "zh-cn"), ("languages[]", "en")]
        full += [("keywords[]", k) for k in _clean_keywords(keywords)]
    else:
        full += [("language", "zh")]
    url = s["openai_base"].rstrip("/") + "/audio/transcriptions"
    attempts = [full, [("model", model)]]
    for i, fields in enumerate(attempts):
        body, ctype = _multipart(fields, [("file", "voice." + ext, base_mime, audio)])
        try:
            j = _api_call(url, s["openai_key"], body, ctype, s["proxy"], timeout=120)
            return (j.get("text") or "").strip()
        except ApiError as e:
            # 提示词或关键词被拒时，退回最简单的请求再试一次
            if e.http_status == 400 and i == 0:
                continue
            raise
    return ""


# ---------------------------------------------------------------- DeepSeek

def deepseek_json(system, user):
    s = load_settings()
    if not s["deepseek_key"]:
        raise AppError("还没填 DeepSeek API Key：点右上角“设置”。")
    url = s["deepseek_base"].rstrip("/") + "/chat/completions"
    payload = {
        "model": s["deepseek_model"] or "deepseek-flash",
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "response_format": {"type": "json_object"},
        "thinking": {"type": "disabled"},
        "temperature": 0.2,
        "max_tokens": 4000,
        "stream": False,
    }
    try:
        j = _api_call(url, s["deepseek_key"], json.dumps(payload).encode("utf-8"), "application/json", s["proxy"])
    except ApiError as e:
        if e.http_status != 400:
            raise
        payload.pop("thinking", None)  # 兼容不认识 thinking 参数的中转服务
        j = _api_call(url, s["deepseek_key"], json.dumps(payload).encode("utf-8"), "application/json", s["proxy"])
    try:
        content = j["choices"][0]["message"]["content"] or ""
    except Exception:
        raise AppError("DeepSeek 没有给出结果。", 502)
    try:
        return json.loads(content)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", content, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    raise AppError("DeepSeek 返回的格式不对，再试一次。", 502)


STATUS_CN = {"todo": "待办", "doing": "进行中", "done": "已完成"}

INTERPRET_SYSTEM = """你是一个任务清单助手。用户用口语说了一段话（来自语音识别，可能有错别字、同音字、口头禅）。内容可能是：新增任务、说哪些任务做完了、要删掉哪些任务、某个任务交给了哪个 AI 或正在做。
把这段话变成对任务清单的操作。只输出 JSON，格式如下：
{
  "add": [{"title": "任务标题", "project": "项目", "tool": "工具", "status": "todo 或 doing"}],
  "done": ["任务id"],
  "delete": ["任务id"],
  "reopen": ["已完成任务的id"],
  "update": [{"id": "任务id", "title": "新标题", "project": "项目", "tool": "工具", "status": "todo 或 doing"}],
  "say": "一句很短的中文，说清你做了什么；有拿不准的也在这里说"
}
规则：
1. 只按用户说的操作，不要自己编任务。
2. 新任务标题要短（一般不超过 18 个字），动词开头，去掉“那个、就是、呃、然后”之类的口头语。一句话里有几件事就拆成几条。
3. project 只能从这些里选：{projects}。判断不出就填空字符串。
4. tool 只能从这些里选：{tools}，或空字符串。用户说“交给/让/用 某某 做”“某某在跑”时填对应的 tool，并把 status 设为 doing；没提到就留空，status 用 todo。
5. 完成、删除、修改、重新打开，都必须用清单里已有的 id。按意思匹配（语音识别有错字，意思对得上就算）。匹配不到，或者有两条以上都可能，就不要动，在 say 里说明。
6. “删掉、不做了、取消、算了、不要了”算删除；“做完了、搞定了、弄好了、完成了、跑完了”算完成；说某个已完成的任务“其实没做完、还要再弄”用 reopen。
7. update 里只写要改的字段。
8. 没有内容的数组就给空数组。"""

SORT_SYSTEM = """你帮用户给手上的任务排先后顺序。只输出 JSON：{"order": ["id", ...]}，必须包含给出的每一个 id，每个只出现一次。
排序原则（越靠前越重要）：
1. 标题里有截止时间、紧急、今天、马上之类字样的，往前。
2. 已经交给 AI 在做（进行中）、需要人去看结果、验收或者接着推进的，往前，别让 AI 干等。
3. 能交给 AI 在后台跑、耗时长的任务，早点开始。
4. 别的任务要依赖的前置任务，排在它们前面。
5. 几分钟就能做完的小事，适当往前。
6. 其余保持原来的相对顺序。"""


def _task_line(t):
    parts = [t.get("id", ""), t.get("title", "")]
    if t.get("project"):
        parts.append("项目:" + t["project"])
    if t.get("tool"):
        parts.append("工具:" + t["tool"])
    parts.append("状态:" + STATUS_CN.get(t.get("status"), "待办"))
    return "- " + " | ".join(parts)


def _now_text():
    wd = "一二三四五六日"[datetime.now().weekday()]
    return datetime.now().strftime("%Y-%m-%d %H:%M") + " 周" + wd


def interpret(body):
    text = (body.get("text") or "").strip()
    if not text:
        raise AppError("没有内容。")
    prefs = load_state()["prefs"]
    projects = body.get("projects") or prefs["projects"]
    tools = body.get("tools") or prefs["tools"]
    tasks = body.get("tasks") or []
    recent = body.get("recentDone") or []
    system = INTERPRET_SYSTEM.replace("{projects}", "、".join(projects)).replace("{tools}", "、".join(tools))
    user = "现在时间：" + _now_text() + "\n\n当前未完成的任务：\n"
    user += "\n".join(_task_line(t) for t in tasks) if tasks else "（没有）"
    user += "\n\n最近完成的任务：\n"
    user += "\n".join(_task_line(t) for t in recent) if recent else "（没有）"
    user += "\n\n用户说：「" + text + "」"
    r = deepseek_json(system, user)

    open_ids = {t.get("id") for t in tasks}
    done_ids = {t.get("id") for t in recent}
    proj_set, tool_set = set(projects), set(tools)

    def ids(key, allowed):
        v = r.get(key) or []
        return [i for i in v if isinstance(i, str) and i in allowed] if isinstance(v, list) else []

    adds = []
    for a in r.get("add") or []:
        if not isinstance(a, dict) or not str(a.get("title", "")).strip():
            continue
        tool = a.get("tool") if a.get("tool") in tool_set else ""
        adds.append({
            "title": str(a["title"]).strip()[:80],
            "project": a.get("project") if a.get("project") in proj_set else "",
            "tool": tool,
            "status": "doing" if a.get("status") == "doing" else "todo",
        })
    updates = []
    for u in r.get("update") or []:
        if not isinstance(u, dict) or u.get("id") not in open_ids:
            continue
        clean = {"id": u["id"]}
        if str(u.get("title") or "").strip():
            clean["title"] = str(u["title"]).strip()[:80]
        if u.get("project") in proj_set:
            clean["project"] = u["project"]
        if u.get("tool") in tool_set:
            clean["tool"] = u["tool"]
        if u.get("status") in ("todo", "doing"):
            clean["status"] = u["status"]
        if len(clean) > 1:
            updates.append(clean)
    return {
        "add": adds,
        "done": ids("done", open_ids),
        "delete": ids("delete", open_ids | done_ids),
        "reopen": ids("reopen", done_ids),
        "update": updates,
        "say": str(r.get("say") or "")[:200],
    }


def sort_tasks(body):
    tasks = body.get("tasks") or []
    if len(tasks) < 2:
        return {"order": [t.get("id") for t in tasks]}
    user = "现在时间：" + _now_text() + "\n\n任务（按现在的顺序）：\n" + "\n".join(_task_line(t) for t in tasks)
    r = deepseek_json(SORT_SYSTEM, user)
    given = [t.get("id") for t in tasks]
    order, seen = [], set()
    for i in r.get("order") or []:
        if i in given and i not in seen:
            order.append(i)
            seen.add(i)
    order += [i for i in given if i not in seen]
    return {"order": order}


def test_key(which):
    s = load_settings()
    if which == "openai":
        if not s["openai_key"]:
            raise AppError("先填 OpenAI API Key。")
        model = s["transcribe_model"] or "gpt-transcribe"
        _api_call(s["openai_base"].rstrip("/") + "/models/" + model, s["openai_key"], None, None, s["proxy"], 30, "GET")
        return {"ok": True, "msg": "OpenAI 可以用（" + model + "）"}
    if which == "deepseek":
        if not s["deepseek_key"]:
            raise AppError("先填 DeepSeek API Key。")
        _api_call(s["deepseek_base"].rstrip("/") + "/models", s["deepseek_key"], None, None, s["proxy"], 30, "GET")
        return {"ok": True, "msg": "DeepSeek 可以用"}
    raise AppError("不认识的测试项。")


# ---------------------------------------------------------------- http server

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
}


class Handler(BaseHTTPRequestHandler):
    server_version = "TaskDesk/1.0"

    def log_message(self, fmt, *args):  # 安静一点
        if os.environ.get("TASKDESK_VERBOSE"):
            super().log_message(fmt, *args)

    def _send(self, status, data, ctype="application/json; charset=utf-8"):
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _host_ok(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        return host in ("127.0.0.1", "localhost")

    def do_GET(self):
        if not self._host_ok():
            return self._send(403, {"error": "forbidden"})
        path = urlparse(self.path).path
        if path == "/api/state":
            with LOCK:
                return self._send(200, load_state())
        if path == "/api/settings":
            return self._send(200, public_settings())
        if path in STATIC:
            name, ctype = STATIC[path]
            try:
                with open(os.path.join(WEB_DIR, name), "rb") as f:
                    return self._send(200, f.read(), ctype)
            except FileNotFoundError:
                pass
        self._send(404, {"error": "not found"})

    def do_POST(self):
        # 只接受本页面发来的请求（挡住其他网站借你的 Key）
        origin = self.headers.get("Origin")
        if not self._host_ok() or self.headers.get("X-TaskDesk") != "1":
            return self._send(403, {"error": "forbidden"})
        if origin and urlparse(origin).hostname not in ("127.0.0.1", "localhost"):
            return self._send(403, {"error": "forbidden"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_BODY:
                raise AppError("内容太大。", 413)
            raw = self.rfile.read(n) if n else b"{}"
            body = json.loads(raw.decode("utf-8") or "{}")
            path = urlparse(self.path).path
            self._send(200, self.route(path, body))
        except AppError as e:
            self._send(e.status, {"error": e.msg})
        except json.JSONDecodeError:
            self._send(400, {"error": "请求格式不对。"})
        except Exception as e:  # 兜底，避免页面卡住
            self._send(500, {"error": "出错了：" + str(e)[:200]})

    def route(self, path, body):
        if path == "/api/state":
            with LOCK:
                cur = load_state()
                if body.get("rev") != cur.get("rev"):
                    raise AppError("数据在别的窗口改过了。", 409)
                st = body.get("state") or {}
                if not isinstance(st.get("tasks"), list):
                    raise AppError("数据格式不对。")
                st["rev"] = cur["rev"] + 1
                save_state(st)
                return {"rev": st["rev"]}
        if path == "/api/settings":
            with LOCK:
                s = load_settings()
                for k in DEFAULT_SETTINGS:
                    if k in body and body[k] is not None:
                        s[k] = str(body[k]).strip()
                for k in ("openai_base", "transcribe_model", "deepseek_base", "deepseek_model"):
                    if not s[k]:
                        s[k] = DEFAULT_SETTINGS[k]
                _write_json(SETTINGS_FILE, s)
            return public_settings()
        if path == "/api/test":
            return test_key(body.get("which"))
        if path == "/api/transcribe":
            try:
                audio = base64.b64decode(body.get("audio") or "")
            except Exception:
                raise AppError("录音数据不对。")
            return {"text": transcribe(audio, body.get("mime"), body.get("keywords"))}
        if path == "/api/ai/interpret":
            return interpret(body)
        if path == "/api/ai/sort":
            return sort_tasks(body)
        if path == "/api/quit":
            threading.Timer(0.3, quit_app).start()
            return {"ok": True}
        raise AppError("没有这个接口。", 404)


def find_port(start):
    for p in range(start, start + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if os.name != "nt":  # 刚关掉又重开时，端口还在 TIME_WAIT，也能用
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", p))
                return p
            except OSError:
                continue
    raise SystemExit("找不到空闲端口。")


def already_running(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/settings", timeout=1) as r:
            return r.headers.get("Server", "").startswith("TaskDesk")
    except Exception:
        return False


def running_url():
    """已经有一个任务台在跑的话，返回它的地址。"""
    ports = [DEFAULT_PORT]
    try:
        with open(SERVER_FILE, "r", encoding="utf-8") as f:
            p = int(json.load(f).get("port") or 0)
            if p and p not in ports:
                ports.insert(0, p)
    except Exception:
        pass
    for p in ports:
        if already_running(p):
            return f"http://127.0.0.1:{p}/"
    return None


def quit_app():
    for fn in list(QUIT_HOOKS):
        try:
            fn()
        except Exception:
            pass


def _quiet_streams():
    """无窗口运行时没有控制台，把输出写进日志文件，免得报错。"""
    if sys.stdout is None or sys.stderr is None:
        try:
            log = open(os.path.join(DATA_DIR, "taskdesk.log"), "a", encoding="utf-8", buffering=1)
        except OSError:
            log = open(os.devnull, "w")
        if sys.stdout is None:
            sys.stdout = log
        if sys.stderr is None:
            sys.stderr = log


def _tray_image():
    from PIL import Image
    for name in ("icon.png",):
        path = os.path.join(WEB_DIR, name)
        if os.path.exists(path):
            return Image.open(path)
    return Image.new("RGB", (64, 64), (28, 42, 58))


def run_tray(url):
    """托盘图标：双击打开，右键可以退出。成功返回 True。"""
    try:
        import pystray
    except Exception:
        return False
    icon = pystray.Icon(
        "TaskDesk",
        _tray_image(),
        "任务台",
        pystray.Menu(
            pystray.MenuItem("打开任务台", lambda i, it: webbrowser.open(url), default=True),
            pystray.MenuItem("数据文件夹", lambda i, it: _open_folder(DATA_DIR)),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("退出", lambda i, it: quit_app()),
        ),
    )
    QUIT_HOOKS.append(icon.stop)
    try:
        icon.run()
        return True
    except Exception as e:
        print("托盘图标启动失败：", e)
        QUIT_HOOKS.remove(icon.stop)
        return False


def _open_folder(path):
    try:
        if os.name == "nt":
            os.startfile(path)  # noqa
        elif sys.platform == "darwin":
            os.system(f'open "{path}"')
        else:
            os.system(f'xdg-open "{path}"')
    except Exception:
        pass


def main():
    global PORT
    os.makedirs(DATA_DIR, exist_ok=True)
    _quiet_streams()
    no_open = "--no-open" in sys.argv
    use_tray = (FROZEN or "--tray" in sys.argv) and "--no-tray" not in sys.argv
    # 本机请求不走代理
    urllib.request.install_opener(urllib.request.build_opener(urllib.request.ProxyHandler({})))
    # 已经开着就直接打开页面，不再起第二个
    url = running_url()
    if url:
        print("任务台已经在运行：" + url)
        if not no_open:
            webbrowser.open(url)
        return
    PORT = find_port(DEFAULT_PORT)
    httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    url = f"http://127.0.0.1:{PORT}/"
    try:
        _write_json(SERVER_FILE, {"port": PORT, "pid": os.getpid()})
    except OSError:
        pass
    print("=" * 46)
    print(" 任务台 已启动： " + url)
    print(" 数据保存在： " + DATA_DIR)
    print(" 关掉这个窗口（或按 Ctrl+C）就会停止" if not use_tray else " 在右下角托盘图标上右键可以退出")
    print("=" * 46)
    if not no_open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()

    stopped = threading.Event()

    def stop_server():
        stopped.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    QUIT_HOOKS.insert(0, stop_server)
    server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    server_thread.start()
    try:
        if not (use_tray and run_tray(url)):
            # 没有托盘：一直跑，直到按 Ctrl+C 或在页面里点“退出程序”
            while not stopped.wait(0.5):
                pass
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        quit_app()
        server_thread.join(timeout=3)
        httpd.server_close()


if __name__ == "__main__":
    main()
