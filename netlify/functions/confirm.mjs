import crypto from "node:crypto";
import { json } from "../lib/ghl.mjs";
import { createLead, bookCall, sendToProjectBlue, sendToTracker } from "../lib/funnel.mjs";

// Last step of the funnel. The person has answered the questions and picked a time; now they give
// their name, phone and email. One request: create the GHL contact, book the held time, and send
// the lead to the Project Blue form.
export const config = { path: "/api/confirm" };

export default async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }

  // Honeypot: bots fill the hidden "company" field. Pretend success, save nothing.
  if (b.company) return json({ ok: true, confirmed: true, appointmentId: "", start: b.start || "" });
  if (!Date.parse(b.start) || Date.parse(b.start) < Date.now()) return json({ ok: false, error: "bad_time" }, 400);

  const lead = await createLead(req, b);
  if (!lead.ok) return json({ ok: false, error: lead.error }, lead.status);

  const [booked] = await Promise.all([
    bookCall(req, { contactId: lead.contactId, tier: lead.tier, start: b.start, open: b.open, eventId: b.eventId, person: lead.person }),
    sendToProjectBlue({ name: lead.name, email: lead.email, phone: lead.phone, attribution: b.attribution, pageUrl: b.attribution?.landingPage }),
  ]);
  if (!booked.ok) return json({ ok: false, error: booked.error, token: lead.token, leadValue: lead.value }, booked.status);

  await sendToTracker({ contactId: lead.contactId, name: lead.name, email: lead.email, phone: lead.phone, answers: b.answers, start: booked.start, tz: b.tz, attribution: b.attribution });

  return json({ ok: true, confirmed: true, appointmentId: booked.appointmentId, start: booked.start, value: booked.value, leadValue: lead.value, token: lead.token, externalId: crypto.createHash("sha256").update(String(lead.contactId).trim().toLowerCase()).digest("hex") });
};
