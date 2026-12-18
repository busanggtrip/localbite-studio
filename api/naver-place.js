// Vercel Node.js Serverless Function
// 네이버 플레이스 링크(단축 URL / 지도 URL / 모바일 플레이스 URL)를 받아
// 매장명·카테고리·주소·영업시간·특징·메뉴를 추출해 JSON으로 반환합니다.
//
//   GET  /api/naver-place?url=https://naver.me/...
//   POST /api/naver-place   { "url": "https://..." }

const MOBILE_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

const BASE_HEADERS = {
  "User-Agent": MOBILE_SAFARI_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
  Referer: "https://m.place.naver.com/",
};

const PLACE_PATH_TYPES =
  "place|restaurant|cafe|bar|pub|hotel|motel|pension|guesthouse|hostel|hospital|pharmacy|hairshop|nail|skin|beauty|gym|fitness|academy|school|store|shop|tour|attraction|activity|campsite|bestseller|etc";

const DAY_ORDER = ["월", "화", "수", "목", "금", "토", "일"];

class UserFacingError extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = "UserFacingError";
    this.status = status;
  }
}

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function isAllowedNaverHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "naver.me" || h.endsWith(".naver.me") || h === "naver.com" || h.endsWith(".naver.com");
}

function normalizeInputUrl(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = "https://" + s.replace(/^\/+/, "");
  return s;
}

// URL에서 { id, type } 추출. 예: /place/193024519, /restaurant/193024519, /cafe/193024519
export function extractPlaceIdFromUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const pathname = parsed.pathname || "";
  let m = pathname.match(new RegExp(`/(${PLACE_PATH_TYPES})/(\\d{4,})(?:/|$)`, "i"));
  if (m) return { id: m[2], type: m[1].toLowerCase() };

  // map.naver.com/p/entry/place/{id} 같은 경로에서 숫자만 있는 경우
  m = pathname.match(/\/(\d{5,})(?:\/|$)/);
  if (m) return { id: m[1], type: null };

  // 쿼리 파라미터 fallback (예: appLink.naver?pinId=...&id=...)
  const host = parsed.hostname.toLowerCase();
  const looksLikePlace =
    host.includes("map.naver") || host.includes("place.naver") || /\/place\b|\/entry\b/.test(pathname);
  if (looksLikePlace) {
    for (const key of ["placeId", "place_id", "pinId", "id"]) {
      const v = parsed.searchParams.get(key);
      if (v && /^\d{4,}$/.test(v)) return { id: v, type: null };
    }
  }
  return null;
}

function extractPlaceIdFromText(text) {
  if (!text) return null;
  const m = String(text).match(
    new RegExp(`/(?:${PLACE_PATH_TYPES})/(\\d{4,})(?:[/?#"']|$)`, "i")
  );
  if (m) return { id: m[1], type: null };
  return null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = typeof AbortSignal !== "undefined" && AbortSignal.timeout
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  return fetch(url, { ...options, signal: controller });
}

// naver.me 단축 URL은 리다이렉트를 직접 따라가며 Location 헤더에서 플레이스 ID를 찾는다.
// (모바일 UA로 끝까지 따라가면 m.map.naver.com/appLink 로 튀어 ID가 경로에서 사라질 수 있음)
async function resolveNaverUrl(inputUrl) {
  let current = inputUrl;
  for (let hop = 0; hop < 6; hop++) {
    const found = extractPlaceIdFromUrl(current);
    if (found) return { ...found, resolvedUrl: current };

    let parsed;
    try {
      parsed = new URL(current);
    } catch {
      break;
    }
    if (!isAllowedNaverHost(parsed.hostname)) {
      throw new UserFacingError("네이버 플레이스 링크(naver.me, map.naver.com, m.place.naver.com)만 지원합니다.", 400);
    }

    let res;
    try {
      res = await fetchWithTimeout(current, { redirect: "manual", headers: BASE_HEADERS });
    } catch (e) {
      throw new UserFacingError(`링크를 확인하지 못했습니다: ${e && e.message ? e.message : e}`, 422);
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      try {
        if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
      } catch {}
      if (!loc) break;
      let next;
      try {
        next = new URL(loc, current).toString();
      } catch {
        break;
      }
      const foundNext = extractPlaceIdFromUrl(next);
      if (foundNext) return { ...foundNext, resolvedUrl: next };
      current = next;
      continue;
    }

    // 200 응답 본문에 플레이스 링크가 박혀 있는 경우 (자바스크립트 리다이렉트 등)
    let text = "";
    try {
      text = await res.text();
    } catch {}
    const fromBody = extractPlaceIdFromUrl(current) || extractPlaceIdFromText(text);
    if (fromBody) return { ...fromBody, resolvedUrl: current };
    break;
  }

  const finalFound = extractPlaceIdFromUrl(current);
  if (finalFound) return { ...finalFound, resolvedUrl: current };
  throw new UserFacingError(
    "링크에서 플레이스 ID를 찾지 못했습니다. map.naver.com 또는 m.place.naver.com의 매장 링크를 입력해 주세요.",
    422
  );
}

// window.__APOLLO_STATE__ = {...}; 형태의 JSON을 문자열 인식 balanced-brace 스캔으로 추출
export function extractApolloState(html) {
  if (!html || typeof html !== "string") return null;

  const marker = "window.__APOLLO_STATE__";
  const markerIdx = html.indexOf(marker);
  if (markerIdx !== -1) {
    const eqIdx = html.indexOf("=", markerIdx + marker.length);
    if (eqIdx !== -1) {
      let i = eqIdx + 1;
      while (i < html.length && /\s/.test(html[i])) i++;
      if (html[i] === "{") {
        const end = findBalancedObjectEnd(html, i);
        if (end !== -1) {
          try {
            return JSON.parse(html.slice(i, end + 1));
          } catch {
            // 아래 fallback 시도
          }
        }
      }
    }
  }

  const scriptMatch = html.match(
    /<script[^>]*id=["']__APOLLO_STATE__["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (scriptMatch) {
    try {
      return JSON.parse(scriptMatch[1]);
    } catch {}
  }
  return null;
}

function findBalancedObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === "{") {
      depth++;
    } else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

async function fetchPlacePage(id, preferredType) {
  const types = [];
  if (preferredType && preferredType !== "place") types.push(preferredType);
  types.push("place", "restaurant", "cafe", "bar", "hotel");
  const tried = new Set();
  let lastError = "";

  for (const type of types) {
    if (tried.has(type)) continue;
    tried.add(type);
    const url = `https://m.place.naver.com/${type}/${id}/home`;
    let res;
    try {
      res = await fetchWithTimeout(url, { redirect: "follow", headers: BASE_HEADERS });
    } catch (e) {
      lastError = `네이버 페이지 요청에 실패했습니다: ${e && e.message ? e.message : e}`;
      continue;
    }

    if (!res.ok) {
      if (res.status === 429) {
        lastError = "네이버에서 요청이 많아 잠시 차단했습니다(HTTP 429). 잠시 후 다시 시도해 주세요.";
      } else if (res.status === 404) {
        lastError = "네이버 플레이스에서 해당 매장을 찾을 수 없습니다(HTTP 404). 링크를 확인해 주세요.";
      } else {
        lastError = `네이버 페이지를 불러오지 못했습니다 (HTTP ${res.status}).`;
      }
      try {
        if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
      } catch {}
      // 429/차단이면 다른 type을 계속 두드리지 않고 바로 종료
      if (res.status === 429 || res.status === 403) break;
      continue;
    }

    const html = await res.text();
    const state = extractApolloState(html);
    if (state) return { state, url: res.url || url, html };
    lastError = "네이버 페이지에서 매장 정보를 찾지 못했습니다. 잠시 후 다시 시도해 주세요.";
  }

  throw new UserFacingError(lastError || "매장 정보를 불러오지 못했습니다.", 200);
}

function pickPlaceBase(state, id) {
  if (!state || typeof state !== "object") return null;
  let base = state[`PlaceDetailBase:${id}`];
  if (!base) {
    const key = Object.keys(state).find((k) => k.startsWith("PlaceDetailBase:"));
    if (key) base = state[key];
  }
  if (base && base.__ref) base = state[base.__ref] || null;
  return base && typeof base === "object" ? base : null;
}

function findPlaceDetail(state) {
  const rq = state && state.ROOT_QUERY;
  if (!rq || typeof rq !== "object") return null;
  const key = Object.keys(rq).find((k) => k.startsWith("placeDetail(")) || Object.keys(rq).find((k) => k.startsWith("placeDetail"));
  if (!key) return null;
  let detail = rq[key];
  if (detail && detail.__ref) detail = state[detail.__ref] || null;
  return detail && typeof detail === "object" ? detail : null;
}

function firstSentence(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const m = s.match(/^[^.!?。！？\n]+[.!?。！？]?/);
  return (m ? m[0] : s).trim();
}

function canonicalDayIndex(dayRaw) {
  const m = String(dayRaw || "").match(/^(월|화|수|목|금|토|일)/);
  return m ? DAY_ORDER.indexOf(m[1]) : 99;
}

function describeWorkingDay(h) {
  if (!h || typeof h !== "object") return "";
  const bh = h.businessHours;
  if (!bh || typeof bh !== "object" || !bh.start || !bh.end) return "휴무";

  const text = `${bh.start}–${bh.end}`;
  const extras = [];
  if (h.showEndsNextDay) extras.push("익일");

  let breaks = [];
  if (Array.isArray(h.breakHours)) breaks = h.breakHours;
  else if (h.breakHours && h.breakHours.start && h.breakHours.end) breaks = [h.breakHours];
  for (const b of breaks) {
    if (b && b.start && b.end) extras.push(`브레이크 ${b.start}–${b.end}`);
  }

  let lastOrder = "";
  if (Array.isArray(h.lastOrderTimes) && h.lastOrderTimes.length) {
    const arr = h.lastOrderTimes.filter((x) => x && x.time);
    if (arr.length) lastOrder = arr[0].time;
  } else if (h.lastOrderTime) {
    lastOrder = typeof h.lastOrderTime === "string" ? h.lastOrderTime : h.lastOrderTime.time || "";
  }
  if (lastOrder) extras.push(`라스트오더 ${lastOrder}`);

  return extras.length ? `${text} (${extras.join(", ")})` : text;
}

function summarizeBusinessHourEntries(rows, freeText) {
  if (!Array.isArray(rows) || !rows.length) return "";

  const parsed = rows.map((h) => {
    const dayRaw = String((h && h.day) || "").trim();
    const desc = h && h.description ? String(h.description).trim() : "";
    const baseDayIdx = canonicalDayIndex(dayRaw);
    const isSpecial = !!desc || /[\(（]/.test(dayRaw) || baseDayIdx === 99;
    const schedule = describeWorkingDay(h);
    const label = dayRaw + (desc && !schedule.includes(desc) ? ` ${desc}` : "");
    return {
      dayRaw,
      desc,
      baseDayIdx,
      isSpecial,
      label,
      schedule,
    };
  });

  const regular = parsed.filter((r) => !r.isSpecial && r.baseDayIdx !== 99).sort((a, b) => a.baseDayIdx - b.baseDayIdx);
  const special = parsed.filter((r) => r.isSpecial).sort((a, b) => a.baseDayIdx - b.baseDayIdx);

  let out = "";
  const allSameRegular =
    regular.length === 7 && special.length === 0 && new Set(regular.map((r) => r.schedule)).size === 1;

  if (allSameRegular) {
    out = `매일 ${regular[0].schedule}`;
  } else {
    const segments = [];
    let i = 0;
    while (i < regular.length) {
      let j = i;
      while (
        j + 1 < regular.length &&
        regular[j + 1].baseDayIdx === regular[j].baseDayIdx + 1 &&
        regular[j + 1].schedule === regular[i].schedule
      ) {
        j++;
      }
      const first = regular[i];
      const last = regular[j];
      const count = j - i + 1;
      let dayLabel;
      if (count === 1) dayLabel = first.dayRaw;
      else if (count === 2) dayLabel = `${first.dayRaw}·${last.dayRaw}`;
      else dayLabel = `${first.dayRaw}~${last.dayRaw}`;
      segments.push({ order: first.baseDayIdx, text: `${dayLabel} ${first.schedule}` });
      i = j + 1;
    }
    for (const s of special) segments.push({ order: s.baseDayIdx, text: `${s.label} ${s.schedule}` });
    segments.sort((a, b) => a.order - b.order);
    out = segments.map((s) => s.text).join(" · ");
  }

  const free = String(freeText || "").trim();
  if (free && !out.includes(free)) out = out ? `${out} · ${free}` : free;
  return out;
}

function summarizeNewBusinessHours(newBH) {
  if (!newBH) return "";
  let entries = [];
  if (Array.isArray(newBH)) entries = newBH;
  else if (typeof newBH === "object") entries = [newBH];

  for (const entry of entries) {
    if (entry && Array.isArray(entry.businessHours) && entry.businessHours.length) {
      const summary = summarizeBusinessHourEntries(entry.businessHours, entry.freeText);
      if (summary) return summary;
    }
  }
  return "";
}

function summarizeOldBusinessHours(bh) {
  if (!bh) return "";
  if (typeof bh === "string") return bh.trim();
  if (Array.isArray(bh) && bh.length) {
    const rows = [];
    for (const h of bh) {
      if (!h || typeof h !== "object") continue;
      if (h.businessHours !== undefined) {
        rows.push(h);
      } else if (h.day) {
        rows.push({
          day: h.day,
          businessHours: h.start && h.end ? { start: h.start, end: h.end } : h.businessHours || null,
          breakHours: h.breakHours || [],
          lastOrderTimes: h.lastOrderTimes || (h.lastOrderTime ? [{ type: "영업시간", time: h.lastOrderTime }] : []),
          description: h.description || null,
          showEndsNextDay: h.showEndsNextDay || false,
        });
      }
    }
    if (rows.length) return summarizeBusinessHourEntries(rows, "");
  }
  if (typeof bh === "object") {
    const desc = bh.description || bh.businessHoursDescription || bh.summary || "";
    if (typeof desc === "string" && desc.trim()) return desc.trim();
    if (Array.isArray(bh.businessHours)) {
      return summarizeBusinessHourEntries(bh.businessHours, bh.freeText || "");
    }
  }
  return "";
}

function collectMenuItems(state, placeDetail) {
  if (!state || typeof state !== "object") return [];

  const toItem = (obj) => {
    if (!obj || typeof obj !== "object") return null;
    const name = String(obj.name || obj.menuName || obj.title || "").trim();
    if (!name) return null;

    let price = "";
    if (obj.price !== undefined && obj.price !== null) {
      if (typeof obj.price === "string") price = obj.price;
      else if (typeof obj.price === "number") price = `${Number(obj.price).toLocaleString("ko-KR")}원`;
      else if (typeof obj.price === "object") {
        price =
          obj.price.displayText ||
          obj.price.text ||
          obj.price.price ||
          (obj.price.value !== undefined && obj.price.value !== null
            ? `${Number(obj.price.value).toLocaleString("ko-KR")}원`
            : "");
      }
    }
    if (!price) price = obj.priceText || obj.displayPrice || obj.menuPrice || "";
    const desc = String(obj.description || obj.desc || obj.menuDescription || "").replace(/\s+/g, " ").trim();

    return { name, price: String(price).trim(), desc };
  };

  const seen = new Set();
  const items = [];
  const add = (obj) => {
    const item = toItem(obj);
    if (!item) return;
    const key = `${item.name}\u0000${item.price}\u0000${item.desc}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  const placeMenus = placeDetail && placeDetail.placeMenus;
  const refs = placeMenus && Array.isArray(placeMenus.items) ? placeMenus.items : null;
  if (refs && refs.length) {
    for (const r of refs) {
      if (!r) continue;
      if (typeof r === "string") {
        if (state[r]) add(state[r]);
      } else if (r.__ref) {
        if (state[r.__ref]) add(state[r.__ref]);
      } else {
        add(r);
      }
    }
  }

  if (!items.length) {
    const keys = Object.keys(state).filter(
      (k) =>
        k.startsWith("PlaceMenuItem:") ||
        k.startsWith("Menu:") ||
        (state[k] && typeof state[k] === "object" && (state[k].__typename === "Menu" || state[k].__typename === "PlaceMenuItem"))
    );
    keys.sort((a, b) => {
      const rank = (k) => (k.startsWith("PlaceMenuItem:") ? 0 : k.startsWith("Menu:") ? 1 : 2);
      return rank(a) - rank(b);
    });
    for (const k of keys) add(state[k]);
  }

  return items;
}

function formatMenus(items) {
  return items
    .map((m) => {
      const parts = [m.name || "", m.price || ""];
      if (m.desc) parts.push(m.desc);
      while (parts.length > 1 && !parts[parts.length - 1]) parts.pop();
      return parts.join(" / ").trim();
    })
    .filter(Boolean)
    .join("\n");
}

export function extractPlaceInfo(state, id, sourceUrl) {
  const base = pickPlaceBase(state, id);
  if (!base) throw new UserFacingError("매장 기본 정보를 찾지 못했습니다. 플레이스 링크를 확인해 주세요.", 422);
  const detail = findPlaceDetail(state) || {};

  const name = String(base.name || "").trim();
  const category = String(base.category || "").trim();
  const location = String(base.roadAddress || base.address || "").trim();

  const hours =
    summarizeNewBusinessHours(detail.newBusinessHours) ||
    summarizeOldBusinessHours(detail.businessHours) ||
    summarizeOldBusinessHours(base.businessHours) ||
    "";

  // 특징(feature): 대표 리뷰 한 문장 + 편의시설 상위 4개만 깔끔하게 조합.
  // 카테고리는 별도 필드(category)로 내려주고, 둘 다 없을 때만 특징에 대신 채운다.
  const featureParts = [];
  const pushUnique = (v) => {
    const s = String(v || "").trim();
    if (s && !featureParts.includes(s)) featureParts.push(s);
  };
  const microReviews = Array.isArray(base.microReviews) ? base.microReviews : [];
  if (microReviews.length) pushUnique(firstSentence(microReviews[0]));
  const conveniences = Array.isArray(base.conveniences) ? base.conveniences : [];
  for (const c of conveniences.slice(0, 4)) pushUnique(c);
  if (!featureParts.length && category) pushUnique(category);
  const feature = featureParts.join(" · ");

  const menus = formatMenus(collectMenuItems(state, detail));

  return { name, category, location, hours, feature, menus, sourceUrl: sourceUrl || "" };
}

async function readRequestBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== "") {
    if (typeof req.body === "object") return req.body;
    try {
      return JSON.parse(String(req.body));
    } catch {
      return { url: String(req.body) };
    }
  }
  if (!req || typeof req[Symbol.asyncIterator] !== "function") return {};
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const params = new URLSearchParams(raw);
    return { url: params.get("url") || raw };
  }
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    res.statusCode = 200;
    res.end();
    return;
  }

  try {
    if (req.method !== "GET" && req.method !== "POST") {
      return sendJson(res, 405, { ok: false, error: "GET 또는 POST 요청만 지원합니다." });
    }

    let rawUrl = "";
    if (req.method === "POST") {
      const body = await readRequestBody(req);
      if (body && typeof body === "object") rawUrl = body.url || body.link || "";
    }
    if (!rawUrl && req.query) {
      rawUrl = Array.isArray(req.query.url) ? req.query.url[0] : req.query.url || "";
    }
    if (!rawUrl && req.url) {
      try {
        rawUrl = new URL(req.url, "http://localhost").searchParams.get("url") || "";
      } catch {}
    }
    rawUrl = String(rawUrl || "").trim();
    if (!rawUrl) {
      return sendJson(res, 400, {
        ok: false,
        error: "url 파라미터가 필요합니다. 예: /api/naver-place?url=https://naver.me/...",
      });
    }

    const normalized = normalizeInputUrl(rawUrl);
    let parsed;
    try {
      parsed = new URL(normalized);
    } catch {
      return sendJson(res, 400, { ok: false, error: "올바른 URL 형식이 아닙니다." });
    }
    if (!isAllowedNaverHost(parsed.hostname)) {
      return sendJson(res, 400, {
        ok: false,
        error: "네이버 플레이스 링크(naver.me, map.naver.com, m.place.naver.com)만 지원합니다.",
      });
    }

    const resolved = await resolveNaverUrl(normalized);
    const page = await fetchPlacePage(resolved.id, resolved.type);
    const data = extractPlaceInfo(page.state, resolved.id, page.url);

    if (!data.name) {
      return sendJson(res, 200, {
        ok: false,
        error: "매장 이름을 찾지 못했습니다. 플레이스 링크를 확인해 주세요.",
      });
    }

    return sendJson(res, 200, { ok: true, data });
  } catch (err) {
    if (err instanceof UserFacingError) {
      const status = err.status === 200 ? 200 : err.status || 422;
      return sendJson(res, status, { ok: false, error: err.message });
    }
    console.error("[naver-place]", err);
    return sendJson(res, 500, {
      ok: false,
      error: "매장 정보를 불러오는 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.",
    });
  }
}
