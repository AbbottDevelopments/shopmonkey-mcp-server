// Inspection photos and videos in the Railway bucket (S3-compatible), with links for Shopmonkey.
// Shopmonkey only takes uploads from approved websites, so the files live in our bucket and each
// inspection item gets one link in its Shopmonkey note that opens every photo and video for that item.
// Settings (Railway variables, referenced from the bucket): MEDIA_ENDPOINT, MEDIA_BUCKET, MEDIA_REGION,
// MEDIA_KEY_ID, MEDIA_SECRET. MEDIA_PATH_STYLE=1 is for local test servers.
// Without them, photos stay on the volume as before and videos can't be taken.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

interface Conf { endpoint: URL; bucket: string; region: string; key: string; secret: string; pathStyle: boolean }

function conf(): Conf | undefined {
  const e = process.env;
  if (!e.MEDIA_ENDPOINT || !e.MEDIA_BUCKET || !e.MEDIA_KEY_ID || !e.MEDIA_SECRET) return undefined;
  try {
    return { endpoint: new URL(e.MEDIA_ENDPOINT), bucket: e.MEDIA_BUCKET, region: e.MEDIA_REGION || 'auto', key: e.MEDIA_KEY_ID, secret: e.MEDIA_SECRET, pathStyle: e.MEDIA_PATH_STYLE === '1' };
  } catch { return undefined; }
}
export const mediaReady = (): boolean => conf() !== undefined;
/** The bucket's web origin, for page security rules (photos are shown from there). */
export function mediaOrigin(): string {
  const c = conf(); if (!c) return '';
  return `${c.endpoint.protocol}//${c.pathStyle ? c.endpoint.host : `${c.bucket}.${c.endpoint.host}`}`;
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hmac = (k: Buffer | string, v: string) => createHmac('sha256', k).update(v).digest();
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

/** A presigned URL (AWS Signature V4, query string), good for `seconds`. */
export function presign(method: 'GET' | 'PUT' | 'DELETE', key: string, seconds = 3600, now = new Date()): string {
  const c = conf(); if (!c) throw new Error('Photo and video storage is not set up yet.');
  const host = c.pathStyle ? c.endpoint.host : `${c.bucket}.${c.endpoint.host}`;
  const path = (c.pathStyle ? `/${c.bucket}/` : '/') + key.split('/').map(enc).join('/');
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8), scope = `${day}/${c.region}/s3/aws4_request`;
  const q: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'], ['X-Amz-Credential', `${c.key}/${scope}`], ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(Math.min(604800, Math.max(1, Math.round(seconds))))], ['X-Amz-SignedHeaders', 'host'],
  ];
  const query = q.map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [method, path, query, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n');
  const kDate = hmac('AWS4' + c.secret, day), kRegion = hmac(kDate, c.region), kService = hmac(kRegion, 's3'), kSign = hmac(kService, 'aws4_request');
  const sig = createHmac('sha256', kSign).update(toSign).digest('hex');
  return `${c.endpoint.protocol}//${host}${path}?${query}&X-Amz-Signature=${sig}`;
}

/** Send a file to the bucket as it arrives (nothing big is held in memory). One try: writes are never retried. */
export async function putObject(key: string, body: Readable | Buffer, size: number, type: string): Promise<void> {
  const r = await fetch(presign('PUT', key, 900), {
    method: 'PUT', body: body as unknown as BodyInit, headers: { 'Content-Type': type, 'Content-Length': String(size) },
    // Node streams a request body only when told it is half-duplex.
    ...({ duplex: 'half' } as Record<string, unknown>),
  });
  if (!r.ok) throw Object.assign(new Error(`The photo store refused it (${r.status}).`), { status: 502 });
}

export async function deleteObject(key: string): Promise<void> {
  const r = await fetch(presign('DELETE', key, 300), { method: 'DELETE' });
  if (!r.ok && r.status !== 404) throw Object.assign(new Error(`The photo store refused the delete (${r.status}).`), { status: 502 });
}

/** An unguessable link token (128 bits). */
export const newToken = (): string => randomBytes(16).toString('base64url');

/** Where the bucket keeps a file: by order, so the shop can find a car's files later. */
export const keyFor = (orderId: string, id: string, type: string): string =>
  `orders/${orderId}/${id}.${type === 'video/quicktime' ? 'mov' : type === 'video/webm' ? 'webm' : type.startsWith('video/') ? 'mp4' : 'jpg'}`;

export const VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'];
export const MAX_VIDEO = 500 * 1024 * 1024;

/* ---- the link line in a Shopmonkey inspection note ---- */
// It reads like "See pictures of tires: <link>". MEDIA_LINK_STYLE=markdown or html writes it as a real link,
// for when Shopmonkey's note box is known to show those as links.
export const LINK_LABEL = 'Photos and video:';
const URL_RE = String.raw`https?:\/\/\S+?\/tech\/m\/[A-Za-z0-9_-]{16,}`;
const LINE = new RegExp(String.raw`\s*(?:(?:Photos and video:|See (?:pictures|video|pictures and video) of [^\n]*?:)\s*${URL_RE}|\[See [^\]\n]*\]\(${URL_RE}\)|<a href="${URL_RE}">[^<\n]*<\/a>)\s*$`);
/** The tech's own words, without our link line. */
export const stripLink = (message: string): string => message.replace(LINE, '').trimEnd();

/** "See pictures of tires" / "See video of front brakes" / "See pictures and video of the battery". */
export function linkLabel(item: string, photos: number, videos: number): string {
  const name = item.trim() || 'this item';
  const first = name.split(/\s+/)[0];
  const lower = /[A-Z].*[A-Z]|\d/.test(first) ? name : name.charAt(0).toLowerCase() + name.slice(1);
  const what = photos && videos ? 'pictures and video' : videos ? (videos > 1 ? 'videos' : 'video') : 'pictures';
  return `See ${what === 'videos' ? 'video' : what} of ${lower}`;
}

/** The note as Shopmonkey should keep it: the tech's words, then the labelled link on its own line. */
export const withLink = (note: string, url?: string, label = 'See pictures'): string => {
  const words = stripLink(note);
  if (!url) return words;
  const style = process.env.MEDIA_LINK_STYLE;
  const line = style === 'markdown' ? `[${label}](${url})` : style === 'html' ? `<a href="${url}">${label}</a>` : `${label}: ${url}`;
  return words ? `${words}\n\n${line}` : line;
};
