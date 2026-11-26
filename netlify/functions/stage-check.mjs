import { env, json } from "../lib/ghl.mjs";
import { syncStages, STAGES } from "../lib/stages.mjs";

// Manual check: /api/stage-check?key=<CLOSE_WEBHOOK_KEY>        -> what would be sent now (nothing is sent)
//               /api/stage-check?key=<CLOSE_WEBHOOK_KEY>&run=1  -> run the sync now
export const config = { path: "/api/stage-check" };

export default async (req) => {
  const url = new URL(req.url);
  const key = env("CLOSE_WEBHOOK_KEY");
  if (!key || url.searchParams.get("key") !== key) return json({ ok: false, error: "unauthorized" }, 401);
  const run = url.searchParams.get("run") === "1";
  const report = await syncStages(new Request(req.url), { dryRun: !run });
  return json({ ok: true, mode: run ? "sent" : "dry run", values: Object.values(STAGES).map((s) => `${s.label} -> ${s.event} $${s.value}`), ...report });
};
