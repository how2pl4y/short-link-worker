/**
 * Cloudflare Worker 短链生成器
 * 前台：1017K user / admin 组可创建，有效期最多7天，访问次数最多100次
 * 后台：1017K 统一通行证鉴权，无视前台限制，最多同时存在100条短链
 *
 * 环境变量（CF Dashboard → Settings → Variables and Secrets）：
 * - APP_SECRET / TX_SECRET  1017K 应用密钥 / 事务密钥
 * - SHORT_HOST               短链主机名，例如 https://s.example.com （不含末尾斜杠）
 *                            未设置时回退到请求的 origin
 */

const SHORT_CODE_LENGTH = 6;         // 短码长度
import { create1017Key, AuthError } from './1017k.js';
import accountScript from './1017k-ui.js';
import { getFrontendHTML, getAdminDashboardHTML, getSignedOutHTML, getUnavailableHTML } from './ui.js';

import { MAX_LINKS, LinkInputError, normalizeUrl, validatePublicPolicy, adminInteger,
  expiresForDays, issueTicket, verifyTicket, readJsonObject } from './link-policy.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/assets/1017k-ui.js') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405);
      }
      return new Response(request.method === 'HEAD' ? null : accountScript, {
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
    if (path === '/signed-out' && request.method === 'GET') {
      return htmlResponse(getSignedOutHTML());
    }

    const frontend = path === '/' || path === '/api/create' || path === '/api/create-ticket';
    // 短链跳转独立于认证服务，创建及管理入口需要应用授权。
    if (frontend || path.startsWith('/auth/') || path === '/admin' || path.startsWith('/admin/')) {
      let key;
      try {
        key = create1017Key(env);
      } catch {
        return new Response('认证服务暂不可用', { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
      const response = await key.handle(request) || (frontend
        ? await handleFrontend(request, env, key)
        : await handleAdmin(request, env, path, key));
      if (/(?:^|;\s*)admin_token=/.test(request.headers.get('Cookie') || '')) {
        response.headers.append('Set-Cookie', 'admin_token=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
      }
      response.headers.set('Cache-Control', 'no-store');
      return response;
    }

    // 短链跳转
    return handleRedirect(request, env, path.slice(1));
  }
};

/* ==================== 工具函数 ==================== */

function generateShortCode(length = SHORT_CODE_LENGTH) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  for (let i = 0; i < length; i++) {
    result += chars[array[i] % chars.length];
  }
  return result;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

/** 获取用于生成短链的基础 URL（优先使用环境变量 SHORT_HOST） */
function getShortBase(env, requestUrl) {
  const host = (env.SHORT_HOST || '').trim().replace(/\/+$/, '');
  if (host) {
    // 支持只写域名或带协议
    if (/^https?:\/\//i.test(host)) return host;
    return `https://${host}`;
  }
  return requestUrl.origin;
}

async function* keysWithPrefix(env, prefix) {
  let cursor;
  do {
    const list = await env.LINKS.list({ prefix, ...(cursor ? { cursor } : {}) });
    yield* list.keys;
    cursor = list.list_complete === false ? list.cursor : undefined;
    if (list.list_complete === false && !cursor) throw new Error('Incomplete link list');
  } while (cursor);
}

function linkKeys(env) {
  return keysWithPrefix(env, 'link:');
}

async function getAllLinks(env) {
  const links = [];
  for await (const item of linkKeys(env)) {
    const value = await env.LINKS.get(item.name, 'json');
    if (value) {
      const { ticketNonce, ...data } = value;
      links.push({ code: item.name.slice('link:'.length), ...data });
    }
  }
  return links;
}

// Reserve capacity using expiring keys in the existing KV namespace. Listing
// both live links and in-flight reservations reduces concurrent overbooking
// where writes are visible. KV has no cross-location atomic transaction.
async function withCapacity(env, code, action) {
  const reservation = `reserve:${Date.now()}:${crypto.randomUUID()}:${code}`;
  await env.LINKS.put(reservation, '1', { expirationTtl: 60 });
  try {
    const pending = [reservation];
    for await (const item of keysWithPrefix(env, 'reserve:')) pending.push(item.name);
    const existing = new Set();
    for await (const item of linkKeys(env)) {
      existing.add(item.name.slice('link:'.length));
      if (existing.size >= MAX_LINKS) {
        throw new LinkInputError(`当前已达上限（${MAX_LINKS} 条），请联系管理员清理`, 403);
      }
    }
    const inFlight = new Set();
    for (const key of pending.sort()) {
      const pendingCode = key.slice(key.lastIndexOf(':') + 1);
      if (!existing.has(pendingCode)) inFlight.add(pendingCode);
    }
    if (![...inFlight].slice(0, MAX_LINKS - existing.size).includes(code)) {
      throw new LinkInputError(`当前已达上限（${MAX_LINKS} 条），请稍后重试`, 403);
    }
    return await action();
  } finally {
    try {
      await env.LINKS.delete(reservation);
    } catch (error) {
      console.error('Short link reservation cleanup failed', error);
    }
  }
}

function validCode(code) {
  return typeof code === 'string' && /^[a-zA-Z0-9]{1,12}$/.test(code) && code !== 'admin';
}

async function unusedCode(env) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const code = generateShortCode();
    if (validCode(code) && !await env.LINKS.get(`link:${code}`)) return code;
  }
  throw new Error('Could not allocate a short code');
}

function linkError(error, fallback = '服务暂不可用，请稍后重试') {
  if (error instanceof LinkInputError) return jsonResponse({ error: error.message }, error.status);
  console.error('Short link operation failed', error);
  return jsonResponse({ error: fallback }, 503);
}

function publicLinkResponse(env, requestUrl, code, data) {
  return jsonResponse({ shortUrl: `${getShortBase(env, requestUrl)}/${code}`, code,
    expireAt: data.expireAt, maxVisits: data.maxVisits });
}

/* ==================== 前台页面 ==================== */

// 标准权限组来自已验证的 1017K 会话，功能权限由本应用定义。
const GROUP_PERMISSIONS = {
  admin: ['links.create.basic', 'links.read', 'links.create', 'links.update', 'links.delete'],
  user: ['links.create.basic'],
  guest: []
};

function permissionsFor(user) {
  return user && Object.hasOwn(GROUP_PERMISSIONS, user.role)
    ? GROUP_PERMISSIONS[user.role]
    : GROUP_PERMISSIONS.guest;
}

async function handleFrontend(request, env, key) {
  const url = new URL(request.url);
  if (url.pathname === '/') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return jsonResponse({ error: 'Method Not Allowed' }, 405);
    try {
      const user = await key.getUser(request);
      const permissions = permissionsFor(user);
      return htmlResponse(getFrontendHTML({
        signedIn: !!user,
        canCreate: permissions.includes('links.create.basic'),
        canManage: permissions.includes('links.read')
      }));
    } catch (error) {
      if (error instanceof AuthError && error.code === 'forbidden') {
        return htmlResponse(getFrontendHTML({ signedIn: true }));
      }
      return htmlResponse(getUnavailableHTML('认证服务暂不可用', '请稍后重试。'), 503);
    }
  }
  if (request.method !== 'POST') return jsonResponse({ error: 'Method Not Allowed' }, 405);
  const guard = await key.requireUser(request);
  if (!guard.ok) return guard.response;
  if (!permissionsFor(guard.user).includes('links.create.basic') || !(await key.verifyCsrf(request))) {
    return key.errorResponse(new AuthError('forbidden'));
  }
  try {
    if (url.pathname === '/api/create-ticket') {
      const body = await readJsonObject(request, ['url', 'expireDays', 'maxVisits']);
      const policy = validatePublicPolicy(body);
      const code = await unusedCode(env);
      return jsonResponse({ ticket: await issueTicket(env, policy, code) });
    }

    const body = await readJsonObject(request, ['url', 'ticket']);
    const policy = await verifyTicket(env, body.ticket, normalizeUrl(body.url));
    const code = policy.code;
    const storageKey = `link:${code}`;
    const usedKey = `ticket-used:${policy.nonce}`;
    const existing = await env.LINKS.get(storageKey, 'json');
    if (existing) {
      // Retries of the same credential return the existing short URL. They
      // never create another URL, extend its expiry or reset its visit count.
      if (existing.ticketNonce === policy.nonce && existing.url === policy.url &&
          existing.expireAt === policy.expireAt && existing.maxVisits === policy.maxVisits) {
        return publicLinkResponse(env, url, code, existing);
      }
      throw new LinkInputError('短码已被占用，请重新生成', 409);
    }
    if (await env.LINKS.get(usedKey)) throw new LinkInputError('生成凭证已使用，请重新提交', 409);
    return await withCapacity(env, code, async () => {
      const current = await env.LINKS.get(storageKey, 'json');
      if (current) {
        if (current.ticketNonce === policy.nonce && current.url === policy.url &&
            current.expireAt === policy.expireAt && current.maxVisits === policy.maxVisits) {
          return publicLinkResponse(env, url, code, current);
        }
        throw new LinkInputError('短码已被占用，请重新生成', 409);
      }
      if (await env.LINKS.get(usedKey)) throw new LinkInputError('生成凭证已使用，请重新提交', 409);
      const now = Date.now();
      if (policy.ticketExpires <= now) throw new LinkInputError('生成凭证已过期，请重新提交');
      // KV is eventually consistent, so a ticket always targets the same key
      // even if multiple requests race. Its expiry is fixed at issuance.
      await env.LINKS.put(usedKey, code, { expirationTtl: Math.max(60, Math.ceil((policy.ticketExpires - now) / 1000) + 60) });
      const data = {
        url: policy.url, createdAt: policy.issuedAt, expireAt: policy.expireAt,
        maxVisits: policy.maxVisits, visits: 0, createdBy: 'frontend', ticketNonce: policy.nonce
      };
      await env.LINKS.put(storageKey, JSON.stringify(data), {
        expirationTtl: Math.ceil((policy.expireAt - now) / 1000) + 3600
      });
      return publicLinkResponse(env, url, code, data);
    });
  } catch (error) {
    return linkError(error, '生成失败，请稍后重试');
  }
}

/* ==================== 短链跳转 ==================== */

async function handleRedirect(request, env, code) {
  if (!code || !/^[a-zA-Z0-9]+$/.test(code)) {
    return htmlResponse(getUnavailableHTML('链接不存在', '请检查分享地址是否完整。'), 404);
  }

  const key = `link:${code}`;
  const raw = await env.LINKS.get(key);
  if (!raw) {
    return htmlResponse(getUnavailableHTML('链接已失效', '链接不存在或已被删除，请联系分享者获取新的链接。'), 404);
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return htmlResponse(getUnavailableHTML('链接暂不可用', '链接数据异常，请联系分享者。'), 404);
  }

  const now = Date.now();

  // 检查过期
  if (data.expireAt && now >= data.expireAt) {
    await env.LINKS.delete(key);
    return htmlResponse(getUnavailableHTML('链接已过期', '该链接已超过设定的有效期，请联系分享者。'), 410);
  }

  // 检查访问次数
  if (data.maxVisits > 0 && data.visits >= data.maxVisits) {
    await env.LINKS.delete(key);
    return htmlResponse(getUnavailableHTML('访问次数已用尽', '请联系分享者获取新的链接。'), 410);
  }

  // 增加访问次数
  data.visits = (data.visits || 0) + 1;
  const ttl = data.expireAt ? Math.ceil((data.expireAt - now) / 1000) + 3600 : undefined;
  try {
    await env.LINKS.put(key, JSON.stringify(data), ttl ? { expirationTtl: ttl } : undefined);
  } catch (error) {
    console.error('Visit could not be recorded', error);
    return htmlResponse(getUnavailableHTML('访问暂时繁忙', '请稍后重试该链接。'), 503);
  }

  // 达到上限后删除
  if (data.maxVisits > 0 && data.visits >= data.maxVisits) {
    await env.LINKS.delete(key);
  }

  try {
    return Response.redirect(normalizeUrl(data.url), 302);
  } catch {
    return htmlResponse(getUnavailableHTML('链接暂不可用', '原始链接无效，请联系分享者。'), 404);
  }
}

async function handleAdmin(request, env, path, key) {
  const url = new URL(request.url);
  const base = getShortBase(env, url);
  const page = (path === '/admin' || path === '/admin/') && request.method === 'GET';
  const permissions = {
    'GET /admin/api/link': 'links.read',
    'GET /admin/api/list': 'links.read',
    'POST /admin/api/create': 'links.create',
    'POST /admin/api/update': 'links.update',
    'POST /admin/api/delete': 'links.delete'
  };
  const permission = page ? 'links.read' : permissions[request.method + ' ' + path];
  if (!permission) return jsonResponse({ error: 'Not Found' }, 404);

  const guard = await key.requireUser(request, { mode: page ? 'page' : 'api' });
  if (!guard.ok) return guard.response;
  const effectivePermissions = permissionsFor(guard.user);
  if (!effectivePermissions.includes(permission)) {
    return key.errorResponse(new AuthError('forbidden'));
  }
  if (request.method === 'POST' && !(await key.verifyCsrf(request))) {
    return key.errorResponse(new AuthError('forbidden'));
  }

  // API
  if (path === '/admin/api/create' && request.method === 'POST') {
    try {
      const body = await readJsonObject(request, ['url', 'code', 'expireDays', 'maxVisits']);
      const longUrl = normalizeUrl(body.url);
      const customCode = body.code;
      const expireDays = adminInteger(body.expireDays, '有效天数');
      const maxVisits = adminInteger(body.maxVisits, '访问次数');

      let code = customCode;
      if (code) {
        if (!validCode(code)) {
          return jsonResponse({ error: '短码只能是 1–12 位字母或数字，且不可使用 admin' }, 400);
        }
        const exists = await env.LINKS.get(`link:${code}`);
        if (exists) return jsonResponse({ error: '短码已存在' }, 400);
      } else {
        code = await unusedCode(env);
      }

      const now = Date.now();
      const expireAt = expiresForDays(expireDays, now);

      const data = {
        url: longUrl,
        createdAt: now,
        expireAt,
        maxVisits: maxVisits || 0,
        visits: 0,
        createdBy: 'admin'
      };

      const options = expireAt ? { expirationTtl: Math.ceil((expireAt - now) / 1000) + 3600 } : {};
      return await withCapacity(env, code, async () => {
        if (await env.LINKS.get(`link:${code}`)) throw new LinkInputError('短码已存在', 409);
        await env.LINKS.put(`link:${code}`, JSON.stringify(data), options);
        return jsonResponse({ shortUrl: `${base}/${code}`, code });
      });
    } catch (e) {
      return linkError(e);
    }
  }

  if (path === '/admin/api/update' && request.method === 'POST') {
    try {
      const body = await readJsonObject(request, ['code', 'url', 'expireDays', 'maxVisits', 'keepExpiry']);
      const { code, keepExpiry = false } = body;
      if (!validCode(code)) return jsonResponse({ error: '无效短码' }, 400);
      const longUrl = body.url === undefined ? undefined : normalizeUrl(body.url);
      const expireDays = adminInteger(body.expireDays, '有效天数');
      const maxVisits = adminInteger(body.maxVisits, '访问次数');

      const key = `link:${code}`;
      const raw = await env.LINKS.get(key);
      if (!raw) return jsonResponse({ error: '短链不存在' }, 404);

      const old = JSON.parse(raw);
      const now = Date.now();
      const expireAt = keepExpiry === true ? old.expireAt : expiresForDays(expireDays, now);

      const data = {
        ...old,
        url: longUrl || old.url,
        expireAt,
        maxVisits: maxVisits || 0
      };

      const options = expireAt ? { expirationTtl: Math.max(60, Math.ceil((expireAt - now) / 1000) + 3600) } : {};
      await env.LINKS.put(key, JSON.stringify(data), options);

      return jsonResponse({ ok: true });
    } catch (e) {
      return linkError(e);
    }
  }

  if (path === '/admin/api/delete' && request.method === 'POST') {
    try {
      const { code } = await readJsonObject(request, ['code']);
      if (!validCode(code)) return jsonResponse({ error: '无效短码' }, 400);
      await env.LINKS.delete(`link:${code}`);
      return jsonResponse({ ok: true });
    } catch (e) {
      return linkError(e);
    }
  }

  if (path === '/admin/api/link' && request.method === 'GET') {
    const code = url.searchParams.get('code');
    if (!validCode(code)) return jsonResponse({ error: '无效短码' }, 400);
    const raw = await env.LINKS.get(`link:${code}`);
    if (!raw) return jsonResponse({ error: '不存在' }, 404);
    const { ticketNonce, ...data } = JSON.parse(raw);
    return jsonResponse(data);
  }

  // 后台页面
  const links = await getAllLinks(env);
  // 按创建时间倒序
  links.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  if (path === '/admin/api/list') return jsonResponse({ links });
  return htmlResponse(getAdminDashboardHTML(links, base, effectivePermissions, MAX_LINKS));
}
