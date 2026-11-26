import { env, ghl, json } from "../lib/ghl.mjs";
import { stageByKey, sendStageEvent, markSent, wasSent, NOT_SENT } from "../lib/stages.mjs";

// Optional GHL workflow webhook, for an instant send when an opportunity changes stage:
//   https://chapterretire.cc/api/close?key=<CLOSE_WEBHOOK_KEY>&stage=<talking|booked|confirmed|attended|qualified|followup|closed>
// The 5-minute pipeline sync (stage-sync) sends the same events without it. Both use the same event id,
// and each contact + stage is sent only once.
export const config = { path: "/api/close" };

export default async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
  const url = new URL(req.url);
  const key = env("CLOSE_WEBHOOK_KEY");
  if (!key || url.searchParams.get("key") !== key) return json({ ok: false, error: "unauthorized" }, 401);
  const stageKey = url.searchParams.get("stage") || "closed";
  if (NOT_SENT.includes(stageKey)) return json({ ok: true, stage: stageKey, sent: false, reason: "not sent to Meta" });
  const stage = stageByKey(stageKey);
  if (!stage) return json({ ok: false, error: "unknown_stage" }, 400);

  let b = {};
  try { b = await req.json(); } catch {}
  const contactId = b.contact_id || b.contactId || b.contact?.id || "";
  if (!contactId) return json({ ok: false, error: "no_contact" }, 400);
  if (await wasSent(contactId, stage.key)) return json({ ok: true, stage: stage.key, already: true });

  const r = await sendStageEvent(new Request(req.url), stage, contactId);
  if (r.ok) {
    await markSent(contactId, stage.key, { event: stage.event, value: stage.value, from: "webhook" });
    await ghl(`/contacts/${contactId}/notes`, { method: "POST", body: { body: `Meta: ${stage.label} sent as ${stage.event}${stage.value ? ` ($${stage.value})` : ""}.` } });
  }
  return json({ ok: true, stage: stage.key, event: stage.event, value: stage.value, sent: !!r.ok });
};
