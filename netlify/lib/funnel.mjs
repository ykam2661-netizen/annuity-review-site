import { cfg, env, ghl, signToken, toE164 } from "./ghl.mjs";
import { tierFor, valueFor, userData, sendEvent, geoFrom } from "./meta.mjs";
import { saveClickData, markSent } from "./stages.mjs";

const LABELS = { retired: "Currently retired", worry: "Biggest retirement worry", savings: "Retirement savings", timeline: "Decision timeline" };
const OPEN = ["Yes", "Depends on the Advisor", "No"];
const clip = (v, n) => String(v ?? "").slice(0, n);

// Create or update the GHL contact, save the survey answers as a note, and send the
// server-side SubmitApplication event. Returns the contact id, value tier and a booking token.
export async function createLead(req, b) {
  const name = String(b.fullName || "").trim().replace(/\s+/g, " ").slice(0, 120);
  const email = String(b.email || "").trim().toLowerCase().slice(0, 200);
  const phone = toE164(b.phone);
  if (!name || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, status: 400, error: "invalid" };

  const c = cfg();
  if (!c.token || !c.locationId) return { ok: false, status: 500, error: "not_configured" };

  const [firstName, ...rest] = name.split(" ");
  const lastName = rest.join(" ");
  const answers = b.answers && typeof b.answers === "object" ? b.answers : {};
  const attr = b.attribution && typeof b.attribution === "object" ? b.attribution : {};
  const tier = tierFor(answers.savings);
  const geo = geoFrom(req);
  const fbp = typeof b.fbp === "string" ? b.fbp.slice(0, 200) : undefined;
  // Never shorten the Click ID: a truncated fbclid is rejected by Meta as "modified". Validated in userData().
  const fbc = typeof b.fbc === "string" && b.fbc.length <= 4096 ? b.fbc : undefined;
  const value = valueFor(tier, "application");

  const up = await ghl("/contacts/upsert", {
    method: "POST",
    body: {
      locationId: c.locationId,
      firstName,
      lastName,
      name,
      email,
      phone,
      timezone: typeof b.tz === "string" ? b.tz.slice(0, 60) : undefined,
      city: geo.city,
      state: geo.state,
      postalCode: geo.zip,
      country: geo.country,
      source: "Next Chapter Retirement - Annuity Review Site",
      tags: [c.tag],
    },
  });
  const contactId = up.data?.contact?.id;
  if (!up.ok || !contactId) return { ok: false, status: 502, error: "ghl_contact" };

  // Make sure the tag is added even if the contact already existed.
  await ghl(`/contacts/${contactId}/tags`, { method: "POST", body: { tags: [c.tag] } });

  const lines = ["Annuity Review survey answers:"];
  for (const k of Object.keys(LABELS)) if (answers[k]) lines.push(`• ${LABELS[k]}: ${clip(answers[k], 120)}`);
  lines.push(`• Meta values: application $${value}, if booked $${valueFor(tier, "schedule")}`);
  const attrLines = Object.entries(attr).filter(([, v]) => v).map(([k, v]) => `• ${k}: ${clip(v, 300)}`);
  if (attrLines.length) lines.push("", "Attribution:", ...attrLines);
  await ghl(`/contacts/${contactId}/notes`, { method: "POST", body: { body: lines.join("\n") } });

  // Server-side copy of the browser's SubmitApplication event (same event_id, so Meta counts it once).
  await sendEvent(req, {
    eventName: "SubmitApplication",
    eventId: typeof b.leadEventId === "string" ? b.leadEventId.slice(0, 64) : "",
    value,
    sourceUrl: typeof attr.landingPage === "string" ? attr.landingPage : undefined,
    user: userData(req, { email, phone, firstName, lastName, externalId: contactId, fbclid: attr.fbclid, fbclidAt: attr.fbclidAt, fbp, fbc, geo }),
  });

  const person = { email, phone, firstName, lastName, fbclid: attr.fbclid, fbclidAt: attr.fbclidAt, fbp, fbc, geo };
  // Keep the click and browser data so later pipeline events (met, signed...) match this person as well.
  const u = userData(req, { fbclid: attr.fbclid, fbclidAt: attr.fbclidAt, fbp, fbc });
  await saveClickData(contactId, { fbc: u.fbc, fbp: u.fbp, ip: u.client_ip_address, ua: u.client_user_agent, geo });
  return { ok: true, contactId, tier, value, token: signToken(contactId, tier), name, email, phone, person };
}

// Put the appointment on the GHL calendar for an existing contact, then send the server-side Schedule event.
export async function bookCall(req, { contactId, tier, start, open, eventId, person, sourceUrl }) {
  const value = valueFor(tier, "schedule");
  const startMs = Date.parse(start);
  if (!startMs || startMs < Date.now()) return { ok: false, status: 400, error: "bad_time" };
  const answer = OPEN.includes(open) ? open : "";

  const c = cfg();
  if (!c.token || !c.calendarId || !c.locationId) return { ok: false, status: 500, error: "not_configured" };

  const r = await ghl("/calendars/events/appointments", {
    method: "POST",
    version: "2021-04-15",
    body: {
      calendarId: c.calendarId,
      locationId: c.locationId,
      contactId,
      startTime: start,
      title: "Free Retirement Review",
      appointmentStatus: "confirmed",
      toNotify: true,
    },
  });

  const id = r.data?.id || r.data?.appointment?.id || r.data?.event?.id;
  if (!r.ok || !id) {
    const msg = JSON.stringify(r.data || {}).toLowerCase();
    if (msg.includes("slot") || msg.includes("available")) return { ok: false, status: 409, error: "taken" };
    return { ok: false, status: 502, error: "ghl_book" };
  }

  if (answer) {
    await ghl(`/contacts/${contactId}/notes`, { method: "POST", body: { body: `Booked Free Retirement Review.\n• Open to discussing annuities: ${answer}` } });
  }

  // Server-side Schedule event, with the same match data as the application event.
  // Without person details (old booking step), read them from the GHL contact.
  let p = person;
  if (!p) {
    const ct = (await ghl(`/contacts/${contactId}`)).data?.contact || {};
    p = { email: ct.email, phone: ct.phone, firstName: ct.firstName, lastName: ct.lastName, geo: { city: ct.city, state: ct.state, zip: ct.postalCode, country: ct.country } };
  }
  await sendEvent(req, {
    eventName: "Schedule",
    eventId: typeof eventId === "string" ? eventId.slice(0, 64) : "",
    value,
    sourceUrl,
    user: userData(req, { ...p, externalId: contactId }),
  });
  // The site already sent Schedule with its tier value; the pipeline sync must not send "Meeting booked" again.
  await markSent(contactId, "booked", { event: "Schedule", value, from: "site" });

  return { ok: true, appointmentId: id, start, value };
}

/* ---------- Project Blue inbound lead form ----------
   The details step sends each lead to this Project Blue form, the same way the form does when
   someone fills it in on Project Blue's own page. The person then texts the Project Blue number
   from their own phone, which is the consent step. */
const PB = "https://app.tryprojectblue.com";
const PB_FORM_ID = () => env("PB_FORM_ID") || "1e38d6f6-f2e0-4379-bdf2-4311e5a42a40";
const PB_FALLBACK = { deviceId: 1242, phone: "+16464064550" };
let pbCache = { at: 0, form: null };

async function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((resolve) => { t = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(t));
}

// Device (texting number) for the form, from Project Blue's public form settings. Cached for 10 minutes.
export async function projectBlueDevice() {
  if (!pbCache.form || Date.now() - pbCache.at > 600000) {
    const res = await withTimeout(fetch(`${PB}/api/public-inbound-lead-form/${PB_FORM_ID()}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null), 2500);
    if (res?.devices?.length) pbCache = { at: Date.now(), form: res };
  }
  const devices = pbCache.form?.devices || [];
  const d = devices[Math.floor(Math.random() * devices.length)];
  return d?.devicePhoneNumber ? { deviceId: d.id, phone: d.devicePhoneNumber } : PB_FALLBACK;
}

export async function sendToProjectBlue({ name, email, phone, attribution, pageUrl }) {
  try {
    const device = await projectBlueDevice();
    const attr = attribution && typeof attribution === "object" ? attribution : {};
    const keep = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "gclid", "fbclid", "msclkid"];
    const pbAttr = { referrer: "https://chapterretire.cc" };
    for (const k of keep) if (attr[k]) pbAttr[k] = clip(attr[k], 300);
    if (pageUrl) pbAttr.page_url = clip(pageUrl, 300);
    const r = await withTimeout(
      fetch(`${PB}/api/submit-inbound-leadform`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ inboundLeadFormId: PB_FORM_ID(), deviceId: Number(device.deviceId) || 0, leadName: name || null, leadEmail: email || null, leadPhone: phone, attribution: pbAttr }),
      }).then((x) => x.ok).catch(() => false),
      4000,
    );
    if (!r) console.error("Project Blue submit failed or timed out");
    return !!r;
  } catch (e) {
    console.error("Project Blue submit error", e);
    return false;
  }
}

/* ---------- Tracker sheet ----------
   Each booked lead's survey answers go to the "Survey" tab of the NCR Meta + Funnel Tracker sheet
   (Make scenario 10256706). The Leads tab looks them up by contact ID. */
const TRACKER_HOOK = () => env("TRACKER_SURVEY_HOOK") || "https://hook.eu2.make.com/eiar8vrbug957sw2fb69rug7xiigfe2v";
// Make pastes these into a JSON body as text, so drop characters that would break it.
const cell = (v, n = 200) => String(v ?? "").replace(/["\\\r\n\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

export async function sendToTracker({ contactId, name, email, phone, answers, start, tz, attribution }) {
  try {
    const a = answers && typeof answers === "object" ? answers : {};
    const attr = attribution && typeof attribution === "object" ? attribution : {};
    const zone = (() => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return "America/New_York"; } })();
    const fmt = (o, d) => new Intl.DateTimeFormat("en-US", o).format(d);
    const now = new Date();
    const when = start ? new Date(start) : null;
    const body = {
      date: fmt({ timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }, now).replace(/(\d+)\/(\d+)\/(\d+)/, "$3-$1-$2"),
      time: fmt({ timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" }, now),
      contactId: cell(contactId, 60), name: cell(name, 120), phone: cell(phone, 30), email: cell(email, 200),
      savings: cell(a.savings), retired: cell(a.retired), worry: cell(a.worry), timeline: cell(a.timeline),
      callTime: when ? cell(fmt({ timeZone: zone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }, when)) : "",
      tz: cell(zone, 60),
      campaign: cell(attr.utm_campaign), ad: cell(attr.utm_content), adset: cell(attr.utm_term), source: cell(attr.utm_source || (attr.fbclid ? "facebook" : "")),
    };
    const ok = await withTimeout(fetch(TRACKER_HOOK(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.ok).catch(() => false), 4000);
    if (!ok) console.error("Tracker sheet send failed or timed out");
    return !!ok;
  } catch (e) {
    console.error("Tracker sheet send error", e?.message);
    return false;
  }
}
