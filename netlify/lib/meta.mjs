import crypto from "node:crypto";
import { env } from "./ghl.mjs";

// Values Meta optimizes on. A booked call is worth far more than a filled application,
// and a closed client is worth the most. More investable assets = higher value at each step.
// "Under $100k" is disqualified and never reaches Meta.
export const TIERS = {
  "$100k – $250k": 1,
  "$250k – $500k": 2,
  "$500k – $1M": 3,
  "$1M – $1.5M": 4,
  "Over $1.5M": 5,
};
export const VALUES = {
  //            tier: 0(unknown) 1      2      3      4      5
  application: [25,           25,    50,    100,   150,   200],
  schedule:    [250,          250,   500,   1000,  1500,  2000],
};
export const tierFor = (savings) => TIERS[savings] ?? 0;
export const valueFor = (tier, kind = "application") => (VALUES[kind] || VALUES.application)[tier] ?? VALUES[kind][0];

const sha = (v) => (v ? crypto.createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex") : undefined);

function cookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : undefined;
}

// Visitor location from Netlify's edge (x-nf-geo header). Used for Meta matching and saved on the GHL contact.
export function geoFrom(req) {
  try {
    const raw = req.headers.get("x-nf-geo");
    if (!raw) return {};
    const g = JSON.parse(raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    return {
      city: g.city || undefined,
      state: g.subdivision?.code || undefined,
      zip: g.postal_code || g.postalCode || undefined,
      country: g.country?.code || undefined,
    };
  } catch {
    return {};
  }
}

const norm = {
  city: (v) => String(v || "").toLowerCase().replace(/[^a-z]/g, ""),
  state: (v) => String(v || "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 2),
  zip: (v) => String(v || "").toLowerCase().replace(/\s+/g, "").split("-")[0].slice(0, 5),
  country: (v) => String(v || "").toLowerCase().replace(/[^a-z]/g, "").slice(0, 2),
  phone: (v) => {
    const d = String(v || "").replace(/\D/g, "");
    return d.length === 10 ? "1" + d : d;
  },
};

// Meta's Click ID. The fbclid is case sensitive and must reach Meta exactly as it appeared in the
// ad URL: never lower-cased, trimmed to a length, or re-encoded. Format: fb.<subdomainIndex>.<ms timestamp>.<fbclid>
// A value that does not look like that is rebuilt from the raw fbclid when we have it, otherwise left out
// (Meta flags "modified fbclid" on anything it cannot recognise, which hurts attribution more than no fbc).
const FBC_RE = /^fb\.\d+\.\d{13}\.[A-Za-z0-9_-]+$/;
const FBCLID_RE = /^[A-Za-z0-9_-]+$/;
export function buildFbc({ fbc, fbclid, fbclidAt } = {}) {
  const raw = typeof fbc === "string" ? fbc.trim() : "";
  if (raw && FBC_RE.test(raw)) return raw;
  const id = typeof fbclid === "string" ? fbclid.trim() : "";
  if (id && FBCLID_RE.test(id)) {
    const at = Number(fbclidAt);
    const ts = Number.isFinite(at) && at > 1e12 && at <= Date.now() + 60000 ? Math.floor(at) : Date.now();
    return `fb.1.${ts}.${id}`;
  }
  // Last resort: the raw cookie value is malformed but still carries a Click ID we can recover.
  const m = raw.match(/^fb\.(\d+)\.(\d{13})\.(.+)$/);
  if (m && FBCLID_RE.test(m[3])) return raw;
  return undefined;
}

// Everything Meta can use to match the event to a person, hashed where Meta requires it.
// Pass geo (city/state/zip/country) when known; otherwise it is read from the request.
export function userData(req, { email, phone, firstName, lastName, externalId, fbclid, fbclidAt, fbp, fbc, geo, ip, ua } = {}) {
  const _fbc = buildFbc({ fbc: fbc || cookie(req, "_fbc"), fbclid, fbclidAt });
  const g = { ...geoFrom(req), ...Object.fromEntries(Object.entries(geo || {}).filter(([, v]) => v)) };
  const h = (v) => (v ? [sha(v)] : undefined);
  return {
    em: h(email),
    ph: h(norm.phone(phone)),
    fn: h(firstName),
    ln: h(lastName),
    ct: h(norm.city(g.city)),
    st: h(norm.state(g.state)),
    zp: h(norm.zip(g.zip)),
    country: h(norm.country(g.country) || "us"),
    external_id: h(externalId),
    client_ip_address: ip || req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined,
    client_user_agent: ua || req.headers.get("user-agent") || undefined,
    fbp: fbp || cookie(req, "_fbp"),
    fbc: _fbc,
  };
}

// Sends one server-side event. Same event_id as the browser Pixel so Meta de-duplicates them.
export async function sendEvent(req, { eventName, eventId, value, user, sourceUrl, actionSource = "website", eventTime, contentName = "Free Retirement Review" }) {
  const pixelId = env("META_PIXEL_ID");
  const token = env("META_CAPI_TOKEN");
  if (!pixelId || !token || !eventId) return { skipped: true };
  const body = {
    data: [{
      event_name: eventName,
      event_time: Math.floor((eventTime || Date.now()) / 1000),
      event_id: eventId,
      action_source: actionSource,
      event_source_url: actionSource === "website" ? (sourceUrl || req.headers.get("referer") || "https://chapterretire.cc/") : undefined,
      user_data: user,
      custom_data: { value, currency: "USD", content_name: contentName },
    }],
  };
  const test = env("META_TEST_EVENT_CODE");
  if (test) body.test_event_code = test;
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${pixelId}/events?access_token=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    if (!r.ok) console.error(`CAPI ${eventName} -> ${r.status}`, t.slice(0, 400));
    else console.log(`CAPI ${eventName} ok`, t.slice(0, 200), "keys:", Object.keys(user || {}).filter((k) => user[k]).join(","));
    let j = {}; try { j = JSON.parse(t); } catch {}
    return { ok: r.ok, received: j.events_received || 0, error: j.error?.message, userKeys: Object.keys(user || {}).filter((k) => user[k]) };
  } catch (e) {
    console.error(`CAPI ${eventName} failed`, e?.message);
    return { ok: false };
  }
}
