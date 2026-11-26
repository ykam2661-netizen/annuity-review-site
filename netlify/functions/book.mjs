import { json, readToken } from "../lib/ghl.mjs";
import { bookCall } from "../lib/funnel.mjs";

export const config = { path: "/api/book" };

export default async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }

  const t = readToken(b.token);
  if (!t) return json({ ok: false, error: "bad_token" }, 401);

  const r = await bookCall(req, { contactId: t.id, tier: t.tier, start: b.start, open: b.open, eventId: b.eventId });
  if (!r.ok) return json({ ok: false, error: r.error }, r.status);
  return json({ ok: true, confirmed: true, appointmentId: r.appointmentId, start: r.start, value: r.value });
};
