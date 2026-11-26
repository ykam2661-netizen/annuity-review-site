import { json } from "../lib/ghl.mjs";
import { createLead } from "../lib/funnel.mjs";

export const config = { path: "/api/lead" };

export default async (req) => {
  if (req.method !== "POST") return json({ ok: false, error: "method" }, 405);
  let b;
  try { b = await req.json(); } catch { return json({ ok: false, error: "bad_json" }, 400); }

  // Honeypot: bots fill the hidden "company" field. Pretend success, save nothing.
  if (b.company) return json({ ok: true, token: "" });

  const r = await createLead(req, b);
  if (!r.ok) return json({ ok: false, error: r.error }, r.status);
  return json({ ok: true, token: r.token, value: r.value });
};
