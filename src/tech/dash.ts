// Dash photo: read the odometer and any warning lights from a picture of the instrument cluster,
// then (after the tech confirms the number) save the mileage on the work order and the vehicle.
import { shopmonkeyRequest, sanitizePathParam as sp } from '../client.js';
import { changed, editable, fail, inOrder, type Row } from './shop.js';

export interface DashReading { odometer: number | null; unit: 'km' | 'mi' | null; lights: string[]; unsure?: string }

export function parseDash(text: string): DashReading {
  let o: Row = {};
  try { o = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Row; } catch { /* nothing readable */ }
  const raw = typeof o.odometer === 'number' ? o.odometer : Number(String(o.odometer ?? '').replace(/[^\d.]/g, ''));
  const odometer = Number.isFinite(raw) && raw > 0 && raw < 2_000_000 ? Math.round(raw) : null;
  const u = String(o.unit ?? '').toLowerCase();
  const unit = u.startsWith('k') ? 'km' : u.startsWith('m') ? 'mi' : null;
  const lights = (Array.isArray(o.lights) ? o.lights : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
  return { odometer, unit, lights, unsure: typeof o.unsure === 'string' && o.unsure ? o.unsure : undefined };
}

export async function readDash(jpegBase64: string): Promise<DashReading> {
  if (!process.env.ANTHROPIC_API_KEY) throw fail(503, 'Photo reading is not set up yet (ANTHROPIC_API_KEY on Railway).');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': String(process.env.ANTHROPIC_API_KEY), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-6', max_tokens: 400,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64 } },
        { type: 'text', text: 'This is a photo of a vehicle instrument cluster taken by a mechanic. 1) Read the ODOMETER (total distance; ignore trip A/B, range and fuel economy numbers) and its unit (km or mi). 2) List every warning or indicator light that is lit (e.g. "Check engine", "ABS", "Tire pressure (TPMS)", "Airbag", "Oil pressure", "Battery/charging", "Brake system", "Traction control", "Service due"). Reply with JSON only: {"odometer": <number or null>, "unit": "km"|"mi"|null, "lights": ["..."], "unsure": "<what was hard to read, or empty>"}' },
      ] }],
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Row;
  if (!res.ok) throw fail(502, String(((data.error ?? {}) as Row).message ?? `Photo reading failed (${res.status})`));
  return parseDash(((data.content ?? []) as Row[]).filter((b) => b.type === 'text').map((b) => String(b.text)).join(''));
}

/** Save the mileage as the work order's mileage in, and on the vehicle if it's higher than what's on file. */
export const saveMileage = (orderId: string, mileage: number, unit: 'km' | 'mi'): Promise<Row> => inOrder(orderId, async () => {
  if (!Number.isInteger(mileage) || mileage <= 0 || mileage >= 2_000_000) throw fail(400, 'That mileage does not look right.');
  const o = await editable(orderId, true);
  await shopmonkeyRequest('PUT', `/order/${sp(orderId)}`, { mileageIn: mileage });
  let vehicle = false;
  const vid = typeof o.vehicleId === 'string' ? o.vehicleId : '';
  if (vid) {
    try {
      const v = await shopmonkeyRequest<Row>('GET', `/vehicle/${sp(vid)}`);
      if (!(Number(v.mileage ?? 0) > mileage)) {
        await shopmonkeyRequest('PUT', `/vehicle/${sp(vid)}`, { mileage, mileageUnit: unit === 'mi' ? 'Mile' : 'Kilometer' });
        vehicle = true;
      }
    } catch { /* the order has it; the vehicle can catch up later */ }
  }
  changed(orderId);
  return { saved: true, mileage, unit, vehicle };
});
