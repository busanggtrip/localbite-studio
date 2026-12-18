// Vercel Node.js Serverless Function
// 매장 정보(상호명·카테고리·위치·영업시간·특징·메뉴)를 실제 번역 엔진으로 번역해 반환합니다.
//
//   POST /api/translate
//   { "lang": "en" | "ja" | "zh",
//     "store": { name, category, location, hours, feature, menus: [{ name, price, desc }] } }
//
//   → { ok: true, data: { name, category, location, hours, feature, menus: [{ name, price, desc }] } }
//
// 번역 엔진: Google 공개 번역 엔드포인트(무료, API 키 불필요).
// 여러 문자열을 한 번에 보낼 때 줄이 밀리지 않도록 [[LB0]] 형태의 고유 마커로 묶어 보내고,
// 응답에서 마커 개수가 맞지 않으면 개별 호출로 자동 재시도합니다.

const SUPPORTED_LANGS = new Set(["en", "ja", "zh"]);

const TARGET_LANG = {
  en: "en",
  ja: "ja",
  zh: "zh-TW", // 번체 중국어
};

// 마커가 깨졌거나 응답이 막혔을 때 순서대로 시도하는 엔드포인트
const ENGINE_HOSTS = [
  "https://translate.googleapis.com",
  "https://clients5.google.com",
  "https://translate.google.com",
];

const MAX_ITEMS_PER_REQUEST = 8;
const MAX_CHARS_PER_REQUEST = 900;
const FETCH_TIMEOUT_MS = 8000;

const CACHE_TTL_MS = 1000 * 60 * 60; // 1시간
const CACHE_MAX_ENTRIES = 800;
const textCache = new Map(); // `${tl}\u0000${text}` → { value, exp }

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MARKER_RE = /\[\[\s*LB\s*(\d+)\s*\]\]/g;

class TranslateError extends Error {
  constructor(message, code = "translate_failed") {
    super(message);
    this.name = "TranslateError";
    this.code = code;
  }
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---- 번역 엔진 호출 ----

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json,text/plain,*/*",
        "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
      },
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new TranslateError(`엔진 응답 오류 (HTTP ${res.status})`, "engine_http_error");
    }
    try {
      return JSON.parse(text);
    } catch {
      // 구글 트래픽 차단 페이지("Sorry...") 등 HTML 응답
      throw new TranslateError("엔진이 HTML 응답을 반환했습니다.", "engine_blocked");
    }
  } finally {
    clearTimeout(timer);
  }
}

function flattenSingleResult(json) {
  // translate_a/single 응답: [[["번역문","원문",...],[...]], null, "ko", ...]
  if (!Array.isArray(json) || !Array.isArray(json[0])) return "";
  return json[0]
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : ""))
    .join("");
}

async function translateRawOnce(text, tl, host) {
  const url =
    `${host}/translate_a/single?client=gtx&sl=ko&dt=t&tl=${encodeURIComponent(tl)}` +
    `&q=${encodeURIComponent(text)}`;
  const json = await fetchJson(url);
  const out = flattenSingleResult(json);
  if (!out && text.trim()) {
    throw new TranslateError("번역 결과가 비어 있습니다.", "engine_empty");
  }
  return out;
}

// 한 문자열을 엔진들에 순서대로 시도
async function translateOne(text, tl) {
  const src = String(text ?? "").trim();
  if (!src) return "";

  const cacheKey = `${tl}\u0000${src}`;
  const hit = textCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return hit.value;

  let lastError = null;
  for (const host of ENGINE_HOSTS) {
    try {
      const value = await translateRawOnce(src, tl, host);
      if (value) {
        storeCache(cacheKey, value);
        return value;
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new TranslateError("번역에 실패했습니다.");
}

function storeCache(key, value) {
  if (textCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = textCache.keys().next();
    if (!oldest.done) textCache.delete(oldest.value);
  }
  textCache.set(key, { value, exp: Date.now() + CACHE_TTL_MS });
}

// 마커로 묶은 응답을 1:1로 쪼갬 (마커 개수/순서가 맞지 않으면 null)
function splitByMarkers(joined, expectedCount) {
  const matches = [...String(joined).matchAll(MARKER_RE)];
  if (matches.length !== expectedCount) return null;

  const out = new Array(expectedCount).fill("");
  for (let i = 0; i < matches.length; i++) {
    const idx = Number(matches[i][1]);
    if (idx !== i) return null; // 순서가 어긋남
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : joined.length;
    out[i] = joined.slice(start, end).trim();
  }
  return out;
}

function chunkList(list, maxChars = MAX_CHARS_PER_REQUEST) {
  const chunks = [];
  let current = [];
  let chars = 0;
  for (const item of list) {
    const size = item.length + 12;
    if (current.length && (current.length >= MAX_ITEMS_PER_REQUEST || chars + size > maxChars)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(item);
    chars += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function translateChunk(items, tl, stats, inline) {
  const glue = inline ? " " : "\n";

  if (items.length === 1) {
    try {
      const one = await translateOne(items[0], tl);
      stats.ok += 1;
      return [one];
    } catch {
      stats.fail += 1;
      return [items[0]];
    }
  }

  // 한 줄에 이어 붙이면(inline) 앞뒤 항목이 문맥이 되어 메뉴명 같은 짧은 단어 번역이 훨씬 자연스러워집니다.
  const joined = items.map((s, i) => `[[LB${i}]] ${s}`).join(glue);

  try {
    const translated = await translateOne(joined, tl);
    const parts = splitByMarkers(translated, items.length);
    if (parts) {
      stats.ok += items.length;
      return parts;
    }
  } catch {
    // 아래에서 개별 호출로 재시도
  }

  // 마커가 깨졌거나 묶음 번역이 실패한 경우: 개별 호출로 정확한 1:1 매칭 보장
  return Promise.all(
    items.map(async (s) => {
      try {
        const one = await translateOne(s, tl);
        stats.ok += 1;
        return one;
      } catch {
        stats.fail += 1;
        return s;
      }
    })
  );
}

// 문자열 배열 → 같은 길이의 번역 배열 (중복 문자열은 한 번만 호출)
async function translateMany(texts, tl, options = {}) {
  const inline = !!options.inline;
  const unique = [...new Set(texts.map((t) => String(t ?? "").trim()).filter(Boolean))];
  if (!unique.length) return texts.map(() => "");

  const translatedMap = new Map();
  const stats = { ok: 0, fail: 0 };

  const chunks = chunkList(unique, inline ? 380 : MAX_CHARS_PER_REQUEST);
  const chunkResults = await Promise.all(
    chunks.map((chunk) => translateChunk(chunk, tl, stats, inline))
  );

  chunkResults.flat().forEach((value, i) => {
    translatedMap.set(unique[i], value);
  });

  // 한 줄도 번역되지 않았다면 성공으로 돌려주지 않습니다 (원문 그대로 = 번역 실패)
  if (unique.length && stats.ok === 0) {
    throw new TranslateError("번역 엔진이 모든 요청을 거부했습니다.", "engine_blocked");
  }
  if (stats.fail) console.warn(`[translate] ${stats.fail}개 문자열 번역 실패(원문 유지)`);

  return texts.map((t) => {
    const src = String(t ?? "").trim();
    if (!src) return "";
    return translatedMap.get(src) ?? src;
  });
}

// ---- 가격 표기 ----

// "38,000원" 같은 숫자/통화 문자열은 엔진에 맡기지 않고 언어별 통화 표기로 바꿉니다.
// 변환 대상이 아니면 null을 돌려주고, 그때만 번역합니다.
function localizePrice(price, lang) {
  const p = String(price ?? "").trim();
  if (!p) return "";
  if (!/\d/.test(p)) return null; // "가격 변동" 등 글자 가격 → 번역 대상
  if (!/^[\s\d,.\-~+원₩]*$/.test(p)) return null;

  if (!/[원₩]/.test(p)) return p; // 숫자만 있으면 그대로

  const amount = p.replace(/[원₩]/g, "").replace(/\s+/g, " ").trim();
  const suffix = { en: " KRW", ja: "ウォン", zh: "韓元" }[lang] || "";
  return amount + suffix;
}

function toText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function normalizeMenus(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 80).map((m) => ({
    name: toText(m && m.name),
    price: toText(m && m.price),
    desc: toText(m && m.desc),
  }));
}

// ---- 핸들러 ----

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 200;
    res.setHeader("Content-Length", "0");
    res.end();
    return;
  }

  if (req.method === "GET") {
    return sendJson(res, 200, {
      ok: true,
      service: "localbite-translate",
      usage: 'POST { "lang": "en" | "ja" | "zh", "store": { ... } }',
    });
  }

  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "POST 요청만 지원합니다." });
  }

  const body = await readJsonBody(req);
  if (!body || typeof body !== "object") {
    return sendJson(res, 400, { ok: false, error: "요청 본문(JSON)을 읽지 못했습니다." });
  }

  const lang = toText(body.lang).toLowerCase();
  if (!SUPPORTED_LANGS.has(lang)) {
    return sendJson(res, 400, { ok: false, error: 'lang은 "en", "ja", "zh" 중 하나여야 합니다.' });
  }

  const store = body.store && typeof body.store === "object" ? body.store : null;
  if (!store) {
    return sendJson(res, 400, { ok: false, error: "store 객체가 필요합니다." });
  }

  const tl = TARGET_LANG[lang];

  const source = {
    name: toText(store.name),
    category: toText(store.category),
    location: toText(store.location),
    hours: toText(store.hours),
    feature: toText(store.feature),
    menus: normalizeMenus(store.menus),
  };

  const hasSomething =
    !!(source.name || source.category || source.location || source.hours || source.feature) ||
    source.menus.some((m) => m.name || m.price || m.desc);

  if (!hasSomething) {
    return sendJson(res, 200, {
      ok: true,
      engine: "none",
      data: { ...source, menus: [] },
    });
  }

  // 번역이 필요한 문자열 수집 (가격은 규칙 변환 우선)
  const priceByIndex = source.menus.map((m) => localizePrice(m.price, lang));
  const fieldTexts = [source.name, source.category, source.location, source.hours, source.feature];
  const nameTexts = source.menus.map((m) => m.name);
  const descTexts = source.menus.map((m) => m.desc);
  const priceTexts = source.menus.map((m, i) => (priceByIndex[i] === null ? m.price : ""));

  let fields, names, descs, prices;
  try {
    [fields, names, descs, prices] = await Promise.all([
      translateMany(fieldTexts, tl),
      translateMany(nameTexts, tl, { inline: true }), // 메뉴명은 한 줄로 이어 보내 문맥을 살립니다
      translateMany(descTexts, tl),
      translateMany(priceTexts, tl, { inline: true }),
    ]);
  } catch (err) {
    console.error("[translate]", err);
    const message =
      err && err.code === "engine_blocked"
        ? "번역 엔진이 요청을 잠시 제한했습니다. 잠시 후 다시 시도해 주세요."
        : "번역 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.";
    return sendJson(res, 502, { ok: false, error: message });
  }

  const menus = source.menus.map((m, i) => ({
    name: names[i] || m.name,
    price: priceByIndex[i] === null ? (prices[i] || m.price) : priceByIndex[i],
    desc: descs[i] || m.desc,
  }));

  const data = {
    name: fields[0] || source.name,
    category: fields[1] || source.category,
    location: fields[2] || source.location,
    hours: fields[3] || source.hours,
    feature: fields[4] || source.feature,
    menus,
  };

  return sendJson(res, 200, { ok: true, engine: "google-gtx", data });
}

export { localizePrice, splitByMarkers };
