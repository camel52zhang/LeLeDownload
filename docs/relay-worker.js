// Cloudflare Worker：Dropbox / Hightail 下载中转（仅供 LeLeDownload 扩展「relay_base」配置使用）
//
// 作用：中国大陆网络无法直连 Dropbox 与 spaces.hightail.com（DNS 污染 + IP 阻断）。
//       - Dropbox：Worker 在 Cloudflare 边缘拉取并流式回传，透传 Range（多线程下载）与 302，
//         保留 Content-Disposition（真实文件名）与 Content-Range（总大小）。
//       - Hightail：API 请求由 Worker 转发（注入 sessionId Cookie）；下载入口
//         download.spaces.hightail.com 由 Worker 拿到 307 的 S3 签名地址后直接 302 给客户端，
//         大文件不走 Worker 流量（S3 在国内可直连）。
//
// 部署：Cloudflare Dashboard → Workers & Pages → Create Worker → 粘贴本文件全部内容 → Deploy
// 绑定自定义域（*.workers.dev 在国内常被干扰，建议用托管在 Cloudflare 的域名）：
//       Worker → Settings → Domains & Routes → Add → Custom Domain → relay.你的域名.com
// 可选防滥用：Worker → Settings → Variables and Secrets → 添加 Secret「RELAY_TOKEN」，
//       然后扩展里的中转地址写成 https://relay.你的域名.com/?token=xxx 即可。
// 客户端配置（扩展 Service Worker 控制台）：
//       chrome.storage.local.set({ relay_base: 'https://relay.你的域名.com/' })
//
// 安全：仅允许访问 Dropbox / Hightail 相关域名（非开放代理），拒绝其他 host；
//       Hightail 下载 307 只放行 amazonaws.com 的 S3 主机；不转发不必要的浏览器头。
// 限制：Workers 免费版 100,000 请求/天、CPU 10ms/请求（网络等待不计 CPU）；响应体流式转发无强制大小限制。

const ALLOWED_HOST_SUFFIXES = ['dropbox.com', 'dropboxusercontent.com', 'dropboxapi.com', 'hightail.com'];
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const PASSTHROUGH_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'content-disposition',
  'accept-ranges',
  'etag',
  'last-modified',
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-Range, Content-Type, X-Relay-Token, X-Relay-Cookie, X-Relay-Referer',
  'Access-Control-Expose-Headers':
    'Content-Disposition, Content-Range, Content-Length, Accept-Ranges, Content-Type',
};

function isAllowedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some((s) => h === s || h.endsWith('.' + s));
}

// Hightail 下载入口（需要 Cookie 才能 307 到 S3 签名地址）
function isHightailDownloadEntry(url) {
  return url.hostname.toLowerCase() === 'download.spaces.hightail.com'
    && url.pathname.startsWith('/api/v1/download/');
}

// S3 签名重定向目标（仅 hightailspaces-*.s3*.amazonaws.com 之类）
function isAllowedS3Host(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h.endsWith('.amazonaws.com') && (h.includes('.s3.') || h.includes('.s3-') || h.startsWith('s3.') || h.startsWith('s3-'));
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: Object.assign({ 'content-type': 'application/json; charset=utf-8' }, CORS_HEADERS),
  });
}

function copyPassthroughHeaders(upstream) {
  const out = new Headers(CORS_HEADERS);
  for (const name of PASSTHROUGH_HEADERS) {
    const v = upstream.headers.get(name);
    if (v !== null) out.set(name, v);
  }
  out.set('Cache-Control', 'no-store');
  return out;
}

export default {
  async fetch(request, env) {
    // CORS 预检（扩展 Service Worker 跨域 fetch 需要）
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse(405, { error: 'method not allowed' });
    }

    const reqUrl = new URL(request.url);

    // 可选访问令牌：设置了 RELAY_TOKEN 后必须携带 ?token=xxx 或 X-Relay-Token
    if (env && env.RELAY_TOKEN) {
      const token = reqUrl.searchParams.get('token') || request.headers.get('x-relay-token') || '';
      if (token !== env.RELAY_TOKEN) {
        return jsonResponse(403, { error: 'forbidden: bad or missing token' });
      }
    }

    const rawTarget = reqUrl.searchParams.get('url');
    if (!rawTarget) {
      return jsonResponse(400, { error: 'missing url parameter' });
    }
    let target;
    try {
      target = new URL(rawTarget);
    } catch (_) {
      return jsonResponse(400, { error: 'bad url parameter' });
    }
    if (target.protocol !== 'https:') {
      return jsonResponse(400, { error: 'only https targets allowed' });
    }
    if (!isAllowedHost(target.hostname)) {
      return jsonResponse(403, { error: 'host not allowed (Dropbox / Hightail only)' });
    }

    const isHightail = target.hostname.toLowerCase().endsWith('hightail.com');

    // 上游请求头：固定原生 UA（实测 Dropbox/Hightail 均接受；浏览器 UA + Range/Referer 会被 Dropbox CDN 403），
    // 强制 identity 避免压缩导致 Content-Length 与流式正文不一致；Dropbox 不透传 Cookie/Referer。
    const upstreamHeaders = new Headers();
    upstreamHeaders.set('User-Agent', 'LeLe-Download/1.0');
    upstreamHeaders.set('Accept-Encoding', 'identity');
    if (isHightail) {
      // Hightail API/下载入口需要 sessionId Cookie 与 Referer。
      // 扩展 fetch 不能手设 Cookie/Referer → 用 X-Relay-* 自定义头；App 下载时则直接带 Cookie/Referer。
      const cookie = request.headers.get('x-relay-cookie') || request.headers.get('cookie') || '';
      if (cookie) upstreamHeaders.set('Cookie', cookie);
      const ref = request.headers.get('x-relay-referer') || request.headers.get('referer') || '';
      upstreamHeaders.set('Referer', ref || 'https://spaces.hightail.com/');
    }
    const range = request.headers.get('range');
    if (range) upstreamHeaders.set('Range', range);
    const ifRange = request.headers.get('if-range');
    if (ifRange) upstreamHeaders.set('If-Range', ifRange);

    // Hightail 下载入口：只取 307 的 S3 签名地址并 302 给客户端（Range 由客户端带到 S3），不代理大文件字节。
    if (isHightailDownloadEntry(target)) {
      const h = new Headers(upstreamHeaders);
      h.delete('Range');
      h.delete('If-Range');
      let first;
      try {
        first = await fetch(target.toString(), { method: 'GET', headers: h, redirect: 'manual' });
      } catch (e) {
        return jsonResponse(502, { error: 'upstream fetch failed: ' + String((e && e.message) || e) });
      }
      if (REDIRECT_STATUS.has(first.status)) {
        const loc = first.headers.get('location');
        try {
          if (first.body) await first.body.cancel();
        } catch (_) {
          /* ignore */
        }
        if (!loc) return jsonResponse(502, { error: 'upstream redirect without location' });
        let next;
        try {
          next = new URL(loc, target);
        } catch (_) {
          return jsonResponse(502, { error: 'bad upstream redirect location' });
        }
        if (next.protocol !== 'https:' || !isAllowedS3Host(next.hostname)) {
          return jsonResponse(502, { error: 'upstream redirect to disallowed host' });
        }
        // 可选：若你的网络连 S3 也不通，在 Worker 环境变量设 HIGHTAIL_PROXY=1，
        // 改为由 Worker 流式代理 S3 响应（消耗 Worker 流量/请求，但保证可用）。
        if (env && env.HIGHTAIL_PROXY === '1') {
          const s3Headers = new Headers();
          s3Headers.set('User-Agent', 'LeLe-Download/1.0');
          s3Headers.set('Accept-Encoding', 'identity');
          const s3Range = request.headers.get('range');
          if (s3Range) s3Headers.set('Range', s3Range);
          let s3;
          try {
            s3 = await fetch(next.toString(), { method: request.method, headers: s3Headers, redirect: 'follow' });
          } catch (e) {
            return jsonResponse(502, { error: 's3 fetch failed: ' + String((e && e.message) || e) });
          }
          return new Response(request.method === 'HEAD' ? null : s3.body, {
            status: s3.status,
            statusText: s3.statusText,
            headers: copyPassthroughHeaders(s3),
          });
        }
        const headers = new Headers(CORS_HEADERS);
        headers.set('Location', next.toString());
        headers.set('Cache-Control', 'no-store');
        return new Response(null, { status: 302, headers });
      }
      // 非跳转（如 401/404）：原样透传状态与正文，便于客户端显示错误
      return new Response(request.method === 'HEAD' ? null : first.body, {
        status: first.status,
        statusText: first.statusText,
        headers: copyPassthroughHeaders(first),
      });
    }

    // 手动跟随 302（确保每一跳都带上 Range，且跳转后仍限定允许的域名）
    let current = target.toString();
    let upstream = null;
    let lastError = '';
    for (let hop = 0; hop < 6; hop++) {
      try {
        upstream = await fetch(current, {
          method: request.method,
          headers: upstreamHeaders,
          redirect: 'manual',
        });
      } catch (e) {
        lastError = String((e && e.message) || e);
        upstream = null;
        break;
      }
      if (!REDIRECT_STATUS.has(upstream.status)) break;
      const loc = upstream.headers.get('location');
      try {
        if (upstream.body) await upstream.body.cancel();
      } catch (_) {
        /* ignore */
      }
      if (!loc) break;
      let next;
      try {
        next = new URL(loc, current);
      } catch (_) {
        return jsonResponse(502, { error: 'bad upstream redirect location' });
      }
      if (next.protocol !== 'https:') {
        return jsonResponse(502, { error: 'upstream redirect to non-https' });
      }
      if (!isAllowedHost(next.hostname)) {
        return jsonResponse(502, { error: 'upstream redirect to disallowed host' });
      }
      current = next.toString();
    }

    if (!upstream) {
      return jsonResponse(502, { error: 'upstream fetch failed: ' + lastError });
    }

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: copyPassthroughHeaders(upstream),
    });
  },
};
