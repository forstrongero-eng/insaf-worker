import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";

/* ------------------------------------------------------------------ config */
const PORT = Number(process.env.PORT || 8120);
const TOKEN = process.env.WORKER_TOKEN || "";
const PAGE = (process.env.FB_PAGE || "PARTIINSAF").replace(/^\/+|\/+$/g, "");
const SCAN_MIN = Math.max(2, Number(process.env.SCAN_MINUTES || 5));
const DEEPL_KEY = process.env.DEEPL_KEY || "";
const DATA = process.env.DATA_DIR || "/data";
const BASE = "https://www.facebook.com/" + PAGE;

fs.mkdirSync(DATA, { recursive: true });

const state = {
  scanned: 0,
  live: false,
  latest_post: null,
  items: [],
  errors: [],
  next_scan: 0,
  scanning: false,
};

/* ------------------------------------------------------------- translation */
const DEEPL = DEEPL_KEY.includes(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";
let glossaryId = "";
let glossaryHash = "";
const GID_FILE = path.join(DATA, "glossary-id.json");
const savedGid = readJson(GID_FILE, {});
if (savedGid.id) { glossaryId = savedGid.id; glossaryHash = savedGid.hash || ""; }

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  } catch (e) {
    console.error("write failed", file, e.message);
  }
}

const GLOSSARY_FILE = path.join(DATA, "glossary.json");
let glossary = readJson(GLOSSARY_FILE, {});
if (!Object.keys(glossary).length) {
  glossary = readJson("/app/glossary.json", {});
  if (Object.keys(glossary).length) writeJson(GLOSSARY_FILE, glossary);
}

async function api(pathname, method = "GET", body = null) {
  const res = await fetch(DEEPL + pathname, {
    method,
    headers: {
      Authorization: "DeepL-Auth-Key " + DEEPL_KEY,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    throw new Error("DeepL " + res.status + ": " + ((json && json.message) || text).slice(0, 200));
  }
  return json || {};
}

async function ensureGlossary() {
  const entries = Object.entries(glossary).filter(([a, b]) => a && b);
  if (!entries.length || !DEEPL_KEY) return "";

  const hash = Buffer.from(JSON.stringify(entries)).toString("base64").slice(0, 40);

  if (glossaryId && hash === glossaryHash) return glossaryId;

  const lines = entries.map(([a, b]) => a + "\t" + b).join("\n");

  if (glossaryId) {
    try {
      await fetch(DEEPL + "/v2/glossaries/" + encodeURIComponent(glossaryId), {
        method: "DELETE",
        headers: { Authorization: "DeepL-Auth-Key " + DEEPL_KEY },
      });
    } catch {}
    glossaryId = "";
  }

  const created = await api("/v2/glossaries", "POST", {
    name: "insaf-" + hash.slice(0, 12).replace(/[^a-zA-Z0-9]/g, ""),
    source_lang: "ar",
    target_lang: "fr",
    entries: lines,
    entries_format: "tsv",
  });

  glossaryId = created.glossary_id || "";
  glossaryHash = hash;
  writeJson(GID_FILE, { id: glossaryId, hash: glossaryHash });
  writeJson(path.join(DATA, "glossary-created.json"), { id: glossaryId, at: Date.now(), entries: entries.length });

  return glossaryId;
}

async function translate(texts, context) {
  if (!DEEPL_KEY) throw new Error("DeepL key missing");
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t || ""));
  if (!list.length) return [];

  let gid = "";
  try {
    gid = await ensureGlossary();
  } catch (e) {
    console.error("glossary:", e.message);
  }

  /* Fallback when the DeepL glossary quota is exhausted: pin the terms first. */
  let prepared = list;
  if (!gid) {
    const entries = Object.entries(glossary).sort((a, b) => b[0].length - a[0].length);
    prepared = list.map((t) => {
      let out = String(t);
      for (const [ar, fr] of entries) { if (ar && out.includes(ar)) out = out.split(ar).join(' ' + fr + ' '); }
      return out;
    });
  }

  const payload = {
    text: prepared,
    source_lang: "AR",
    target_lang: "FR",
    tag_handling: "html",
    preserve_formatting: true,
    split_sentences: "nonewlines",
  };
  if (gid) payload.glossary_id = gid;
  if (context) payload.context = String(context).slice(0, 4000);

  const data = await api("/v2/translate", "POST", payload);
  return (data.translations || []).map((t) => t.text);
}

/* ----------------------------------------------------------------- scanner */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanTitle(raw) {
  let text = String(raw || "").replace(/\u200e|\u200f/g, "").trim();
  text = text.replace(/^[\d.,KMB\s]+(views|vues|Aufrufe|مشاهدة)\s*·\s*[\d.,KMB\s]+(reactions|réactions|Reaktionen|تفاعل)\s*\|\s*/i, "");
  text = text.replace(/\s*\|\s*(حزب الإنصاف|Parti[^|]*)$/i, "");
  return text.trim();
}

async function withChrome(fn) {
  const port = 9400 + Math.floor(Math.random() * 400);
  const profile = "/tmp/fbscan-" + Date.now();
  const chrome = spawn(
    process.env.CHROME_BIN || "chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-sync",
      "--metrics-recording-only",
      "--hide-scrollbars",
      "--window-size=1400,1000",
      "--remote-debugging-port=" + port,
      "--user-data-dir=" + profile,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  let ws;
  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      try {
        const res = await fetch("http://127.0.0.1:" + port + "/json/list");
        const list = await res.json();
        target = list.find((t) => t.type === "page");
      } catch {}
      if (!target) await sleep(250);
    }
    if (!target) throw new Error("chrome not ready");

    ws = new WebSocket(target.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
    await new Promise((r, j) => {
      ws.once("open", r);
      ws.once("error", j);
    });

    const send = (method, params = {}) => {
      const msgId = ++id;
      return new Promise((resolve, reject) => {
        pending.set(msgId, { resolve, reject });
        ws.send(JSON.stringify({ id: msgId, method, params }));
      });
    };
    const evaluate = async (expression) => {
      const res = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      return res.result ? res.result.value : null;
    };

    await send("Page.enable");
    await send("Runtime.enable");

    const open = async (url, wait = 7000) => {
      await send("Page.navigate", { url });
      await sleep(wait);
    };

    return await fn({ open, evaluate, send });
  } finally {
    try {
      if (ws) ws.close();
    } catch {}
    chrome.kill("SIGKILL");
  }
}

function idsFrom(anchors, kind) {
  const out = [];
  for (const href of anchors || []) {
    const m =
      kind === "reel"
        ? String(href).match(/\/reel\/(\d+)/)
        : String(href).match(new RegExp("(?:" + PAGE + "|100044973376627)/videos/(\\d+)")) || String(href).match(/\/videos\/(\d+)/);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

async function scan() {
  if (state.scanning) return state;
  state.scanning = true;
  const errors = [];
  const cacheFile = path.join(DATA, "details.json");
  const cache = readJson(cacheFile, {});
  const result = { scanned: Math.floor(Date.now() / 1000), live: false, latest_post: null, items: [] };

  try {
    await withChrome(async ({ open, evaluate }) => {
      /* profile */
      try {
        await open(BASE);
        const profile = await evaluate(`(() => {
          const html = document.documentElement.innerHTML;
          const ids = [...html.matchAll(/"post_id":"(\\d+)"/g)].map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i).slice(0, 5);
          const lines = (document.body.innerText || '').split('\\n').map(s => s.trim()).filter(s => s.length > 80 && /[\\u0600-\\u06FF]/.test(s));
          return { live: [ /"is_live_streaming":true/, /"broadcast_status":"LIVE"/, /"is_live":true/, /"is_live_streaming":\s*true/ ].some((re) => re.test(html)), ids, text: lines[0] || '' };
        })()`);
        result.live = !!profile.live;
        if (profile.ids && profile.ids.length) {
          result.latest_post = {
            id: profile.ids[0],
            url: BASE + "/posts/" + profile.ids[0],
            text: String(profile.text || "").slice(0, 600),
          };
        }
      } catch (e) {
        errors.push("profile: " + e.message);
      }

      /* live tab: public even when the profile is gated */
      try {
        await open(BASE + "/live/", 7000);
        const liveFlag = await evaluate(`(() => {
          const html = document.documentElement.innerHTML;
          return [ /"is_live_streaming":true/, /"broadcast_status":"LIVE"/, /"is_live":true/ ].some((re) => re.test(html));
        })()`);
        /* A flag alone is not enough: only a real live video counts. */
        if (liveFlag) {
          const video = await evaluate(`(() => {
            const html = document.documentElement.innerHTML;
            const m = html.match(/\/videos\/(\d+)/) || html.match(/\/reel\/(\d+)/);
            return m ? m[1] : "";
          })()`);
          if (video) {
            result.live = true;
            result.live_url = "https://www.facebook.com/videos/" + video + "/";
          }
        }
      } catch (e) {
        errors.push('live: ' + e.message);
      }

      /* reels */
      let reelIds = [];
      try {
        await open(BASE + "/reels/");
        const anchors = await evaluate("[...document.querySelectorAll('a[href]')].map(a => a.href)");
        reelIds = idsFrom(anchors, "reel").slice(0, 10);
      } catch (e) {
        errors.push("reels: " + e.message);
      }

      /* videos */
      let videoIds = [];
      try {
        await open(BASE + "/videos/");
        for (let i = 0; i < 3; i++) {
          await evaluate("window.scrollBy(0, 1200); true");
          await sleep(1200);
        }
        const anchors = await evaluate("[...document.querySelectorAll('a[href]')].map(a => a.href)");
        videoIds = idsFrom(anchors, "video").slice(0, 10);
      } catch (e) {
        errors.push("videos: " + e.message);
      }

      /* text posts (public page shows the latest one without login) */
      try {
        await open(BASE);
        const rawPosts = await evaluate(`(() => {
          const out = []; const seen = new Set();
          const skip = /comment_id|\/photos\/|\/videos\/|\/reel\/|reply/i;
          document.querySelectorAll('a[href]').forEach((a) => {
            const h = a.getAttribute('href') || '';
            if (skip.test(h)) return;
            let id = '', url = '';
            let m = h.match(/\\/posts\\/(pfbid[\\w]+)/); if (m) { id = m[1]; url = h.split('?')[0]; }
            if (!id) { m = h.match(/\\/posts\\/(\\d+)/); if (m) { id = 'p' + m[1]; url = h.split('?')[0]; } }
            if (!id) { m = h.match(/story_fbid=(\\d+)/); if (m) { id = 's' + m[1]; url = 'https://www.facebook.com/story.php?story_fbid=' + m[1]; } }
            if (!id || seen.has(id)) return;
            seen.add(id);
            const art = a.closest('[role="article"]');
            let text = '';
            let image = '';
            if (art) {
              const lines = (art.innerText || '').split('\\n').map((s) => s.trim()).filter((s) => s.length > 3 && !/^(أعجبني|تعليق|مشاركة|Like|Comment|Share|عرض المزيد|See more|كل التفاعلات|All reactions)$/i.test(s));
              text = lines.slice(0, 12).join('\\n');
              let best = 0;
              art.querySelectorAll('img').forEach((img) => {
                const src = img.src || '';
                if (!src || src.startsWith('data:') || /profile|emoji|icon|logo|\\.svg/i.test(src)) return;
                const w = img.naturalWidth || 0; const hh = img.naturalHeight || 0;
                if (w > 200 && hh > 200 && w * hh > best) { best = w * hh; image = src; }
              });
            }
            out.push({ id, url: url.startsWith('http') ? url : location.origin + url, text, image });
          });
          return out.slice(0, 3);
        })()`);
        result.posts = (rawPosts || []).filter((p) => p.text && p.text.length > 30);
      } catch (e) {
        errors.push('posts: ' + e.message);
      }

      const wanted = [
        ...reelIds.slice(0, 5).map((id) => ({ id, type: "reel" })),
        ...videoIds.slice(0, 5).map((id) => ({ id, type: "video" })),
      ];
      let fetched = 0;

      for (const item of wanted) {
        const key = item.id;
        const url = item.type === "reel" ? "https://www.facebook.com/reel/" + item.id + "/" : BASE + "/videos/" + item.id + "/";

        if (!cache[key]) {
          if (fetched >= 10) continue;
          try {
            await open(url, 5000);
            const meta = await evaluate(`(() => {
              const m = p => (document.querySelector('meta[property="og:' + p + '"]') || {}).content || '';
              return { title: m('title'), description: m('description'), image: m('image') };
            })()`);
            cache[key] = {
              title: cleanTitle(meta.title),
              description: String(meta.description || "").trim(),
              image: String(meta.image || "").replace(/&amp;/g, "&"),
              at: Date.now(),
            };
            fetched++;
          } catch (e) {
            errors.push("detail " + key + ": " + e.message);
            continue;
          }
        }

        result.items.push({
          id: item.id,
          type: item.type,
          url,
          title: cache[key].title,
          description: cache[key].description,
          image: cache[key].image,
        });
      }
    });
  } catch (e) {
    errors.push("scan: " + e.message);
  }

  const keys = Object.keys(cache).sort((a, b) => (cache[b].at || 0) - (cache[a].at || 0));
  for (const k of keys.slice(80)) delete cache[k];
  writeJson(cacheFile, cache);

  state.scanned = result.scanned;
  state.live = result.live;
  state.latest_post = result.latest_post;
  state.items = result.items;
  state.errors = errors;
  state.next_scan = Date.now() + SCAN_MIN * 60000;
  state.scanning = false;

  writeJson(path.join(DATA, "fb-scan.json"), result);
  console.log("[scan]", new Date().toISOString(), "live=" + result.live, "items=" + result.items.length, errors.length ? JSON.stringify(errors) : "");

  return state;
}

/* -------------------------------------------------------------------- http */
function send(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function auth(req) {
  if (!TOKEN) return true;
  return req.headers["x-insaf-token"] === TOKEN;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://worker");

  if (url.pathname === "/" || url.pathname === "/health") {
    return send(res, 200, { ok: true, page: PAGE, scanned: state.scanned, live: state.live, items: state.items.length });
  }

  if (!auth(req)) return send(res, 401, { error: "unauthorized" });

  if (url.pathname === "/fb" && req.method === "GET") {
    return send(res, 200, {
      scanned: state.scanned,
      live: state.live,
      latest_post: state.latest_post,
      items: state.items,
      errors: state.errors,
      next_scan: state.next_scan,
    });
  }

  if (url.pathname === "/scan" && req.method === "POST") {
    const out = await scan();
    return send(res, 200, { scanned: out.scanned, live: out.live, items: out.items.length });
  }

  if (url.pathname === "/translate" && req.method === "POST") {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try {
      const body = JSON.parse(raw || "{}");
      const translations = await translate(body.texts || [], body.context || '');
      return send(res, 200, { translations });
    } catch (e) {
      return send(res, 502, { error: e.message });
    }
  }

  if (url.pathname === "/usage" && req.method === "GET") {
    try {
      const usage = await api("/v2/usage");
      return send(res, 200, usage);
    } catch (e) {
      return send(res, 502, { error: e.message });
    }
  }

  if (url.pathname === "/glossary" && req.method === "GET") {
    return send(res, 200, { entries: Object.keys(glossary).length, id: glossaryId });
  }

  return send(res, 404, { error: "not found" });
});

/* --------------------------------------------------------------- bootstrap */
state.scanned = (readJson(path.join(DATA, "fb-scan.json"), {}) || {}).scanned || 0;
state.live = !!(readJson(path.join(DATA, "fb-scan.json"), {}) || {}).live;
state.items = (readJson(path.join(DATA, "fb-scan.json"), {}) || {}).items || [];

server.listen(PORT, "0.0.0.0", () => {
  console.log("[worker] listening on " + PORT + " page=" + PAGE + " scan=" + SCAN_MIN + "m");
});

setTimeout(() => scan().catch((e) => console.error("scan failed", e.message)), 8000);
setInterval(() => scan().catch((e) => console.error("scan failed", e.message)), SCAN_MIN * 60000);










