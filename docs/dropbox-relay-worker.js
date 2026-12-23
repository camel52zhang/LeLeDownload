// Cloudflare Worker：Dropbox 下载中转（仅供 LeLeDownload 扩展「dropbox_relay」配置使用）
//
// 作用：中国大陆网络无法直连 Dropbox（DNS 污染 + IP 阻断），本 Worker 在 Cloudflare 边缘
//       拉取 Dropbox 并流式回传给扩展 / 桌面下载器，支持 Range 分片（多线程下载）与 302 跟随，
//       保留 Content-Disposition（真实文件名）与 Content-Range（总大小）。
//
// 部署：Cloudflare Dashboard → Workers & Pages → Create Worker → 粘贴本文件全部内容 → Deploy
// 绑定自定义域（*.workers.dev 在国内常被干扰，建议用托管在 Cloudflare 的域名）：
//       Worker → Settings → Domains & Routes → Add → Custom Domain → relay.你的域名.com
// 可选防滥用：Worker → Settings → Variables and Secrets → 添加 Secret「RELAY_TOKEN」，
//       然后扩展里的中转地址写成 https://relay.你的域名.com/?token=xxx 即可。
// 客户端配置（扩展 Service Worker 控制台）：
//       chrome.storage.local.set({ dropbox_relay: 'https://relay.你的域名.com/' })
//
// 安全：仅允许访问 Dropbox 相关域名（非开放代理），拒绝其他 host；不转发 Cookie / Referer。
// 限制：Workers 免费版 100,000 请求/天、CPU 10ms/请求（网络等待不计 CPU）；响应体无强制大小限制（流式）。

const ALLOWED_HOST_SUFFIXES = ['dropbox.com', 'dropboxusercontent.com', 'dropboxapi.com'];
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
  'Access-Control-Allow-Headers': 'Range, If-Range, Content-Type, X-Relay-Token',
  'Access-Control-Expose-Headers':
    'Content-Disposition, Content-Range, Content-Length, Accept-Ranges, Content-Type',
};

function isAllowedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some((s) => h === s || h.endsWith('.' + s));
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: Object.assign({ 'content-type': 'application/json; charset=utf-8' }, CORS_HEADERS),
  });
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
      return jsonResponse(403, { error: 'host not allowed (Dropbox only)' });
    }

    // 上游请求头：固定原生 UA（浏览器 UA + Range/Referer 会被 Dropbox CDN 403），
    // 强制 identity 避免压缩导致 Content-Length 与流式正文不一致；不透传 Cookie/Referer。
    const upstreamHeaders = new Headers();
    upstreamHeaders.set('User-Agent', 'LeLe-Download/1.0');
    upstreamHeaders.set('Accept-Encoding', 'identity');
    const range = request.headers.get('range');
    if (range) upstreamHeaders.set('Range', range);
    const ifRange = request.headers.get('if-range');
    if (ifRange) upstreamHeaders.set('If-Range', ifRange);

    // 手动跟随 302（确保每一跳都带上 Range，且跳转后仍限定 Dropbox 域名）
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

    const outHeaders = new Headers(CORS_HEADERS);
    for (const name of PASSTHROUGH_HEADERS) {
      const v = upstream.headers.get(name);
      if (v !== null) outHeaders.set(name, v);
    }
    outHeaders.set('Cache-Control', 'no-store');

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};
