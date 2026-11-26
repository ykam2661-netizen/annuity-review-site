import { syncStages } from "../lib/stages.mjs";

// Every 5 minutes: send new GHL Marketing Pipeline stage moves to Meta.
export const config = { schedule: "*/5 * * * *" };

export default async () => {
  try {
    const r = await syncStages(new Request("https://chapterretire.cc/stage-sync"));
    console.log("stage-sync", JSON.stringify({ checked: r.checked, sent: r.sent.length, skipped: r.skipped.length }));
  } catch (e) {
    console.error("stage-sync failed", e?.message);
  }
};
