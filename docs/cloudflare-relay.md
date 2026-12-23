# 用 Cloudflare Worker 自建 Dropbox / Hightail 中转（免 VPN 解析 / 下载）

中国大陆网络无法直连 Dropbox 与 `spaces.hightail.com`（DNS 污染 + IP 阻断，实测直连均超时、DNS 解析到 Facebook 等污染 IP）。如果你有 Cloudflare 账号，可以部署一个只转发 Dropbox / Hightail 域名的 Worker 作为中转，全程不需要开 VPN 或代理软件。

> 本质仍是「你自有的海外出口」，只是托管在 Cloudflare，自己不维护服务器。
>
> 两类服务处理方式不同：
> - **Dropbox**：Worker 拉取并流式回传（透传 Range，支持多线程），消耗 Worker 流量。
> - **Hightail**：Worker 只转发 API 请求（注入 sessionId Cookie）并解析下载入口的 307，**直接 302 到 S3 签名地址**，大文件由下载器直连 S3（国内可直连，不耗 Worker 流量）。若你所在网络连 S3 也不通，可设 Worker 环境变量 `HIGHTAIL_PROXY=1` 改为全量流式代理。

## 一、准备工作

1. 一个 **托管在 Cloudflare 的域名**（域名 NS 指向 Cloudflare）。
   - `*.workers.dev` 在国内大部分地区被干扰/无法访问，**强烈建议绑定自定义域**（如 `relay.example.com`）。
2. Cloudflare 免费账号即可（免费版：100,000 请求/天、CPU 10ms/请求；网络等待不计 CPU；响应体流式转发无强制大小限制）。

## 二、部署 Worker

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Workers & Pages** → **Create** → **Create Worker**。
2. 起个名字（如 `lele-relay`）→ **Deploy**。
3. 点 **Edit code**，删掉模板代码，把仓库里的 [`docs/relay-worker.js`](./relay-worker.js) **全部内容**粘贴进去 → **Deploy**。
4. 绑定自定义域：进入该 Worker → **Settings** → **Domains & Routes** → **Add** → **Custom Domain** → 填 `relay.你的域名.com` → 保存并等待证书签发（通常 1 分钟内）。

### 可选配置

- **防滥用 Token（强烈建议）**：Worker → **Settings** → **Variables and Secrets** → 添加 **Secret** `RELAY_TOKEN`（随机串），客户端配置的中转地址带上 token：`https://relay.你的域名.com/?token=你的令牌`。
- **Hightail 全量代理（一般不需要）**：若你所在网络无法直连 `*.s3.amazonaws.com`，添加变量 `HIGHTAIL_PROXY` = `1`，Worker 会把 S3 文件响应也流式代理回传（会消耗 Worker 流量；注意大文件分片请求多，留意免费版每日 10 万请求额度）。

### 自测

**Dropbox**（把链接换成你的分享链接，`dl=0` 即可）：

```bash
curl -sS -D - -o /dev/null -G "https://relay.你的域名.com/" \
  --data-urlencode "url=https://www.dropbox.com/scl/fi/p8sq75jbx1xeuirp1002z/PLEATED-CUPS-CORSET.ai?rlkey=ep7jfyu63v7cdazi162ey52di&st=ltj0t6dv&dl=1"
```

期望 `206 Partial Content`（或 200），响应头带 `content-disposition: attachment; filename="..."`、`content-range` / `content-length`。

**Hightail**（用你的分享链接 `https://spaces.hightail.com/receive/3xB6Qborg4`）：

```bash
# 1) 取 sessionId
curl -sS -G "https://relay.你的域名.com/" \
  --data-urlencode "url=https://api.spaces.hightail.com/api/v1/auth/sessionInfo?cacheBuster=1"
# → 返回 JSON 含 sessionId

# 2) 用 sessionId 访问空间接口（把 <SID> 换成上一步结果）
curl -sS -G "https://relay.你的域名.com/" \
  -H "X-Relay-Cookie: sessionId=<SID>" \
  -H "X-Relay-Referer: https://spaces.hightail.com/" \
  --data-urlencode "url=https://api.spaces.hightail.com/api/v1/spaces/url/3xB6Qborg4?status=SEND"
# → 返回 space id

# 3) 下载入口应返回 302，Location 指向 hightailspaces-*.s3.amazonaws.com 签名地址
curl -sS -D - -o /dev/null -G "https://relay.你的域名.com/" \
  -H "X-Relay-Cookie: sessionId=<SID>" \
  -H "X-Relay-Referer: https://spaces.hightail.com/" \
  --data-urlencode "url=https://download.spaces.hightail.com/api/v1/download/<versionId>?redirectOnError=%2Freceive%2F3xB6Qborg4"
```

## 三、在乐乐下载器里启用

扩展已内置中转设置界面（`chrome.storage.local.relay_base`），不需要手工执行命令：

1. **方式 A（推荐）**：点击浏览器工具栏的「乐乐下载器」图标 → 在「网络中转（Dropbox / Hightail）」输入框填入中转地址（有 token 就带上），点「保存」。
2. **方式 B**：打开 `chrome://extensions` → 找到「乐乐下载器」→ 点「扩展程序选项」（或弹窗底部「设置」）→ 填写中转地址保存。
3. 保存后立即生效（如未生效，在 `chrome://extensions` 重新加载扩展一次）。

地址示例：

```
https://relay.你的域名.com/
https://relay.你的域名.com/?token=你的令牌
```

> 早期文档里的键名 `dropbox_relay` 仍兼容（`relay_base` 优先）；在界面里保存时会自动清理旧键。
>
> 高级用法（命令行/脚本）：在扩展 Service Worker 控制台执行 `chrome.storage.local.set({ relay_base: 'https://relay.你的域名.com/' })`，与界面等价。

4. 关掉 VPN / 代理软件，回到乐乐下载器「网盘解析」粘贴 Dropbox 或 Hightail 分享链接 → 解析 → 加入下载。
   - Dropbox：解析探测与下载地址都会走 `https://relay.你的域名.com/?url=...`；
   - Hightail：API 请求走中转（扩展用 `X-Relay-Cookie` / `X-Relay-Referer` 自定义头注入 sessionId），下载地址为 `https://relay.你的域名.com/?url=<下载入口>`，下载时 Worker 302 到 S3 签名地址，下载器直连 S3；
   - 任务里看到的地址以你的中转域名为前缀，属正常现象。

取消中转（恢复直连）：在弹窗/选项页点「清除」，或在控制台执行 `chrome.storage.local.remove('relay_base')`。

> 注意：扩展代码更新后需在 `chrome://extensions` 重新加载扩展，再执行上面的配置。

## 四、原理与注意事项

- 请求格式：`GET https://relay.你的域名.com/?url=<encodeURIComponent(原始地址)>`（可附加 `&token=...`）。
- 域名白名单：`dropbox.com`、`*.dropbox.com`、`*.dropboxusercontent.com`、`*.dropboxapi.com`、`hightail.com`、`*.hightail.com`；其他 host 返回 403，Dropbox 跳转的每一跳都会校验域名。
- 上游统一 `User-Agent: LeLe-Download/1.0` 与 `Accept-Encoding: identity`（实测 Dropbox 与 Hightail 均接受原生 UA；浏览器 UA + Range/Referer 会被 Dropbox CDN 403）。
- 透传 `Range` / `If-Range`（Dropbox 多线程分片、续传、1 字节探测都可用），回传 `Content-Range`、`Content-Length`、`Content-Disposition`、`Content-Type`、`Accept-Ranges` 等头并带 CORS 头供扩展跨域读取。
- Hightail 专属：Worker 对 `download.spaces.hightail.com/api/v1/download/*` 仅取 307 的 `Location`（校验必须是 `*.amazonaws.com` 的 S3 主机），返回 302 给下载器；Cookie/Referer 由扩展（`X-Relay-Cookie` / `X-Relay-Referer`）或下载器（`Cookie` / `Referer` 头）提供。非跳转错误（如 401/404）原样透传。
- 覆盖范围：网盘解析面板、网页点下载接管（Dropbox 分享页优先 / CDN 回退；Hightail versionId 匹配）都会走中转。
- 流量与额度：Dropbox 文件字节经 Worker 流式转发；Hightail 默认只有 API 与下载入口请求经 Worker，S3 文件字节不走 Worker。个人使用一般远低于免费版 10 万请求/天。
- 若以后不用了：在 Cloudflare 删除该 Worker 或解绑自定义域，并在扩展里 `chrome.storage.local.remove('relay_base')`。
