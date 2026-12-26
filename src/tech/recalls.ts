// Safety recalls for a vehicle, from NHTSA's free public recall API (US data, by year/make/model).
// Most recalls on Canadian-market cars match, but this is not Transport Canada's list and it can't tell whether
// THIS car's recall was already done: that needs the VIN at the dealer or Transport Canada.
type Row = Record<string, unknown>;
export interface Recall { campaign: string; date: string; component: string; summary: string; consequence: string; remedy: string; parkIt: boolean; parkOutside: boolean }

const cache = new Map<string, { at: number; p: Promise<Recall[]> }>();
const DAY = 24 * 3600_000;
export function _clearRecalls(): void { cache.clear(); }

async function ask(year: number, make: string, model: string): Promise<Recall[]> {
  const url = `https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${year}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Recall lookup failed (${res.status})`);
  const j = (await res.json()) as Row;
  return ((j.results ?? []) as Row[]).map((r) => ({
    campaign: String(r.NHTSACampaignNumber ?? ''), date: String(r.ReportReceivedDate ?? ''), component: String(r.Component ?? ''),
    summary: String(r.Summary ?? ''), consequence: String(r.Consequence ?? ''), remedy: String(r.Remedy ?? ''),
    parkIt: r.parkIt === true, parkOutside: r.parkOutSide === true,
  })).filter((r) => r.campaign);
}

/**
 * Recalls for a year/make/model. Shopmonkey model names often carry the trim ("Santa Fe XL", "F-150 SuperCrew"),
 * so if the full name finds nothing it tries shorter versions. Cached a day.
 */
export function recallsFor(year: number, make: string, model: string): Promise<Recall[]> {
  const y = Math.round(Number(year)), mk = make.trim(), md = model.trim();
  if (!(y >= 1950 && y <= 2100) || !mk || !md) return Promise.resolve([]);
  const key = `${y}|${mk}|${md}`.toLowerCase(), hit = cache.get(key);
  if (hit && Date.now() - hit.at < DAY) return hit.p;
  const p = (async () => {
    const words = md.split(/\s+/);
    for (let n = words.length; n >= 1; n--) {
      const found = await ask(y, mk, words.slice(0, n).join(' '));
      if (found.length) return found.sort((a, b) => Number(b.parkIt || b.parkOutside) - Number(a.parkIt || a.parkOutside));
    }
    return [];
  })();
  cache.set(key, { at: Date.now(), p }); p.catch(() => cache.delete(key));
  return p;
}
