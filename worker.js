const PUBLIC_BASE_URL = "https://freeulitkas.zerovpn-sub.workers.dev";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const subToken =
      url.searchParams.get("token") ||
      url.searchParams.get("Id") ||
      url.searchParams.get("id");

    // 1. Выдача подписки (когда есть ?token=...)
    if (subToken && path === "/") {
      const data = await loadData(env);
      const targetToken = (data.meta?.subId || "FreeUlitka").trim();

      if (subToken.toLowerCase() !== targetToken.toLowerCase()) {
        return new Response("Subscription not found", { status: 404 });
      }

      const fixedConfigs = normalizeConfigs(data.configs || []);
      const headers = buildSubHeaders(data.meta || {});
      return new Response(JSON.stringify(fixedConfigs, null, 2), {
        status: 200,
        headers,
      });
    }

    // 2. Админка
    if (path === "/admin" || path === "/admin/") {
      return new Response(renderAdminHTML(PUBLIC_BASE_URL), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 3. API админки (получить / сохранить данные)
    if (path === "/api/admin/data") {
      if (!checkAuth(request, env)) {
        return Response.json({ error: "Неверный пароль" }, { status: 401 });
      }

      if (request.method === "GET") {
        const data = await loadData(env);
        return Response.json(data);
      }

      if (request.method === "POST") {
        const kv = getKV(env);
        if (!kv) {
          return Response.json(
            { error: "Не найден KV binding FREEULITKA_KV. Проверьте Bindings в настройках Worker." },
            { status: 500 }
          );
        }

        let body;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: "Некорректный JSON запроса" }, { status: 400 });
        }

        const rawConfigs = Array.isArray(body.configs) ? body.configs : [];
        const normalized = normalizeConfigs(rawConfigs);

        const payload = {
          meta: {
            subId: String(body.meta?.subId || "FreeUlitka").trim(),
            title: String(body.meta?.title || "FREEULITKA ⚡️").trim(),
            description: String(body.meta?.description || "VPN Subscription").trim(),
            tariff: String(body.meta?.tariff || "VIP").trim(),
            deviceLimit: String(body.meta?.deviceLimit || "5").trim(),
            expireDays: Number(body.meta?.expireDays ?? 30),
            updateInterval: Number(body.meta?.updateInterval ?? 12),
          },
          configs: normalized,
        };

        await kv.put("sub_data", JSON.stringify(payload));
        return Response.json({
          ok: true,
          count: normalized.length,
          data: payload,
        });
      }

      return new Response("Method Not Allowed", { status: 405 });
    }

    // 4. Главная страница (если нет /admin и нет ?token=...)
    const data = await loadData(env);
    const subUrl = `${PUBLIC_BASE_URL}/?token=${encodeURIComponent(data.meta?.subId || "FreeUlitka")}`;
    return new Response(renderPublicHTML(subUrl, data.meta?.title || "FREEULITKA ⚡️"), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};

/* ---------------- ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ---------------- */

function getKV(env) {
  return env.FREEULITKA_KV || env.KV_BINDING || env.KV || null;
}

function checkAuth(request, env) {
  const adminPass = env.ADMIN_PASS || "admin123";
  const authHeader = request.headers.get("X-Admin-Pass") || "";
  return authHeader === adminPass;
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function loadData(env) {
  const fallback = {
    meta: {
      subId: "FreeUlitka",
      title: "FREEULITKA ⚡️",
      description: "Оптимизированный VPN",
      tariff: "VIP",
      deviceLimit: "5",
      expireDays: 30,
      updateInterval: 12,
    },
    configs: [],
  };

  const kv = getKV(env);
  if (!kv) return fallback;
  const raw = await kv.get("sub_data");
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return {
      meta: { ...fallback.meta, ...(parsed.meta || {}) },
      configs: Array.isArray(parsed.configs) ? parsed.configs : [],
    };
  } catch {
    return fallback;
  }
}

function normalizeConfigs(list) {
  const flat = [];
  for (const item of list) {
    if (Array.isArray(item)) {
      for (const sub of item) {
        if (sub && typeof sub === "object") flat.push(structuredClone(sub));
      }
    } else if (item && typeof item === "object") {
      flat.push(structuredClone(item));
    }
  }

  return flat.map((cfg, idx) => {
    const newTag = `proxy-${idx}`;
    let oldProxyTag = null;

    if (Array.isArray(cfg.outbounds)) {
      for (const ob of cfg.outbounds) {
        if (ob && ob.protocol !== "freedom" && ob.protocol !== "blackhole") {
          oldProxyTag = ob.tag || "proxy";
          ob.tag = newTag;
          break;
        }
      }
    }

    if (cfg.routing && Array.isArray(cfg.routing.rules)) {
      for (const rule of cfg.routing.rules) {
        if (!rule || typeof rule !== "object") continue;
        if (
          rule.outboundTag &&
          rule.outboundTag !== "direct" &&
          rule.outboundTag !== "block"
        ) {
          if (!oldProxyTag || rule.outboundTag === oldProxyTag || /^proxy(-\d+)?$/.test(rule.outboundTag)) {
            rule.outboundTag = newTag;
          }
        }
      }
    }

    if (cfg.burstObservatory && typeof cfg.burstObservatory === "object") {
      cfg.burstObservatory.subjectSelector = [newTag];
    }

    if (!cfg.meta || typeof cfg.meta !== "object") {
      cfg.meta = { description: "Оптимизирован" };
    }

    return cfg;
  });
}

function buildSubHeaders(meta) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expireSec =
    meta.expireDays && Number(meta.expireDays) > 0
      ? nowSec + Number(meta.expireDays) * 86400
      : 0;

  const fullDesc = `${meta.description || ""} | Тариф: ${meta.tariff || "-"} | Устройств: ${meta.deviceLimit || "-"}`.trim();

  return {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "profile-title": "base64:" + toBase64Utf8(meta.title || "FREEULITKA ⚡️"),
    "announce": "base64:" + toBase64Utf8(fullDesc),
    "profile-update-interval": String(meta.updateInterval || 12),
    "subscription-userinfo": `upload=0; download=0; total=0; expire=${expireSec}`,
    "x-tariff-b64": toBase64Utf8(meta.tariff || ""),
    "x-device-limit-b64": toBase64Utf8(meta.deviceLimit || ""),
    "x-expire-days": String(meta.expireDays ?? 0),
    "Access-Control-Allow-Origin": "*",
  };
}

function renderPublicHTML(subUrl, pageTitle) {
  const safeTitle = String(pageTitle).replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const safeUrl = String(subUrl).replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root {
    --bg1: #05070f;
    --bg2: #0a1226;
    --bg3: #0d1b3a;
    --accent: #3b82f6;
    --accent2: #22d3ee;
    --text: #e6edf7;
    --muted: #8a97ad;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: "Inter", system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    color: var(--text);
    background:
      radial-gradient(1000px 700px at 15% 0%, #0f2a5e 0%, transparent 60%),
      radial-gradient(900px 600px at 85% 100%, #06304a 0%, transparent 55%),
      linear-gradient(160deg, var(--bg1), var(--bg2) 50%, var(--bg3));
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .orb {
    position: fixed;
    border-radius: 50%;
    filter: blur(70px);
    opacity: 0.5;
    pointer-events: none;
    animation: float 16s ease-in-out infinite;
    z-index: 0;
  }
  .orb.a { width: 460px; height: 460px; background: #1d4ed8; top: -140px; left: -140px; }
  .orb.b { width: 400px; height: 400px; background: #0891b2; bottom: -160px; right: -120px; animation-delay: -6s; }
  .orb.c { width: 320px; height: 320px; background: #2563eb; top: 45%; left: 62%; animation-delay: -10s; }
  @keyframes float {
    0%,100% { transform: translate3d(0,0,0) scale(1); }
    50% { transform: translate3d(30px,-30px,0) scale(1.08); }
  }
  .content {
    position: relative;
    z-index: 1;
    text-align: center;
    padding: 20px;
    perspective: 1200px;
    width: 100%;
    max-width: 900px;
  }
  h1 {
    margin: 0;
    font-size: clamp(44px, 11vw, 110px);
    font-weight: 900;
    letter-spacing: 6px;
    background: linear-gradient(135deg, #60a5fa 0%, #22d3ee 50%, #3b82f6 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    text-shadow:
      0 12px 50px rgba(59,130,246,0.45),
      0 0 90px rgba(34,211,238,0.25);
    transition: transform .4s ease, filter .4s ease;
    animation: pulse 3.2s ease-in-out infinite;
  }
  h1:hover { transform: rotateX(9deg) scale(1.04); filter: brightness(1.18); }
  @keyframes pulse {
    0%,100% { filter: brightness(1); }
    50% { filter: brightness(1.14); }
  }
  .sub {
    margin-top: 14px;
    font-size: 13px;
    color: var(--muted);
    letter-spacing: 5px;
    text-transform: uppercase;
    font-weight: 600;
  }
  .badge-wrap {
    position: relative;
    z-index: 1;
    margin-top: 64px;
    width: 100%;
    max-width: 720px;
    padding: 0 20px;
  }
  .badge {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 14px 14px 14px 20px;
    border-radius: 18px;
    background: linear-gradient(145deg, rgba(20,40,80,0.75), rgba(8,20,45,0.85));
    border: 1px solid rgba(96,165,250,0.28);
    backdrop-filter: blur(22px) saturate(140%);
    -webkit-backdrop-filter: blur(22px) saturate(140%);
    box-shadow:
      0 24px 60px rgba(0,0,0,0.55),
      0 0 0 1px rgba(255,255,255,0.03) inset,
      inset 0 1px 0 rgba(255,255,255,0.10);
    transform: perspective(1000px) rotateX(0deg);
    transition: transform .35s ease, box-shadow .35s ease, border-color .35s ease;
  }
  .badge:hover {
    transform: perspective(1000px) rotateX(4deg) translateY(-4px);
    border-color: rgba(34,211,238,0.55);
    box-shadow:
      0 34px 80px rgba(0,0,0,0.6),
      0 0 40px rgba(34,211,238,0.18),
      inset 0 1px 0 rgba(255,255,255,0.14);
  }
  .badge .dot {
    width: 10px; height: 10px; border-radius: 50%;
    background: #22d3ee;
    box-shadow: 0 0 12px #22d3ee, 0 0 24px rgba(34,211,238,0.6);
    flex-shrink: 0;
    animation: blink 2s ease-in-out infinite;
  }
  @keyframes blink { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
  .badge .url {
    flex: 1;
    text-align: left;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 13px;
    color: #cfe4ff;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: all;
  }
  .badge .copy-btn {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 11px 18px;
    border-radius: 12px;
    border: none;
    cursor: pointer;
    font-weight: 700;
    font-size: 13px;
    color: #04101f;
    background: linear-gradient(135deg, #60a5fa, #22d3ee);
    box-shadow: 0 10px 26px rgba(34,211,238,0.4);
    transition: transform .15s ease, filter .2s ease, box-shadow .2s ease;
  }
  .badge .copy-btn:hover { transform: translateY(-2px); filter: brightness(1.08); box-shadow: 0 14px 32px rgba(34,211,238,0.55); }
  .badge .copy-btn:active { transform: translateY(0) scale(.97); }
  .badge .copy-btn.copied { background: linear-gradient(135deg, #22c55e, #4ade80); box-shadow: 0 10px 26px rgba(34,197,94,0.45); }
  .toast {
    position: fixed;
    left: 50%;
    bottom: 34px;
    transform: translateX(-50%) translateY(20px);
    background: rgba(15,30,60,0.95);
    border: 1px solid rgba(34,211,238,0.4);
    color: #cfe4ff;
    padding: 10px 18px;
    border-radius: 12px;
    font-size: 13px;
    opacity: 0;
    pointer-events: none;
    transition: opacity .25s ease, transform .25s ease;
    z-index: 10;
    backdrop-filter: blur(14px);
  }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  @media (max-width: 560px) {
    .badge { flex-wrap: wrap; padding: 14px; }
    .badge .url { flex-basis: 100%; white-space: normal; word-break: break-all; }
    .badge .copy-btn { width: 100%; justify-content: center; }
    h1 { letter-spacing: 3px; }
  }
</style>
</head>
<body>
  <div class="orb a"></div>
  <div class="orb b"></div>
  <div class="orb c"></div>
  <div class="content">
    <h1>${safeTitle}</h1>
    <div class="sub">VPN · Subscription</div>
  </div>
  <div class="badge-wrap">
    <div class="badge">
      <span class="dot"></span>
      <span class="url" id="subUrl">${safeUrl}</span>
      <button class="copy-btn" id="copyBtn" onclick="copySub()">
        <span>📋</span><span>Скопировать</span>
      </button>
    </div>
  </div>
  <div class="toast" id="toast">Ссылка скопирована ✓</div>
<script>
  async function copySub() {
    const url = document.getElementById("subUrl").textContent.trim();
    const btn = document.getElementById("copyBtn");
    const toast = document.getElementById("toast");
    try { await navigator.clipboard.writeText(url); } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = url; document.body.appendChild(ta); ta.select();
      document.execCommand("copy"); ta.remove();
    }
    btn.classList.add("copied");
    btn.innerHTML = '<span>✅</span><span>Скопировано</span>';
    toast.classList.add("show");
    setTimeout(() => {
      btn.classList.remove("copied");
      btn.innerHTML = '<span>📋</span><span>Скопировать</span>';
      toast.classList.remove("show");
    }, 1800);
  }
</script>
</body>
</html>`;
}

function renderAdminHTML(baseUrl) {
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FREEULITKA — Admin</title>
<style>
  :root { --bg:#070d1c; --card:#0f1930; --line:#1f3158; --acc:#22d3ee; --txt:#e6edf7; --mut:#8a97ad; --ok:#22c55e; --err:#ef4444; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: Inter, system-ui, sans-serif; background: var(--bg); color: var(--txt); padding: 20px; }
  .wrap { max-width: 960px; margin: 0 auto; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 16px; padding: 20px; margin-bottom: 18px; }
  h1 { margin: 0 0 6px; font-size: 24px; color: var(--acc); }
  h2 { margin: 0 0 14px; font-size: 16px; color: #b7d7ff; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
  label { display:block; font-size: 12px; color: var(--mut); margin-bottom: 5px; }
  input, textarea {
    width: 100%; background: #081022; border: 1px solid var(--line); border-radius: 10px;
    color: var(--txt); padding: 10px 12px; font-size: 13px; font-family: ui-monospace, Menlo, monospace;
  }
  input { font-family: inherit; }
  textarea { min-height: 180px; resize: vertical; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top: 12px; }
  button {
    border:none; border-radius:10px; padding:10px 16px; font-weight:700; cursor:pointer;
    background: linear-gradient(135deg,#3b82f6,#22d3ee); color:#04101f; font-size:13px;
  }
  button.sec { background:#1a2a4d; color:#cfe4ff; }
  button.del { background:#3f1d24; color:#fca5a5; padding:6px 10px; font-size:12px; }
  .key-item { border:1px dashed var(--line); border-radius:12px; padding:12px; margin-bottom:12px; background:#0b1326; }
  .key-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:13px; color:#93c5fd; }
  .msg { margin-top:10px; font-size:13px; }
  .ok { color: var(--ok); } .err { color: var(--err); }
  .hidden { display:none; }
  .sub-box { font-family: ui-monospace, monospace; background:#081022; padding:10px 12px; border-radius:10px; border:1px solid var(--line); word-break:break-all; color:#7dd3fc; }
</style>
</head>
<body>
<div class="wrap">
  <h1>FREEULITKA Admin ⚡️</h1>

  <div class="card" id="loginCard">
    <h2>Вход в панель</h2>
    <label>Пароль администратора (ADMIN_PASS)</label>
    <input type="password" id="passInput" placeholder="Введите пароль..." />
    <div class="row">
      <button onclick="login()">Войти</button>
    </div>
    <div class="msg err" id="loginMsg"></div>
  </div>

  <div id="panel" class="hidden">
    <div class="card">
      <h2>Параметры подписки (кодируются в Base64 для Happ / Incy)</h2>
      <div class="grid">
        <div><label>Токен подписки (?token=...)</label><input id="subId" /></div>
        <div><label>Название</label><input id="title" /></div>
        <div><label>Описание</label><input id="description" /></div>
        <div><label>Тариф</label><input id="tariff" /></div>
        <div><label>Лимит устройств</label><input id="deviceLimit" /></div>
        <div><label>Срок (дней, 0 = безлимит)</label><input type="number" id="expireDays" /></div>
        <div><label>Интервал обновления (ч)</label><input type="number" id="updateInterval" /></div>
      </div>
      <div style="margin-top:14px">
        <label>Ссылка подписки</label>
        <div class="sub-box" id="subLinkPreview"></div>
      </div>
    </div>

    <div class="card">
      <div class="key-head" style="margin-bottom:14px">
        <h2 style="margin:0">JSON-конфиги (vless, vmess и т.д.)</h2>
        <button class="sec" onclick="addKeyBox('')">+ Добавить ещё JSON</button>
      </div>
      <div id="keysContainer"></div>
      <div class="row">
        <button onclick="saveAll()">💾 Сохранить и исправить теги</button>
        <button class="sec" onclick="copyPreview()">📋 Скопировать ссылку подписки</button>
      </div>
      <div class="msg" id="saveMsg"></div>
    </div>
  </div>
</div>

<script>
let adminPass = sessionStorage.getItem("fu_pass") || "";
const baseUrl = "${baseUrl}";

if (adminPass) tryLoad();

async function login() {
  adminPass = document.getElementById("passInput").value;
  await tryLoad();
}

async function tryLoad() {
  const res = await fetch("/api/admin/data", { headers: { "X-Admin-Pass": adminPass } });
  if (!res.ok) {
    document.getElementById("loginMsg").textContent = "Неверный пароль";
    return;
  }
  sessionStorage.setItem("fu_pass", adminPass);
  const data = await res.json();
  document.getElementById("loginCard").classList.add("hidden");
  document.getElementById("panel").classList.remove("hidden");

  const m = data.meta || {};
  document.getElementById("subId").value = m.subId || "FreeUlitka";
  document.getElementById("title").value = m.title || "FREEULITKA ⚡️";
  document.getElementById("description").value = m.description || "";
  document.getElementById("tariff").value = m.tariff || "";
  document.getElementById("deviceLimit").value = m.deviceLimit || "";
  document.getElementById("expireDays").value = m.expireDays ?? 30;
  document.getElementById("updateInterval").value = m.updateInterval ?? 12;
  updateLink();

  const box = document.getElementById("keysContainer");
  box.innerHTML = "";
  const cfgs = Array.isArray(data.configs) ? data.configs : [];
  if (cfgs.length === 0) addKeyBox("");
  else cfgs.forEach(c => addKeyBox(JSON.stringify(c, null, 2)));
}

function updateLink() {
  const token = encodeURIComponent(document.getElementById("subId").value.trim() || "FreeUlitka");
  document.getElementById("subLinkPreview").textContent = baseUrl + "/?token=" + token;
}
document.addEventListener("input", e => { if (e.target.id === "subId") updateLink(); });

function addKeyBox(value) {
  const box = document.getElementById("keysContainer");
  const idx = box.children.length;
  const div = document.createElement("div");
  div.className = "key-item";
  div.innerHTML = \`
    <div class="key-head">
      <span>Конфиг #\${idx + 1} (авто-тег станет proxy-\${idx})</span>
      <button class="del" onclick="this.closest('.key-item').remove(); renumber();">Удалить</button>
    </div>
    <textarea placeholder="Вставьте JSON конфиг (vless, vmess, trojan, ss) или массив JSON...">\${value.replace(/</g,"&lt;")}</textarea>
  \`;
  box.appendChild(div);
}

function renumber() {
  document.querySelectorAll("#keysContainer .key-item").forEach((el, i) => {
    el.querySelector(".key-head span").textContent = "Конфиг #" + (i + 1) + " (авто-тег станет proxy-" + i + ")";
  });
}

function cleanJson(str) {
  return str.replace(/,\\s*([}\\]])/g, "$1").trim();
}

async function saveAll() {
  const msg = document.getElementById("saveMsg");
  msg.className = "msg";
  const textareas = document.querySelectorAll("#keysContainer textarea");
  const configs = [];

  for (let i = 0; i < textareas.length; i++) {
    const raw = cleanJson(textareas[i].value);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      configs.push(parsed);
    } catch (e) {
      msg.className = "msg err";
      msg.textContent = "Ошибка JSON в блоке #" + (i + 1) + ": " + e.message;
      return;
    }
  }

  const payload = {
    meta: {
      subId: document.getElementById("subId").value.trim() || "FreeUlitka",
      title: document.getElementById("title").value.trim(),
      description: document.getElementById("description").value.trim(),
      tariff: document.getElementById("tariff").value.trim(),
      deviceLimit: document.getElementById("deviceLimit").value.trim(),
      expireDays: Number(document.getElementById("expireDays").value || 0),
      updateInterval: Number(document.getElementById("updateInterval").value || 12),
    },
    configs
  };

  const res = await fetch("/api/admin/data", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Pass": adminPass },
    body: JSON.stringify(payload)
  });

  const out = await res.json();
  if (!res.ok) {
    msg.className = "msg err";
    msg.textContent = out.error || "Ошибка сохранения";
    return;
  }

  const box = document.getElementById("keysContainer");
  box.innerHTML = "";
  (out.data.configs || []).forEach(c => addKeyBox(JSON.stringify(c, null, 2)));
  updateLink();

  msg.className = "msg ok";
  msg.textContent = "Сохранено! Нормализовано конфигов: " + out.count;
}

function copyPreview() {
  navigator.clipboard.writeText(document.getElementById("subLinkPreview").textContent.trim());
}
</script>
</body>
</html>`;
}
