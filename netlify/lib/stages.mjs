import { getStore } from "@netlify/blobs";
import { cfg, ghl } from "./ghl.mjs";
import { userData, sendEvent } from "./meta.mjs";

/* GHL Marketing Pipeline -> Meta.
   Every few minutes we read the pipeline. When a contact sits in one of the stages below and that
   stage has not been sent for them yet, we send the stage's event and value to Meta (Conversions API),
   matched to the person with their contact details and, for site leads, the click data saved when they
   applied. Each contact + stage is sent once. Change values here.
   Standard Meta events only: this pixel is under Meta's financial-services "core setup", which drops
   custom-named events, so a custom event name would never show in Events Manager or Ads Manager.
   7. Missed meeting and 10. Not interested / Lost are not sent (no fitting standard event); track them in GHL. */
export const PIPELINE_ID = "y19SWoy5DRmwRCmyqcrq";
export const STAGES = {
  "5c7f184f-a3ff-49ee-9438-295f8bc39a15": { key: "talking",   event: "Contact",              value: 100,  label: "3. Talking with us" },
  "5aa2b609-015d-448e-8c3f-18f2a763b419": { key: "booked",    event: "Schedule",             value: 500,  label: "4. Meeting booked" },
  "edb6b422-1979-4d47-a0f3-beb6a649122e": { key: "confirmed", event: "CompleteRegistration", value: 1000, label: "5. Meeting confirmed" },
  "99e95789-6a03-459a-a44a-5ede620e2b16": { key: "attended",  event: "StartTrial",           value: 2000, label: "6. Came to meeting" },
  "bf9c38fa-34a7-489c-a4ba-604213801848": { key: "qualified", event: "Subscribe",            value: 3000, label: "Qualified" },
  "52d9d233-7708-43ba-907a-efbbb763295b": { key: "followup",  event: "Lead",                 value: 6000, label: "8. Follow-up call after meeting" },
  "8835ebdf-ea53-4f7e-b880-2ad6824da225": { key: "closed",    event: "Purchase",             value: 30000, label: "9. Client - signed" },
};
// Old webhook stage names that are no longer sent to Meta.
export const NOT_SENT = ["missed", "lost"];
export const stageByKey = (k) => Object.values(STAGES).find((s) => s.key === k);

// Meta only accepts events from the last 7 days.
const MAX_AGE_MS = 7 * 86400 * 1000 - 3600 * 1000;

// Strong consistency: a marker written by one run is seen by the next run straight away (no double sends).
const store = () => getStore({ name: "meta-events", consistency: "strong" });
export const sentKey = (contactId, stageKey) => `sent/${contactId}/${stageKey}`;

export async function markSent(contactId, stageKey, info = {}) {
  try { await store().setJSON(sentKey(contactId, stageKey), { at: new Date().toISOString(), ...info }); } catch (e) { console.error("blobs markSent", e?.message); }
}
export async function wasSent(contactId, stageKey) {
  try { return !!(await store().get(sentKey(contactId, stageKey))); } catch { return false; }
}

// Saved when a site lead applies, so later CRM events can carry the Facebook click and browser data.
export async function saveClickData(contactId, data) {
  try { await store().setJSON(`click/${contactId}`, { ...data, at: new Date().toISOString() }); } catch (e) { console.error("blobs saveClickData", e?.message); }
}
async function clickData(contactId) {
  try { return (await store().get(`click/${contactId}`, { type: "json" })) || {}; } catch { return {}; }
}

async function pipelineOpportunities() {
  const c = cfg();
  const out = [];
  let q = `/opportunities/search?location_id=${c.locationId}&pipeline_id=${PIPELINE_ID}&limit=100`;
  for (let i = 0; i < 20 && q; i++) {
    const r = await ghl(q);
    if (!r.ok) throw new Error("ghl_search " + r.status);
    out.push(...(r.data.opportunities || []));
    const m = r.data.meta || {};
    q = m.startAfterId && (r.data.opportunities || []).length === 100
      ? `/opportunities/search?location_id=${c.locationId}&pipeline_id=${PIPELINE_ID}&limit=100&startAfter=${m.startAfter}&startAfterId=${m.startAfterId}`
      : "";
  }
  return out;
}

// Sends one stage event for one contact. Used by the sync and by the GHL webhook (close.mjs).
export async function sendStageEvent(req, stage, contactId, { when, contact } = {}) {
  const ct = contact || (await ghl(`/contacts/${contactId}`)).data?.contact || {};
  const click = await clickData(contactId);
  const user = userData(req, {
    email: ct.email, phone: ct.phone, firstName: ct.firstName, lastName: ct.lastName, externalId: contactId,
    fbc: click.fbc, fbp: click.fbp, ip: click.ip, ua: click.ua,
    geo: { city: ct.city || click.geo?.city, state: ct.state || click.geo?.state, zip: ct.postalCode || click.geo?.zip, country: ct.country || click.geo?.country },
  });
  // Real browser data (from the site visit) lets Meta treat it as website follow-through; otherwise it is a CRM event.
  if (!click.ip) { delete user.client_ip_address; delete user.client_user_agent; }
  return sendEvent(req, {
    eventName: stage.event,
    eventId: `${stage.key}-${contactId}`,
    eventTime: when,
    value: stage.value,
    contentName: stage.label,
    actionSource: "system_generated",
    user,
  });
}

// Reads the pipeline and sends every stage event not sent yet. dryRun lists what would be sent.
export async function syncStages(req, { dryRun = false } = {}) {
  const opps = await pipelineOpportunities();
  const now = Date.now();
  const report = { checked: opps.length, sent: [], skipped: [] };
  for (const o of opps) {
    const stage = STAGES[o.pipelineStageId];
    if (!stage || !o.contactId) continue;
    const who = o.contact?.name || o.name || o.contactId;
    if (await wasSent(o.contactId, stage.key)) continue;
    const when = Date.parse(o.lastStageChangeAt || o.updatedAt || o.createdAt) || now;
    if (now - when > MAX_AGE_MS) {
      report.skipped.push({ who, stage: stage.label, reason: "moved more than 7 days ago (Meta won't accept)" });
      if (!dryRun) await markSent(o.contactId, stage.key, { skipped: "too_old" });
      continue;
    }
    if (dryRun) { report.sent.push({ who, stage: stage.label, event: stage.event, value: stage.value, dryRun: true }); continue; }
    const r = await sendStageEvent(req, stage, o.contactId, { when });
    if (r.ok) {
      await markSent(o.contactId, stage.key, { event: stage.event, value: stage.value });
      await ghl(`/contacts/${o.contactId}/notes`, { method: "POST", body: { body: `Meta: ${stage.label} sent as ${stage.event}${stage.value ? ` ($${stage.value})` : ""}.` } });
      report.sent.push({ who, stage: stage.label, event: stage.event, value: stage.value });
    } else {
      report.skipped.push({ who, stage: stage.label, reason: "Meta error, will retry" });
    }
  }
  return report;
}

// Manual resend, e.g. to test: everyone sitting in the given stages is sent now (event time = now, so
// Meta accepts people who moved more than 7 days ago). People in a later stage also get the earlier
// stage events they must have passed (in follow-up => they came to the meeting).
const SHOWED_LATER = { attended: ["followup", "qualified", "closed"] };
export async function resendStages(req, keys, { dryRun = false } = {}) {
  const opps = await pipelineOpportunities();
  const report = { checked: opps.length, sent: [] };
  for (const o of opps) {
    const cur = STAGES[o.pipelineStageId];
    if (!cur || !o.contactId) continue;
    const who = o.contact?.name || o.name || o.contactId;
    const todo = keys.filter((k) => k === cur.key || (SHOWED_LATER[k] || []).includes(cur.key));
    let contact;
    for (const k of todo) {
      const stage = stageByKey(k);
      if (!stage) continue;
      if (dryRun) { report.sent.push({ who, inStage: cur.label, event: stage.event, value: stage.value, dryRun: true }); continue; }
      contact = contact || (await ghl(`/contacts/${o.contactId}`)).data?.contact || {};
      const r = await sendStageEvent(req, stage, o.contactId, { contact });
      if (r.ok) {
        await markSent(o.contactId, stage.key, { event: stage.event, value: stage.value, from: "resend" });
        await ghl(`/contacts/${o.contactId}/notes`, { method: "POST", body: { body: `Meta: ${stage.label} sent as ${stage.event} ($${stage.value}).` } });
      }
      report.sent.push({ who, inStage: cur.label, event: stage.event, value: stage.value, received: r.received || 0, matchKeys: r.userKeys, error: r.error });
    }
  }
  return report;
}
