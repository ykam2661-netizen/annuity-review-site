import { json } from "../lib/ghl.mjs";
import { projectBlueDevice } from "../lib/funnel.mjs";

// The Project Blue number people text to confirm their call. Read from the Project Blue form settings.
export const config = { path: "/api/pb" };

export default async () => {
  const d = await projectBlueDevice();
  return json({ ok: true, phone: d.phone });
};
