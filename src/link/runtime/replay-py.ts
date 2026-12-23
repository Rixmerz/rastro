// The Python port of replay.ts and what it needs (template, forms, checks,
// extract, pages, lock, jar, client), as text for `flow emit --lang py`.
// Standard library only, Python 3.9 or later. Function names and order follow
// the TypeScript modules so the two can be read side by side, and
// test/replay-battery.test.ts runs the same cases against both. A change to
// one of those modules is not done until it is made here too.

export const PYTHON_IMPORTS = `import codecs
import email.utils
import errno
import http.client
import json
import os
import re
import socket
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid`;

export const PYTHON_RUNTIME = String.raw`class ReplayError(Exception):
    """A replay that stopped. 'writes' lists the writes already sent: retrying could repeat them."""

    def __init__(self, message, writes=()):
        super().__init__(message)
        self.writes = [dict(w) for w in writes]


_MISSING = object()


# ---- text ------------------------------------------------------------------

_LATIN1 = (
    "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo "
    "frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute "
    "Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml "
    "igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
).split(" ")
_ENTITIES = {name: chr(160 + i) for i, name in enumerate(_LATIN1)}
_ENTITIES.update({
    "amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'", "euro": "\u20ac", "ndash": "\u2013", "mdash": "\u2014", "lsquo": "\u2018", "rsquo": "\u2019",
    "sbquo": "\u201a", "ldquo": "\u201c", "rdquo": "\u201d", "bdquo": "\u201e", "hellip": "\u2026", "bull": "\u2022", "trade": "\u2122", "dagger": "\u2020",
    "permil": "\u2030", "lsaquo": "\u2039", "rsaquo": "\u203a", "OElig": "\u0152", "oelig": "\u0153", "Scaron": "\u0160", "scaron": "\u0161", "Yuml": "\u0178",
    "fnof": "\u0192", "Tab": "\t", "NewLine": "\n", "sol": "/", "plus": "+", "equals": "=", "num": "#", "colon": ":", "lowbar": "_", "excl": "!", "commat": "@",
    "period": ".", "comma": ",", "quest": "?", "percnt": "%", "lpar": "(", "rpar": ")",
})
_ENTITY = re.compile(r"&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]*));")


def _decode_entities(text):
    def one(m):
        if m.group(3) is not None:
            return _ENTITIES.get(m.group(3), m.group(0))
        code = int(m.group(1), 16) if m.group(1) is not None else int(m.group(2))
        return chr(code) if 0 < code <= 0x10FFFF and not 0xD800 <= code <= 0xDFFF else "\ufffd"

    return _ENTITY.sub(one, text)


def _decode_script(text):
    def one(m):
        if m.group(3) is None:
            return chr(int(m.group(1) or m.group(2), 16))
        return {"n": "\n", "r": "\r", "t": "\t"}.get(m.group(3), m.group(3))

    out = re.sub(r"\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([^ux]))", one, text)
    # A character outside the basic plane is written as two halves.
    return out.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def _decode_text(text, kind):
    return _decode_script(text) if kind == "js" else _decode_entities(text) if kind == "html" else text


def _squeeze(text):
    return re.sub(r"\s+", " ", text).strip()


def _visible_text(body):
    text = re.sub(r"<!--[\s\S]*?(?:-->|\Z)", " ", body)
    text = re.sub(r"<(script|style|template)\b[\s\S]*?(?:</\1\s*>|\Z)", " ", text, flags=re.I)
    return _squeeze(_decode_entities(re.sub(r"<[^<>]*>", " ", text)))


def _quoted(text):
    return json.dumps(text, ensure_ascii=False)


def _mentions(body, text):
    return _squeeze(text).lower() in _visible_text(body).lower() or _quoted(text)[1:-1].lower() in body.lower()


# What browsers understand by these names, which is not what Python does.
_CODECS = {"iso-8859-1": "cp1252", "latin1": "cp1252", "latin-1": "cp1252", "us-ascii": "cp1252", "ascii": "cp1252", "windows-874": "cp874",
           "iso-8859-9": "cp1254", "x-mac-cyrillic": "mac-cyrillic", "utf-8": "utf-8-sig", "utf8": "utf-8-sig"}


def _codec(name):
    name = _CODECS.get(name.lower(), name)
    try:
        return codecs.lookup(name).name
    except LookupError:
        return "utf-8-sig"


def _decode_bytes(data, content_type):
    declared = re.search(r"charset\s*=\s*[\"']?([^\s\"';]+)", content_type, re.I)
    if not declared and re.search("html", content_type, re.I):
        declared = re.search(r"<meta[^>]+charset\s*=\s*[\"']?([^\s\"'/>;]+)", data[:1024].decode("latin-1"), re.I)
    return data.decode(_codec(declared.group(1) if declared else "utf-8"), "replace")


_ENCODERS = {}


def _encode_bytes(text, charset):
    if charset is None or charset == "utf-8":
        return text.encode("utf-8", "replace")
    if charset not in _ENCODERS:
        table = {}
        for b in range(256):
            try:
                table[bytes([b]).decode(_codec(charset))] = b
            except UnicodeDecodeError:
                table[chr(b)] = b
        _ENCODERS[charset] = table
    out = bytearray()
    for char in text:
        byte = _ENCODERS[charset].get(char)
        out += bytes([byte]) if byte is not None else ("&#%d;" % ord(char)).encode()
    return bytes(out)


def _form_encode(text, charset=None):
    return "".join(chr(b) if re.match(r"[A-Za-z0-9*._-]", chr(b)) else "+" if b == 0x20 else "%%%02X" % b for b in _encode_bytes(text, charset))


def _pairs(parts, charset=None):
    return "&".join(_form_encode(name, charset) + "=" + _form_encode(value, charset) for name, value in parts)


# ---- JSON paths --------------------------------------------------------------

def _select(node, path):
    def step(n, rest):
        if not rest:
            return n
        if isinstance(n, str):
            try:
                return step(json.loads(n), rest)
            except ValueError:
                return _MISSING
        head, tail = rest[0], rest[1:]
        if head == "[*]":
            return [v for v in (step(el, tail) for el in n) if v is not _MISSING] if isinstance(n, list) else _MISSING
        if head.startswith("["):
            i = int(head[1:-1])
            return step(n[i], tail) if isinstance(n, list) and i < len(n) else _MISSING
        if isinstance(n, list) and head.isdigit() and int(head) < len(n):
            return step(n[int(head)], tail)
        return step(n[head], tail) if isinstance(n, dict) and head in n else _MISSING

    return step(node, re.findall(r"[^.\[\]]+|\[[0-9]+\]|\[\*\]", path) if path.strip() else [])


def _project(value, fields):
    def one(el):
        found = {name: _select(el, path) for name, path in fields.items()}
        return {name: None if v is _MISSING else v for name, v in found.items()}

    return [one(el) for el in value] if isinstance(value, list) else one(value)


def _parsed(body):
    try:
        return json.loads(body)
    except ValueError:
        return _MISSING


def _scalar(v):
    if isinstance(v, bool) or not isinstance(v, (str, int, float)):
        return None
    return str(int(v)) if isinstance(v, float) and v.is_integer() else str(v)


# ---- templates ---------------------------------------------------------------

_TEMPLATE = re.compile(r"\{\{\s*(cookie:[^}|\s]+|[A-Za-z_][A-Za-z0-9_]*)((?:\|[a-z]+(?::[^}|]+)?)*)\s*\}\}")


def _filter(value, name, label):
    if name == "number":
        return value
    if name == "decode":
        try:
            return urllib.parse.unquote(value, errors="strict")
        except UnicodeDecodeError:
            return value
    if name == "json":
        return _quoted(value)[1:-1]
    if name == "basename":
        return value.split("/")[-1]
    if name == "uri":
        return _uri(value)
    if name == "comma":
        return value.replace(".", ",", 1)
    if name == "cents":
        m = re.fullmatch(r"([0-9]+)(?:\.([0-9]{1,2}))?", value)
        if not m:
            raise ValueError(label + " must be an amount with at most two decimals, got " + _quoted(value))
        return str(int(m.group(1) + (m.group(2) or "").ljust(2, "0")))
    if name.startswith("date:"):
        m = re.fullmatch(r"([0-9]{4})-([0-9]{2})-([0-9]{2})", value)
        if not m:
            raise ValueError(label + " must be a date like 2026-01-31, got " + _quoted(value))
        parts = {"YYYY": m.group(1), "MM": m.group(2), "DD": m.group(3), "M": str(int(m.group(2))), "D": str(int(m.group(3)))}
        return re.sub("YYYY|MM|DD|M|D", lambda p: parts[p.group(0)], name[5:])
    raise ValueError("unknown filter " + name)


def _fill(template, resolve, encode=None):
    def one(m):
        value = resolve(m.group(1))
        if value is None:
            raise ValueError("no value for {{" + m.group(1) + "}}")
        for name in m.group(2).split("|"):
            if name:
                value = _filter(value, name, m.group(1))
        return encode(value) if encode else value

    return _TEMPLATE.sub(one, template)


def _fill_deep(value, resolve):
    if isinstance(value, str):
        text = _fill(value, resolve)
        if not re.fullmatch(r"\{\{[^{}]*\|number\s*\}\}", value):
            return text
        name = _TEMPLATE.match(value)
        if not re.fullmatch(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?", text) or (float(text).is_integer() and abs(float(text)) > 2 ** 53 - 1):
            raise ValueError((name.group(1) if name else value) + " must be a number, got " + _quoted(text))
        number = float(text)
        return int(number) if number.is_integer() else number
    if isinstance(value, list):
        return [_fill_deep(v, resolve) for v in value]
    if isinstance(value, dict):
        return {_fill(k, resolve): _fill_deep(v, resolve) for k, v in value.items()}
    return value


def _uri(value):
    return urllib.parse.quote(value, safe="!'()*~")


def _path_segment(value):
    if value in ("", ".", ".."):
        raise ValueError(_quoted(value) + " cannot be part of a path")
    return _uri(value)


def _escape_xml(value):
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;").replace("'", "&apos;")


def _make_value(kind):
    now = time.time()
    if kind == "uuid":
        return str(uuid.uuid4())
    if kind == "iso":
        return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + ".%03dZ" % int(now * 1000 % 1000)
    if kind == "date":
        return time.strftime("%Y-%m-%d", time.localtime(now))
    return str(int(now if kind == "s" else now * 1000))


def _is_write(method):
    return method.upper() not in ("GET", "HEAD", "OPTIONS")


def _static_url(url):
    text = re.sub(r"\{\{[^}]*\}\}", "x", url)
    return text if urllib.parse.urlsplit(text).netloc else None


def _hostname(url):
    return urllib.parse.urlsplit(url).hostname or ""


def _host(url):
    u = urllib.parse.urlsplit(url)
    port = u.port
    return _hostname(url) + (":" + str(port) if port and port != {"http": 80, "https": 443}.get(u.scheme) else "")


def _origin(url):
    return urllib.parse.urlsplit(url).scheme + "://" + _host(url)


def _path(url):
    return urllib.parse.urlsplit(url).path or "/"


def _without_query(url):
    return _origin(url) + _path(url)


# ---- forms -------------------------------------------------------------------

_ATTRIBUTES = r"((?:\"[^\"]*\"|'[^']*'|[^\"'<>])*)"
_RAW_TEXT = "script|style|template|noscript|textarea|title|iframe"
_TAG = re.compile(r"<!--[\s\S]*?(?:-->|\Z)|<(" + _RAW_TEXT + r")\b" + _ATTRIBUTES + r">([\s\S]*?)(?:</\1\s*>|\Z)|<(/?)([a-z][a-z0-9-]*)" + _ATTRIBUTES + ">", re.I)
_ATTRIBUTE = re.compile(r"([^\s=/>\"']+)(?:\s*=\s*(?:\"([^\"]*)\"|'([^']*)'|([^\s>\"']+)))?")


def _attributes(text):
    out = {}
    for m in _ATTRIBUTE.finditer(text):
        value = next((g for g in m.group(2, 3, 4) if g is not None), "")
        out.setdefault(m.group(1).lower(), _decode_entities(value))
    return out


class _Forms:
    """Forms, inputs and selects of a page, read as a browser would."""

    def __init__(self, html):
        self.html, self.base, self.forms, self.inputs, self.selects = html, None, [], [], []
        self._form = self._select = self._option = None
        self._elsewhere, self._fieldsets, self._disabled = [], [], 0
        for m in _TAG.finditer(html):
            if m.group(1) is not None:
                if m.group(1).lower() == "textarea":
                    attrs = _attributes(m.group(2))
                    self._add(attrs, [_decode_entities(re.sub(r"^\r?\n", "", m.group(3)))], "field")
            elif m.group(5) is not None:
                (self._close if m.group(4) == "/" else self._open)(m.group(5).lower(), m)
        self._close_select(len(html))
        for form_id, control in self._elsewhere:
            for form in self.forms:
                if form["id"] == form_id:
                    form["controls"].append(control)
                    break

    def _add(self, attrs, values, kind):
        if not attrs.get("name") or "disabled" in attrs or self._disabled > 0:
            return
        control = {"name": attrs["name"], "values": values, "kind": kind, "action": attrs.get("formaction") or None}
        if "form" in attrs:
            self._elsewhere.append((attrs["form"], control))
        elif self._form is not None:
            self._form["controls"].append(control)

    def _close_option(self, end):
        if self._option is None or self._select is None:
            return
        attrs, start = self._option
        text = _squeeze(_decode_entities(re.sub(r"<[^<>]*>", "", self.html[start:end])))
        self._select[1].append({"value": attrs.get("value", text), "label": attrs.get("label") or text, "selected": "selected" in attrs, "disabled": "disabled" in attrs})
        self._option = None

    def _close_select(self, end):
        if self._select is None:
            return
        self._close_option(end)
        attrs, options = self._select
        chosen = [o for o in options if o["selected"]]
        if "multiple" not in attrs:
            size = attrs.get("size", "1")
            fallback = [] if size.isdigit() and int(size) > 1 else [o for o in options if not o["disabled"]][:1]
            chosen = chosen[-1:] or fallback
        self.selects.append((attrs.get("name", ""), options))
        self._add(attrs, [o["value"] for o in chosen if not o["disabled"]], "field")
        self._select = None

    def _close(self, tag, m):
        if tag == "form" and self._form is not None:
            self._form["end"] = m.start()
            self._form = None
        elif tag == "select":
            self._close_select(m.start())
        elif tag in ("option", "optgroup"):
            self._close_option(m.start())
        elif tag == "fieldset" and self._fieldsets and self._fieldsets.pop():
            self._disabled -= 1

    def _open(self, tag, m):
        attrs = _attributes(m.group(6))
        if tag == "base":
            self.base = self.base if self.base is not None else attrs.get("href")
        elif tag == "form":
            if self._form is None:
                self._form = {"id": attrs.get("id") or None, "action": attrs["action"].strip() if attrs.get("action") else None, "method": attrs.get("method", "get").upper(),
                              "multipart": "multipart/form-data" in attrs.get("enctype", "").lower(), "controls": [], "start": m.start(), "end": len(self.html)}
                self.forms.append(self._form)
        elif tag == "fieldset":
            self._fieldsets.append("disabled" in attrs)
            self._disabled += 1 if "disabled" in attrs else 0
        elif tag == "select":
            self._close_select(m.start())
            self._select = (attrs, [])
        elif tag == "option":
            self._close_option(m.start())
            self._option = (attrs, m.end())
        elif tag == "optgroup":
            self._close_option(m.start())
        elif tag == "input":
            self.inputs.append(attrs)
            kind = attrs.get("type", "text").lower()
            if kind in ("checkbox", "radio"):
                self._add(attrs, [attrs.get("value", "on")] if "checked" in attrs else [], "field")
            elif kind not in ("reset", "button", "image"):
                self._add(attrs, [attrs.get("value", "")], {"file": "file", "submit": "button"}.get(kind, "field"))
        elif tag == "button" and attrs.get("type", "submit").lower() == "submit":
            self._add(attrs, [attrs.get("value", "")], "button")

    def row_text(self, form):
        """Text of the row or list item around a form, which is what tells ten "Delete" forms apart."""
        before, row = self.html[:form["start"]], None
        for tag in ("tr", "li", "article"):
            starts = [m.start() for m in re.finditer("<" + tag + r"\b", before, re.I)]
            if starts and not re.search("</" + tag + r"\s*>", before[starts[-1]:], re.I) and (row is None or starts[-1] > row[1]):
                row = (tag, starts[-1])
        if row is None:
            return None
        after = re.search("</" + row[0] + r"\s*>", self.html[form["end"]:], re.I)
        return _visible_text(self.html[row[1]:form["end"] + after.start() if after else len(self.html)])

    def action_url(self, action, page_url):
        return urllib.parse.urljoin(page_url if self.base is None or action is None else urllib.parse.urljoin(page_url, self.base), action if action is not None else page_url)


def _matching_forms(page, page_url, method, ref, names, near):
    found = [f for f in page.forms if f["method"] == method and all(any(c["name"] == n for c in f["controls"]) for n in names)]
    if ref.get("id") is not None:
        found = [f for f in found if f["id"] == ref["id"]]
    same = [f for f in found if _lands_on(ref["action"], _without_query(page.action_url(f["action"], page_url)))]
    found = same or found
    if near is not None:
        found = [f for f in found if _squeeze(near).lower() in (page.row_text(f) or "").lower()]
    return found


def _form_parts(form, submit):
    given, out, done, pressed = submit.get("set", []), [], set(submit.get("drop", [])), submit.get("button")
    for control in form["controls"]:
        name = control["name"]
        if control["kind"] == "button":
            if pressed and name == pressed["name"] and control["values"][0] == pressed["value"]:
                out.append(dict(pressed))
                pressed = None
            continue
        if name in done:
            continue
        mine = [s for s in given if s["name"] == name]
        if mine:
            out += mine
            done.add(name)
        elif control["kind"] == "file":
            out.append({"name": name, "value": "", "empty": True})
        else:
            out += [{"name": name, "value": v} for v in control["values"]]
    if pressed:
        raise ValueError("the form no longer has the button " + pressed["name"] + "=" + pressed["value"])
    return out + [s for s in given if s["name"] not in done]


def _fill_part(part, resolve):
    if "file" in part:
        return {**part, "file": _fill(part["file"], resolve)}
    return {**part, "name": _fill(part["name"], resolve), "value": _fill(part.get("value", ""), resolve)}


def _submit_form(html, page_url, submit, method, resolve):
    page = _Forms(html)
    filled = {**submit, "set": [_fill_part(s, resolve) for s in submit.get("set", [])]}
    ref, button = submit["form"], submit.get("button")
    near = _fill(ref["near"], resolve) if "near" in ref else None
    found = _matching_forms(page, page_url, method, ref, [button["name"]] if button else [], near)
    if len(found) != 1:
        which = ("#" + ref["id"] + " " if "id" in ref else "") + "to " + ref["action"] + (" in the row with " + _quoted(near) if near is not None else "")
        raise ValueError("the page no longer has the form " + which if not found else str(len(found)) + " forms of the page fit " + which)
    form = found[0]
    action = form["action"]
    for c in form["controls"]:
        if button and c["kind"] == "button" and c["name"] == button["name"] and c["values"][0] == button["value"] and c["action"]:
            action = c["action"]
            break
    return page.action_url(action, page_url), form["multipart"], _form_parts(form, filled)


# ---- checks ------------------------------------------------------------------

def _landing(href):
    u = urllib.parse.urlsplit(href)
    names = sorted({_uri(k) for k, _ in urllib.parse.parse_qsl(u.query, keep_blank_values=True)})
    return (u.path or "/") + ("?" + "&".join(names) if names else "")


def _lands_on(pattern, href):
    return re.fullmatch("[^/?]+".join(re.escape(p) for p in pattern.split("*")), _landing(href)) is not None


def _answer_problem(answer, body):
    got = _parsed(body)
    if not isinstance(got, dict):
        return None
    for key, want in answer.items():
        v = got.get(key)
        empty = v is None or v is False or v == "" or v == []
        if (not empty) if want is None else (isinstance(v, bool) != isinstance(want, bool) or v != want):
            return key + ": " + (json.dumps(v, ensure_ascii=False, separators=(",", ":"))[:160] if key in got else "missing")
    return None


# ---- extraction rules ----------------------------------------------------------

def _rows_saying(html, text):
    rows = [m.group(0) for m in re.finditer(r"<(tr|li|article)\b[\s\S]*?</\1\s*>", html, re.I)]
    return [r for r in rows if _squeeze(text).lower() in _visible_text(r).lower()]


def _option_value(html, select, label):
    options = [o for name, all_options in _Forms(html).selects if name == select for o in all_options]
    wanted = _squeeze(label)
    hits = [o for o in options if o["label"] == wanted] or [o for o in options if o["value"] == label]
    values = {o["value"] for o in hits}
    return values.pop() if len(values) == 1 else None


def _apply_rule(rule, res, resolve):
    if "list" in rule:
        rows = _select(_parsed(res["body"]), rule["list"])
        where = {path: _fill(want, resolve) for path, want in rule["where"].items()}
        hits = [r for r in rows if all(_scalar(_select(r, p)) == want for p, want in where.items())] if isinstance(rows, list) else []
        return _scalar(_select(hits[0], rule["json"])) if len(hits) == 1 else None
    if "json" in rule:
        return _scalar(_select(_parsed(res["body"]), rule["json"]))
    if "input" in rule:
        return next((a["value"] for a in _Forms(res["body"]).inputs if a.get("name") == rule["input"] and "value" in a), None)
    if "select" in rule:
        return _option_value(res["body"], rule["select"], _fill(rule["option"], resolve))
    if "query" in rule:
        return _get_query(res["url"], rule["query"])
    if "header" in rule:
        return res["header"](rule["header"])
    text = res[rule["from"]] or ""
    scopes = [text]
    if "near" in rule:
        scopes = [r for r in _rows_saying(text, _fill(rule["near"], resolve)) if re.search(rule["regex"], r)]
    m = re.search(rule["regex"], scopes[0]) if len(scopes) == 1 else None
    return _decode_text(m.group(1), rule.get("decode")) if m else None


# ---- pages of a list -------------------------------------------------------------

def _get_query(url, name):
    return next((v for k, v in urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query, keep_blank_values=True) if k == name), None)


def _set_query(url, name, value):
    u, pairs, done = urllib.parse.urlsplit(url), [], False
    for k, v in urllib.parse.parse_qsl(u.query, keep_blank_values=True):
        if k != name:
            pairs.append((k, v))
        elif not done:
            pairs.append((k, value))
            done = True
    if not done:
        pairs.append((name, value))
    return urllib.parse.urlunsplit((u.scheme, u.netloc, u.path, _pairs(pairs), u.fragment))


def _next_page_url(p, current, page, first_length, last_length):
    if last_length == 0:
        return None
    if "url" in p["next"]:
        value = _select(page, p["next"]["url"])
        if not isinstance(value, str) or value == "":
            return None
        url = urllib.parse.urljoin(current, value)
        return url if _origin(url) == _origin(current) and url != current else None
    if "json" in p["next"]:
        value = _scalar(_select(page, p["next"]["json"]))
        return _set_query(current, p["query"], value) if value and _get_query(current, p["query"]) != value else None
    now = _get_query(current, p["query"]) or ""
    if last_length < first_length or not re.fullmatch("[0-9]+", now):
        return None
    return _set_query(current, p["query"], str(int(now) + (last_length if "received" in p["next"] else p["next"]["step"])))


def _follow_pages(p, url, first, fetch_page):
    items = _select(first, p["items"])
    if not isinstance(items, list):
        raise ValueError("paginates but " + (p["items"] or "the response") + " is not a list")
    out, seen, page, last, pages = list(items), {url}, first, items, 1
    while True:
        url = _next_page_url(p, url, page, len(items), len(last))
        if url is None or url in seen:
            return out, pages, False
        if pages >= p["maxPages"]:
            return out, pages, True
        seen.add(url)
        page = fetch_page(url, pages + 1)
        got = _select(page, p["items"])
        got = got if isinstance(got, list) else []
        if got == last:
            return out, pages, False
        out += got
        last, pages = got, pages + 1


def _with_items(root, path, items):
    tokens = re.findall(r"[^.\[\]]+|\[[0-9]+\]", path)

    def put(node, i):
        if i == len(tokens):
            return items
        if tokens[i].startswith("["):
            copy, index = list(node) if isinstance(node, list) else [], int(tokens[i][1:-1])
            copy += [None] * (index + 1 - len(copy))
            copy[index] = put(copy[index], i + 1)
            return copy
        copy = dict(node) if isinstance(node, dict) else {}
        copy[tokens[i]] = put(copy.get(tokens[i]), i + 1)
        return copy

    return put(root, 0)


# ---- cookies -----------------------------------------------------------------

def _is_public_suffix(domain):
    return "." not in domain or re.fullmatch(r"(ac|co|com|edu|gob|gov|gub|mil|net|nom|org)\.[a-z]{2}", domain) is not None


class _Jar:
    def __init__(self, cookies):
        self.cookies, self.changed = cookies, False

    def _hits(self, url):
        u, now = urllib.parse.urlsplit(url), time.time()
        host, path = u.hostname or "", u.path or "/"
        secure = u.scheme == "https" or host in ("127.0.0.1", "localhost")
        self.cookies = [c for c in self.cookies if c["expires"] == -1 or c["expires"] > now]

        def fits(c):
            on_host = host == c["domain"] or (not c["hostOnly"] and host.endswith("." + c["domain"]))
            on_path = path == c["path"] or (path.startswith(c["path"]) and (c["path"].endswith("/") or path[len(c["path"])] == "/"))
            return on_host and on_path and (secure or not c["secure"])

        return sorted((c for c in self.cookies if fits(c)), key=lambda c: -len(c["path"]))

    def header(self, url):
        return "; ".join(c["name"] + "=" + c["value"] for c in self._hits(url))

    def get(self, name, url):
        return next((c["value"] for c in self._hits(url) if c["name"] == name), None)

    def store(self, url, lines):
        u = urllib.parse.urlsplit(url)
        host, now = u.hostname or "", time.time()
        for line in lines:
            pair, *attrs = line.split(";")
            if pair.find("=") < 1:
                continue
            name, value = pair.split("=", 1)
            slash = (u.path or "/").rfind("/")
            c = {"name": name.strip(), "value": value.strip(), "domain": host, "hostOnly": True, "path": u.path[:slash] if slash > 0 else "/", "secure": False, "expires": -1}
            max_age, refused = None, False
            for attr in attrs:
                key, _, val = attr.partition("=")
                key, val = key.strip().lower(), val.strip()
                if key == "domain" and val:
                    domain = re.sub(r"^\.", "", val).lower()
                    if domain == host:
                        c["hostOnly"] = _is_public_suffix(domain)
                    elif host.endswith("." + domain) and not _is_public_suffix(domain):
                        c["domain"], c["hostOnly"] = domain, False
                    else:
                        refused = True
                elif key == "path" and val.startswith("/"):
                    c["path"] = val
                elif key == "secure":
                    c["secure"] = True
                elif key == "max-age" and re.fullmatch("-?[0-9]+", val):
                    max_age = int(val)
                elif key == "expires":
                    try:
                        c["expires"] = int(email.utils.parsedate_to_datetime(val).timestamp())
                    except (TypeError, ValueError, OverflowError):
                        pass
            if refused:
                continue
            self.changed = True
            if max_age is not None:
                c["expires"] = 0 if max_age <= 0 else int(now) + max_age
            self.cookies = [o for o in self.cookies if (o["name"], o["domain"], o["path"]) != (c["name"], c["domain"], c["path"])]
            if c["expires"] == -1 or c["expires"] > now:
                self.cookies.append({**c, "fresh": True})

    def save(self, path):
        tmp = path + "." + str(os.getpid()) + ".tmp"
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
            json.dump([c for c in self.cookies if not c.get("transient")], f)
        os.replace(tmp, path)


# ---- one run at a time per cookie file -----------------------------------------

def _owner_is_alive(lock):
    try:
        with open(lock, encoding="utf-8") as f:
            text = f.read().strip()
        if not text.isdigit() or int(text) <= 0:
            return time.time() - os.stat(lock).st_mtime < 5
        os.kill(int(text), 0)
        return True
    except PermissionError:
        return True
    except (OSError, OverflowError):
        return False


def _take_over(lock):
    aside = lock + "." + str(os.getpid()) + ".stale"
    try:
        os.rename(lock, aside)
        if _owner_is_alive(aside):
            os.link(aside, lock)
    except OSError:
        pass
    try:
        os.unlink(aside)
    except OSError:
        pass


class _FileLock:
    def __init__(self, lock):
        self.lock = lock

    def __enter__(self):
        deadline = time.time() + 60
        while True:
            try:
                fd = os.open(self.lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                os.write(fd, str(os.getpid()).encode())
                os.close(fd)
                return self
            except FileExistsError:
                pass
            if not _owner_is_alive(self.lock):
                _take_over(self.lock)
            elif time.time() > deadline:
                raise ReplayError("another run is using this session; nothing was sent")
            else:
                time.sleep(0.05)

    def __exit__(self, *_exc):
        try:
            os.unlink(self.lock)
        except OSError:
            pass


# ---- the engine ----------------------------------------------------------------

_NEUTRAL_HEADERS = ("accept", "accept-language", "content-type", "user-agent")
_FILE_TYPES = {
    "pdf": "application/pdf", "txt": "text/plain", "csv": "text/csv", "md": "text/markdown", "html": "text/html", "xml": "text/xml", "json": "application/json",
    "zip": "application/zip", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp", "svg": "image/svg+xml",
    "mp3": "audio/mpeg", "mp4": "video/mp4", "doc": "application/msword", "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls": "application/vnd.ms-excel", "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt": "application/vnd.ms-powerpoint", "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _http(method, url, headers, body, timeout):
    request = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with _OPENER.open(request, timeout=timeout) as res:
            return res.status, res.headers, res.read()
    except urllib.error.HTTPError as err:
        return err.code, err.headers, err.read()


def _never_left(err):
    """Failures that happen before a byte of the request leaves."""
    why = getattr(err, "reason", err)
    return isinstance(why, (ConnectionRefusedError, socket.gaierror, ssl.SSLCertVerificationError)) or (
        isinstance(why, OSError) and why.errno in (errno.EHOSTUNREACH, errno.ENETUNREACH))


def _file_type(name):
    return _FILE_TYPES.get(name.rsplit(".", 1)[-1].lower() if "." in name else "", "application/octet-stream")


def _crlf(text):
    return re.sub(r"\r\n|\r|\n", "\r\n", text)


def _matches(pattern, r):
    method, target, status = pattern.split()
    if method.upper() != r["method"].upper():
        return False
    u = urllib.parse.urlsplit(r["url"])
    path = u.path + ("?" + u.query if "?" in target and u.query else "")
    if not re.fullmatch(".*".join(re.escape(p) for p in target.split("*")), path):
        return False
    return r["status"] == int(status) if status.isdigit() else str(r["status"])[0] == status[0]


class _Replay:
    def __init__(self, recipe, params, jar, allow_host, read_file, timeout):
        self.recipe, self.jar, self.allow_host, self.read_file, self.timeout = recipe, jar, allow_host, read_file, timeout
        self.vars = dict(params)
        self.vars.update({name: _make_value(kind) for name, kind in recipe.get("generate", {}).items()})
        self.sent, self.writes, self.notes, self.url = 0, [], [], ""

    def resolve(self, name):
        return self.jar.get(name[7:], self.url) if name.startswith("cookie:") else self.vars.get(name)

    def _multipart(self, parts, charset):
        boundary, out = "----rastro" + uuid.uuid4().hex, b""

        def quoted(text):
            return text.replace("\r", "%0D").replace("\n", "%0A").replace('"', "%22")

        for part in parts:
            file = self.read_file(part["file"]) if "file" in part else ("", b"") if part.get("empty") else None
            name = part.get("filename", file[0] if file else None)
            head = "--" + boundary + '\r\nContent-Disposition: form-data; name="' + quoted(part["name"]) + '"'
            if file is not None:
                head += '; filename="' + quoted(name) + '"\r\nContent-Type: ' + (_file_type(name) if name else "application/octet-stream") + "\r\n\r\n"
                out += _encode_bytes(head, charset) + file[1]
            else:
                head += "\r\n" + ("Content-Type: " + part["contentType"] + "\r\n" if part.get("contentType") else "")
                out += _encode_bytes(head + "\r\n" + part.get("value", ""), charset)
            out += b"\r\n"
        return out + ("--" + boundary + "--\r\n").encode(), "multipart/form-data; boundary=" + boundary

    def build(self, req, page):
        resolve, charset = self.resolve, req.get("charset")
        headers = {name.lower(): _fill(value, resolve) for name, value in req.get("headers", {}).items()}
        for value in headers.values():
            value.encode("latin-1")
        if "submit" in req:
            if page is None:
                raise ValueError("the page of " + req["submit"]["page"] + " was not kept")
            url, multipart, parts = _submit_form(page[0], page[1], req["submit"], req["method"], resolve)
            parts = [{**p, "value": _crlf(p["value"])} if "value" in p else p for p in parts]
            if multipart:
                body, headers["content-type"] = self._multipart(parts, charset)
            else:
                body = _pairs([(p["name"], self.read_file(p["file"])[0] if "file" in p else p.get("value", "")) for p in parts], charset).encode()
                headers["content-type"] = "application/x-www-form-urlencoded"
            return url, headers, body
        handed_out = re.fullmatch(r"\{\{[^{}]*\}\}", req["url"])
        url = _fill(req["url"], resolve, None if handed_out else _path_segment)
        scheme = urllib.parse.urlsplit(url).scheme
        if scheme not in ("http", "https"):
            raise ValueError(scheme + ": addresses are not requested")
        own = (lambda text: text) if req.get("xhr") else _crlf
        if req.get("query"):
            query = _pairs([(_fill(q["name"], resolve), _fill(q["value"], resolve)) for q in req["query"]], charset)
            url += ("&" if "?" in url else "?") + query
        body = None
        if "form" in req:
            body = _pairs([(_fill(f["name"], resolve), own(_fill(f["value"], resolve))) for f in req["form"]], charset).encode()
            headers.setdefault("content-type", "application/x-www-form-urlencoded")
        elif "json" in req:
            body = json.dumps(_fill_deep(req["json"], resolve), ensure_ascii=False, separators=(",", ":")).encode("utf-8", "replace")
        elif "raw" in req:
            body = _fill(req["raw"], resolve, _escape_xml if req.get("escape") == "xml" else None).encode("utf-8", "replace")
        elif "file" in req:
            name, body = self.read_file(_fill(req["file"], resolve))
            headers["content-type"] = _file_type(name)
        elif "multipart" in req:
            parts = [_fill_part(p, resolve) for p in req["multipart"]]
            body, headers["content-type"] = self._multipart([{**p, "value": own(p["value"])} if "value" in p else p for p in parts], charset)
        if body is not None:
            headers.setdefault("content-type", "text/plain;charset=UTF-8")
        return url, headers, body

    def send(self, method, url, headers, body, expect, on_first):
        """One request, its redirects followed by hand: every hop's Set-Cookie reaches the jar and every hop's host is checked.
        A redirect where the recording had none (a login page) is an answer, not a road."""
        start, headers, first = url, dict(headers), None
        for hop in range(11):
            cookie = self.jar.header(url)
            headers.pop("cookie", None)
            if cookie:
                headers["cookie"] = cookie
            status, answer, data = _http(method, url, headers, body, self.timeout)
            self.jar.store(url, answer.get_all("Set-Cookie") or [])
            if first is None:
                first = (status, answer)
                on_first(status, answer)
            location = answer.get("Location")
            if not 300 <= status < 400 or location is None or (expect not in (None, "3xx") and hop == 0):
                return first, (status, answer), url, _decode_bytes(data, answer.get("Content-Type") or "")
            after = urllib.parse.quote(urllib.parse.urljoin(url, location), safe="%/:=&?~#+!$,;'@()*[]")
            if status == 303 or (status in (301, 302) and _is_write(method)):
                method, body = "GET", None
                headers.pop("content-type", None)
            if _is_write(method):
                if not self.allow_host(_host(after)):
                    raise ValueError(method + " " + _path(url) + " was redirected to " + _hostname(after) + ", outside the allowed hosts; not followed")
                if url.startswith("https:") and not after.startswith("https:"):
                    raise ValueError(method + " " + _path(url) + " was redirected out of https; not followed")
            if _origin(after) != _origin(url):
                headers = {k: v for k, v in headers.items() if k in _NEUTRAL_HEADERS}
            url = after
        raise ValueError("too many redirects from " + _path(start))

    def ask(self, req, url, headers, body, on_first):
        """Sends a request, checks its answer and reads its values, asking again while a job is not done."""
        deadline = time.time() + req.get("poll", {}).get("forMs", 0) / 1000
        at = req["id"] + " " + req["method"] + " " + _path(url)
        while True:
            first, last, landed, text = self.send(req["method"], url, headers, body, req.get("expect"), on_first)
            self.url = landed
            status, answer = first
            location = urllib.parse.urljoin(url, answer["Location"]) if answer.get("Location") is not None else None
            expect = req.get("expect")
            if (str(status)[0] + "xx" != expect) if expect else status >= 400:
                raise ValueError(at + " answered " + str(status) + (" \u2192 " + _path(location) if location else "") + (" where " + expect + " was recorded" if expect else ""))
            if last is not first and not 200 <= last[0] < 300:
                raise ValueError(at + " ended at " + _path(landed) + " with " + str(last[0]))
            if "lands" in req and not _lands_on(req["lands"], landed):
                raise ValueError(at + " landed on " + _landing(landed) + ", recorded " + req["lands"])
            problem = _answer_problem(req["answer"], text) if "answer" in req else None
            if problem:
                raise ValueError(at + " answered " + str(status) + " with " + problem)
            for said in req.get("says", []):
                said = _fill(said, self.resolve)
                if not _mentions(text, said):
                    raise ValueError(at + ": the response does not say " + _quoted(said))

            def header(name, last=last, first=first):
                return last[1].get(name) or first[1].get(name)

            found, missing = {}, None
            for name, rule in req.get("extract", {}).items():
                found[name] = _apply_rule(rule, {"body": text, "url": landed, "location": location, "header": header}, self.resolve)
                missing = missing or (name if found[name] is None else None)
            if missing is None:
                self.vars.update(found)
                return status, landed, text
            if "poll" not in req or time.time() >= deadline:
                raise ValueError(req["id"] + ": could not extract " + missing + " from the response" + (" in %g s" % (req["poll"]["forMs"] / 1000) if "poll" in req else ""))
            time.sleep(req["poll"]["everyMs"] / 1000)

    def pages(self, req, url, headers, text):
        def read(body, what):
            value = _parsed(body)
            if value is _MISSING:
                raise ValueError(req["id"] + ": " + what + " is not JSON")
            return value

        def fetch_page(page_url, n):
            _first, last, _url, body = self.send("GET", page_url, headers, None, None, self.count)
            if not 200 <= last[0] < 300:
                raise ValueError(req["id"] + ": page " + str(n) + " (" + _path(page_url) + ") answered " + str(last[0]))
            return read(body, "page " + str(n))

        root = read(text, "the first page")
        items, pages, cut = _follow_pages(req["paginate"], url, root, fetch_page)
        if cut:
            self.notes.append("%s: %d items, stopped at the page limit (%d pages); there may be more" % (req["id"], len(items), pages))
        return json.dumps(_with_items(root, req["paginate"]["items"], items)) if pages > 1 else text

    def count(self, _status, _answer):
        self.sent += 1

    def run(self):
        responses, pages, shown = [], {}, None
        wanted = {r["submit"]["page"] for r in self.recipe["requests"] if "submit" in r}
        for req in self.recipe["requests"]:
            write = None
            try:
                fixed = _static_url(req["url"])
                if fixed:
                    self.url = fixed
                url, headers, body = self.build(req, pages.get(req["submit"]["page"]) if "submit" in req else None)
                self.url = url
                known = (fixed is not None and _host(fixed) == _host(url)) or _hostname(url) in self.recipe.get("hosts", [])
                if (_is_write(req["method"]) or not known) and not self.allow_host(_host(url)):
                    raise ValueError(req["id"] + " " + req["method"] + " " + _path(url) + " would go to " + _host(url) + ", outside the allowed hosts; not sent")
                if "waitMs" in req:
                    time.sleep(req["waitMs"] / 1000)
                if _is_write(req["method"]):
                    write = {"method": req["method"], "url": _without_query(url)}
                    self.writes.append(write)

                def on_first(status, _answer, write=write):
                    self.sent += 1
                    if write is not None:
                        write["status"] = status

                status, landed, text = self.ask(req, url, headers, body, on_first)
                if not req.get("xhr"):
                    shown = landed
                if req["id"] in wanted:
                    pages[req["id"]] = (text, landed)
                if "paginate" in req:
                    text = self.pages(req, landed, headers, text)
                responses.append({"method": req["method"], "url": url, "status": status, "body": text})
            except (ValueError, OSError, http.client.HTTPException, RecursionError) as err:
                unanswered = write is not None and "status" not in write
                if unanswered and _never_left(err):
                    self.writes.pop()
                label = req["id"] + " " + req["method"] + " " + _path(self.url) + ": " if unanswered or not isinstance(err, ValueError) else ""
                raise ReplayError(label + str(err), self.writes) from err

        outputs = {}
        for spec in self.recipe.get("outputs", []):
            pattern = _fill(spec["request"], self.resolve)
            hits = [r for r in responses if _matches(pattern, r)]
            value = _parsed(hits[-1]["body"]) if hits else _MISSING
            if value is not _MISSING and "json" in spec:
                value = _select(value, spec["json"])
            if value is _MISSING:
                raise ReplayError("capture " + spec["as"] + ": no JSON from " + pattern + " in the replay", self.writes)
            outputs[spec["as"]] = _project(value, spec["fields"]) if "fields" in spec else value
        return {"outputs": outputs, "finalUrl": shown or self.url, "requestsSent": self.sent, "writes": self.writes, "notes": self.notes}


# ---- parameters, session and command line ------------------------------------------

def _expand_user(path):
    return os.path.expanduser(path) if path.startswith("~/") else path


def _param_problem(definition, value):
    kind = definition.get("type", "string")
    if kind == "integer" and not re.fullmatch("-?[0-9]+", value):
        return "an integer"
    if kind == "number" and not re.fullmatch(r"\s*[-+]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?\s*", value):
        return "a number"
    if kind == "boolean" and value not in ("true", "false"):
        return "true or false"
    if kind == "url" and not (re.match("https?://", value, re.I) and urllib.parse.urlsplit(value).hostname):
        return "an http(s) URL"
    if kind == "path" and not _expand_user(value).startswith("/"):
        return "an absolute path"
    if "enum" in definition and value not in definition["enum"]:
        return "one of " + ", ".join(definition["enum"])
    return None


def _values(spec, given):
    """Everything that can be wrong with the call is found before the first request."""
    values, known = {}, spec["params"]
    for name in given:
        if name not in known:
            raise ValueError("unknown parameter " + name + (" (takes: " + ", ".join(known) + ")" if known else ""))
    for name, definition in known.items():
        raw = given.get(name)
        raw = definition.get("default") if raw is None else raw
        if raw is None:
            raise ValueError("missing parameter " + name)
        value = str(raw).lower() if isinstance(raw, bool) else _scalar(raw) or str(raw)
        problem = _param_problem(definition, value)
        if problem:
            raise ValueError("parameter " + name + ": expected " + problem + ", got " + _quoted(value))
        values[name] = value
    for name, variable in spec["env"].items():
        if variable not in os.environ:
            raise ValueError("missing environment variable " + variable + " (keyring parameter " + name + ")")
        values[name] = os.environ[variable]
    return values


def _run_client(spec, given, cookie, cookie_file, allow_file, timeout):
    recipe, values = spec["recipe"], _values(spec, given)
    fixed = [u for u in (_static_url(r["url"]) for r in recipe["requests"]) if u]
    hosts = {_host(u) for u in fixed} | set(recipe.get("hosts", []))
    path = cookie_file or os.environ.get("RASTRO_COOKIES")
    path = _expand_user(path) if path else None

    def read_file(name):
        full = _expand_user(name)
        if allow_file is not None and not allow_file(full):
            raise ValueError("file not allowed: " + full)
        with open(full, "rb") as f:
            return os.path.basename(full), f.read()

    def run():
        cookies = []
        if path:
            with open(path, encoding="utf-8") as f:
                cookies = json.load(f)
        jar = _Jar(cookies)
        header, first = cookie if cookie is not None else os.environ.get("COOKIE"), _static_url(recipe["requests"][0]["url"])
        for pair in (header or "").split(";") if first else []:
            if pair.find("=") > 0:
                name, value = pair.split("=", 1)
                jar.cookies.append({"name": name.strip(), "value": value.strip(), "domain": _hostname(first), "hostOnly": True, "path": "/", "secure": False, "expires": -1, "transient": True})
        try:
            return _Replay(recipe, values, jar, lambda host: host in hosts or re.sub(":[0-9]+$", "", host) in hosts, read_file, timeout).run()
        finally:
            # Kept even after a failure: a session the site rotated is the only one left.
            if path and jar.changed:
                jar.save(path)

    if not path:
        return run()
    with _FileLock(path + ".lock"):
        return run()


def _client_main(spec, argv):
    given, cookie, cookie_file, i = {}, None, None, 0
    # A parameter named like one of the client's own options is passed as --param-NAME.
    flags = {p: ("--param-" if p in ("cookie", "cookie-file") else "--") + p for p in spec["params"]}
    while i < len(argv):
        if not argv[i].startswith("--") or i + 1 >= len(argv):
            params = [flags[p] + " <value>" if "default" not in d else "[" + flags[p] + " <value>]" for p, d in spec["params"].items()]
            print(" ".join(["usage: python3", os.path.basename(sys.argv[0]), *params, "[--cookie-file <path>]", "[--cookie <header>]"]), file=sys.stderr)
            return 2
        key, value = argv[i], argv[i + 1]
        i += 2
        if key == "--cookie-file":
            cookie_file = value
        elif key == "--cookie":
            cookie = value
        else:
            given[re.sub("^--(param-)?", "", key)] = value
    try:
        result = _run_client(spec, given, cookie, cookie_file, None, 30.0)
        print(json.dumps(result, indent=2, ensure_ascii=False))
        for note in result["notes"]:
            print("note: " + note, file=sys.stderr)
        return 0
    except (ReplayError, ValueError, OSError) as err:
        print("error: " + str(err), file=sys.stderr)
        if isinstance(err, ReplayError) and err.writes:
            print("writes already sent: " + json.dumps(err.writes) + " (do not retry blindly; no status means no answer came, and it may have been processed)", file=sys.stderr)
        return 1`;
