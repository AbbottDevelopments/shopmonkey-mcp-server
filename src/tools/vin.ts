// VIN check and decode. The decode uses the US government's free vPIC service (NHTSA), which covers every
// vehicle sold in North America, Canadian cars included (VINs are the same format on both sides of the border).
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolHandlerMap } from '../types/tools.js';

type Row = Record<string, unknown>;

const VALUES: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

/** Uppercase, strip spaces/dashes, and fix letters that VINs never use (I, O, Q look like 1, 0, 0). */
export function cleanVin(v: unknown): string {
  return String(v ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/I/g, '1').replace(/[OQ]/g, '0');
}

/** True when the 9th character matches the VIN check digit (all North American VINs since 1981). */
export function vinCheckOk(vin: string): boolean {
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ch = vin[i];
    const v = /\d/.test(ch) ? Number(ch) : VALUES[ch];
    if (v === undefined) return false;
    sum += v * WEIGHTS[i];
  }
  const r = sum % 11;
  return vin[8] === (r === 10 ? 'X' : String(r));
}

const cache = new Map<string, Promise<Row>>();

/** Year, make, model, trim, engine, drivetrain and body for a VIN. */
export async function decodeVin(raw: unknown): Promise<Row> {
  const vin = cleanVin(raw);
  if (vin.length !== 17) return { vin, valid: false, error: 'A VIN has 17 characters.' };
  const checkDigitOk = vinCheckOk(vin);
  const hit = cache.get(vin);
  if (hit) return hit;
  const p = (async () => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${vin}?format=json`, { signal: ctrl.signal });
      const body = (await res.json()) as Row;
      const r = ((body.Results as Row[] | undefined) ?? [])[0] ?? {};
      const s = (k: string) => { const v = String(r[k] ?? '').trim(); return v && v !== 'Not Applicable' ? v : undefined; };
      const litres = s('DisplacementL') ? `${Number(s('DisplacementL')).toFixed(1)}L` : undefined;
      const cyl = s('EngineCylinders');
      const layout = s('EngineConfiguration');
      const engine = [litres, cyl ? (layout?.startsWith('V') ? `V${cyl}` : layout?.startsWith('In') ? `I${cyl}` : `${cyl} cyl`) : undefined, s('FuelTypePrimary') === 'Diesel' ? 'Diesel' : undefined, s('EngineModel')].filter(Boolean).join(' ') || undefined;
      const year = s('ModelYear') ? Number(s('ModelYear')) : undefined;
      const make = s('Make') ? String(s('Make')).replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase()) : undefined;
      return {
        vin, valid: Boolean(year && make), checkDigitOk,
        year, make, model: s('Model'), trim: s('Trim') ?? s('Series'), engine,
        drivetrain: s('DriveType'), body: s('BodyClass'), fuel: s('FuelTypePrimary'), transmission: s('TransmissionStyle'),
        fuelInjection: s('FuelInjectionType'), directInjection: /direct injection|GDI/i.test(String(s('FuelInjectionType') ?? '')) || undefined,
        note: !checkDigitOk ? 'The check digit does not match: one character is probably misread. Confirm the VIN.' : undefined,
        source: 'NHTSA vPIC VIN decoder',
      };
    } finally { clearTimeout(t); }
  })();
  cache.set(vin, p);
  p.catch(() => cache.delete(vin));
  return p;
}

export const definitions: Tool[] = [
  {
    name: 'lookup_vin_details',
    description: 'Decode a VIN into year, make, model, trim, engine, drivetrain and body (free NHTSA decoder, works for Canadian vehicles too) and check its check digit. Use when a vehicle has a VIN but missing details, or to confirm a VIN read from a photo.',
    inputSchema: { type: 'object' as const, properties: { vin: { type: 'string' } }, required: ['vin'] },
  },
];

export const handlers: ToolHandlerMap = {
  async lookup_vin_details(args) {
    try {
      const r = await decodeVin(args.vin);
      return { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }], ...(r.valid ? {} : { isError: true }) };
    } catch (e) {
      return { content: [{ type: 'text', text: `VIN decoder unavailable: ${(e as Error).message}` }], isError: true };
    }
  },
};
