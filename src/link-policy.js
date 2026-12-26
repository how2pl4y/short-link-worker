// Public policies are signed by the Worker, never by JavaScript in the page.
export const MAX_LINKS = 100;
export const MAX_EXPIRE_DAYS = 7;
export const MAX_VISITS = 100;
const TICKET_LIFETIME_MS = 2 * 60 * 1000;
const encoder = new TextEncoder(), decoder = new TextDecoder();

export class LinkInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function normalizeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) throw new LinkInputError('请输入有效的网页链接');
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error();
    return url.href;
  } catch {
    throw new LinkInputError('请输入有效的 URL（需以 http:// 或 https:// 开头）');
  }
}

export function validatePublicPolicy(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Number.isSafeInteger(body.expireDays) || body.expireDays < 1 || body.expireDays > MAX_EXPIRE_DAYS ||
      !Number.isSafeInteger(body.maxVisits) || body.maxVisits < 1 || body.maxVisits > MAX_VISITS) {
    throw new LinkInputError('公开短链最多 7 天、100 次访问');
  }
  return { url: normalizeUrl(body.url), expireDays: body.expireDays, maxVisits: body.maxVisits };
}

export function adminInteger(value, label) {
  if (value === undefined || value === null || value === '') return 0;
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !/^\d+$/.test(value))) {
    throw new LinkInputError(label + '必须是非负整数');
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new LinkInputError(label + '必须是非负整数');
  return number;
}

export function expiresForDays(days, now) {
  if (days === 0) return null;
  const expires = now + days * 86400000;
  if (!Number.isSafeInteger(expires) || expires > 8640000000000000) throw new LinkInputError('有效天数过大');
  return expires;
}

function encode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function decode(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
async function digest(value) {
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

async function ticketKey(env) {
  if (!/^[\w-]{43}$/.test(env.TX_SECRET || '')) return null;
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode('short-link-worker/create-ticket/v1\0' + env.TX_SECRET));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function issueTicket(env, policy, code) {
  const now = Date.now();
  const payload = {
    nonce: crypto.randomUUID(), code, urlHash: await digest(policy.url),
    expireDays: policy.expireDays, maxVisits: policy.maxVisits,
    issuedAt: now, ticketExpires: now + TICKET_LIFETIME_MS
  };
  const key = await ticketKey(env);
  if (!key) {
    // Public creation also works before configuring 1017K in local development.
    // The random token points to a server-side policy in the existing KV.
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    await env.LINKS.put('policy:' + token, JSON.stringify(payload), { expirationTtl: TICKET_LIFETIME_MS / 1000 });
    return 'k.' + token;
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(JSON.stringify(payload))));
  const packed = new Uint8Array(iv.length + ciphertext.length);
  packed.set(iv);
  packed.set(ciphertext, iv.length);
  return 's.' + encode(packed);
}

export async function verifyTicket(env, ticket, url) {
  let payload;
  try {
    if (typeof ticket !== 'string' || ticket.length > 512 || !/^[sk]\.[\w-]+$/.test(ticket)) throw new Error();
    const raw = ticket.slice(2);
    if (ticket.startsWith('k.')) {
      if (!/^[\w-]{43}$/.test(raw)) throw new Error();
      payload = await env.LINKS.get('policy:' + raw, 'json');
    } else {
      const bytes = decode(raw);
      if (bytes.length < 29 || encode(bytes) !== raw) throw new Error();
      const key = await ticketKey(env);
      if (!key) throw new Error();
      const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
      payload = JSON.parse(decoder.decode(clear));
    }
  } catch {
    throw new LinkInputError('生成凭证无效，请重新提交');
  }
  const now = Date.now();
  if (!payload || typeof payload.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.nonce) ||
      typeof payload.code !== 'string' || !/^[a-zA-Z0-9]{6}$/.test(payload.code) ||
      !Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.ticketExpires) ||
      payload.ticketExpires !== payload.issuedAt + TICKET_LIFETIME_MS ||
      payload.issuedAt > now || payload.ticketExpires <= now || payload.urlHash !== await digest(url)) {
    throw new LinkInputError('生成凭证无效或已过期，请重新提交');
  }
  const policy = validatePublicPolicy({ url, expireDays: payload.expireDays, maxVisits: payload.maxVisits });
  return { ...payload, ...policy, expireAt: expiresForDays(policy.expireDays, payload.issuedAt) };
}

export async function readJsonObject(request, keys) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    throw new LinkInputError('需要 application/json');
  }
  let body;
  try { body = await request.json(); } catch { throw new LinkInputError('请求数据格式不正确'); }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !keys.includes(key))) {
    throw new LinkInputError('存在无效请求字段');
  }
  return body;
}

