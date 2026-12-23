# 用 Cloudflare Worker 自建 Dropbox 中转（免 VPN 解析 / 下载）

中国大陆网络无法直连 Dropbox（DNS 污染 + IP 阻断）。如果你有 Cloudflare 账号，可以部署一个只转发 Dropbox 域名的 Worker 作为中转：扩展在海外拉取元信息与文件并流式回传，桌面下载器照常多线程（Range）下载，全程不需要开 VPN 或代理软件。

> 本质仍是「你自有的海外出口」，只是托管在 Cloudflare，自己不维护服务器。

## 一、准备工作

1. 一个 **托管在 Cloudflare 的域名**（域名 NS 指向 Cloudflare）。
   - `*.workers.dev` 在国内大部分地区被干扰/无法访问，**强烈建议绑定自定义域**（如 `relay.example.com`）。
2. Cloudflare 免费账号即可（免费版：100,000 请求/天、CPU 10ms/请求；网络等待不计 CPU；响应体流式转发无强制大小限制）。

## 二、部署 Worker

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Workers & Pages** → **Create** → **Create Worker**。
2. 起个名字（如 `dropbox-relay`）→ **Deploy**。
3. 点 **Edit code**，删掉模板代码，把仓库里的 [`docs/dropbox-relay-worker.js`](./dropbox-relay-worker.js) **全部内容**粘贴进去 → **Deploy**。
4. 绑定自定义域：进入该 Worker → **Settings** → **Domains & Routes** → **Add** → **Custom Domain** → 填 `relay.你的域名.com` → 保存并等待证书签发（通常 1 分钟内）。

### 可选：防滥用（强烈建议）

Worker 只允许请求 Dropbox 相关域名，不是开放代理；但地址一旦泄漏，别人仍可借用你的额度。可加一个令牌：

1. Worker → **Settings** → **Variables and Secrets** → 添加 **Secret**，名称 `RELAY_TOKEN`，值自定（如一串随机字符）。
2. 客户端配置的中转地址带上 token：`https://relay.你的域名.com/?token=你的令牌`。

### 自测

用系统自带的 curl 验证（把链接换成你的分享链接，`dl=0` 即可）：

```bash
curl -sS -D - -o /dev/null -G "https://relay.你的域名.com/" \
  --data-urlencode "url=https://www.dropbox.com/scl/fi/p8sq75jbx1xeuirp1002z/PLEATED-CUPS-CORSET.ai?rlkey=ep7jfyu63v7cdazi162ey52di&st=ltj0t6dv&dl=1"
```

期望看到 `HTTP/1.1 206 Partial Content`（或 200）以及响应头：

- `content-disposition: attachment; filename="..."`
- `content-range: bytes 0-0/...`（发送 `Range: bytes=0-0` 时）或 `content-length: ...`

> 提示：Worker 会手动跟随 Dropbox 的 302 并保留 Range，上游统一用原生 UA 且不带 Cookie/Referer，避免 CDN 对浏览器 UA + Range/Referer 返回 403。

## 三、在乐乐下载器里启用

当前扩展已内置中转支持（`background.js` 读取 `chrome.storage.local.dropbox_relay`）。配置一次即可：

1. 打开浏览器 `chrome://extensions` → 找到「乐乐下载器」扩展 → 点 **Service Worker**（打开扩展控制台）。
2. 执行（地址换成你自己的；有 token 就带上）：

```js
chrome.storage.local.set({
  dropbox_relay: 'https://relay.你的域名.com/'   // 有 token 时：'https://relay.你的域名.com/?token=你的令牌'
})
```

3. 关掉 VPN / 代理软件，回到乐乐下载器「网盘解析」粘贴 Dropbox 分享链接 → 解析 → 加入下载。
   - 解析请求与下载请求都会走 `https://relay.你的域名.com/?url=...`；
   - 任务里看到的下载地址会以你的中转域名为前缀，属正常现象。

取消中转（恢复直连）：

```js
chrome.storage.local.remove('dropbox_relay')
```

> 注意：扩展代码更新后需在 `chrome://extensions` 重新加载扩展，再执行上面的配置。

## 四、原理与注意事项

- 请求格式：`GET https://relay.你的域名.com/?url=<encodeURIComponent(原始 Dropbox 地址)>`（可附加 `&token=...`）。
- Worker 仅在 host 属于 `dropbox.com` / `*.dropbox.com` / `*.dropboxusercontent.com` / `*.dropboxapi.com` 时才转发，其他 host 返回 403；跳转后的每一跳也会校验域名。
- 透传 `Range` / `If-Range`（多线程分片、续传、1 字节探测都可用），回传 `Content-Range`、`Content-Length`、`Content-Disposition`、`Content-Type`、`Accept-Ranges` 等头，并带 CORS 头供扩展跨域读取。
- 上游固定 `User-Agent: LeLe-Download/1.0` 与 `Accept-Encoding: identity`，不透传 Cookie/Referer/浏览器 UA。
- 覆盖范围：网盘解析面板、网页点下载接管（分享页优先 / CDN 回退）都会走中转。
- 流量与额度：文件字节经 Worker 流式转发，消耗 Cloudflare Workers 请求数（每次分片下载是一次请求，免费版 10 万次/天，一般个人使用足够）。若下载超大文件，注意免费套餐的每日请求数。
- 若以后不用了：在 Cloudflare 删除该 Worker 或解绑自定义域，并在扩展里 `chrome.storage.local.remove('dropbox_relay')`。
