import { env } from "../_generated/server";
import { normalizeTracking, track17 } from "./commerceProviders";
import { movementFor, type Scan, validNumber } from "./parcelPolicy";
export async function readTracking(
  number: string,
  registered = false,
  carrier?: number,
): Promise<Scan> {
  const key = env.TRACK17_API_KEY;
  const unavailable = () => ({ registered, carrier, status: "Unavailable" });
  if (!key || !validNumber(number)) return unavailable();
  try {
    if (!registered) {
      const { code, data } = await track17(key, "register", [{ number }]);
      if (code !== 0 || !data) return unavailable();
      const accepted = data.accepted.find(
        (i) => !!i && typeof i === "object" && "number" in i && i.number === number,
      );
      if (
        !accepted &&
        !data.rejected.some((r) => r.number === number && r.error.code === -18019901)
      )
        return unavailable();
      registered = true;
    }
    const { code, data } = await track17(key, "gettrackinfo", [
      { number, ...(carrier ? { carrier } : {}) },
    ]);
    if (code !== 0 || !data) return unavailable();
    const matches = data.accepted
      .map(normalizeTracking)
      .filter((i) => i.number === number && (!carrier || i.carrier === carrier));
    if (matches.length !== 1) return unavailable();
    const u = matches[0];
    return { registered, carrier: u.carrier, status: u.status, movement: movementFor(u) };
  } catch {
    return unavailable();
  }
}
