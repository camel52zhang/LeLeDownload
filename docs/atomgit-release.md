# GitHub Actions 构建 → AtomGit Release 同步

## 背景与目标

AtomGit 官方托管 Runner 只有 Ubuntu / EulerOS，自托管也仅支持 Ubuntu / EulerOS，**没有 Windows Runner**，无法在 AtomGit 上直接构建 NSIS 安装包。

因此构建仍留在 GitHub Actions（`windows-latest`），构建完成后由 `scripts/publish-atomgit.mjs` 调用 AtomGit REST API v5，把 exe / sig / latest.json 三个资产同步到 AtomGit Release。目标是「推一次 tag，两边 Release 都自动出现」。

## 一、准备 AtomGit 访问令牌（PAT）

路径：**AtomGit → 设置 → 安全中心 → 访问令牌 → 新建个人访问令牌**。

创建时必须勾选以下 **4 个 scope**，少勾任意一个都会导致 API 返回 403（令牌有效但无权限）：

- `api`
- `read_user`
- `read_repository`
- `write_repository`

403 错误日志会打印这份 scope 清单，便于对照排查。

## 二、配置 GitHub Secret

在 GitHub 仓库 **Settings → Secrets and variables → Actions** 新建 Secret：

- 名称：`ATOMGIT_TOKEN`
- 值：上一步生成的 PAT

`publish-atomgit.mjs` 只从环境变量或标准输入读取 token，**不接受命令行参数**，也不会把 token 写入 argv、日志或 `GITHUB_ENV`。可用 `--token-stdin` 从 stdin 传入。

> ⚠️ **令牌值只显示一次**：AtomGit 在「访问令牌（经典）」创建成功时会弹出令牌值，**关闭后列表页只显示名称与权限、永远不再回显 value**。当时没复制就只能删除该令牌重新创建。
>
> 当前 AtomGit UI 把权限展示为标签（用户 / 组织 / 仓库 / 项目 / PR / Issue … 的「读写」），保持仓库与用户相关权限为**读写**即可满足同步所需的 `api` / `read_user` / `read_repository` / `write_repository`。

## 三、如何触发

1. **推 tag（推荐）**：本地先按发版铁律写入版本戳并 commit（见 `release.yml` 顶部注释），然后
   ```bash
   git tag v26.12.1402
   git push origin v26.12.1402
   # 可选：把源码与 tag 镜像到 AtomGit 仓库（不影响资产同步；资产仍由 GitHub Actions 调 API 同步）
   git push atomgit main
   git push atomgit v26.12.1402
   ```
   注意：AtomGit 仓库没有 Windows Runner，推送到 AtomGit **不会**在 AtomGit 侧触发构建；
   Release 里的 exe / sig / latest.json 始终来自 GitHub Actions 的同步步骤。
2. **workflow_dispatch**：在 GitHub Actions 页面手动触发 Release workflow。注意手动触发时 `GITHUB_REF_NAME` 是分支名，`gen-latest-json.mjs` 会跳过 tag/display 一致性校验，并用 `v<display>` 作为 tag。

流程顺序：构建 → `post-build.mjs` 重命名 → `gen-latest-json.mjs --atomgit-repo ...` 生成两份 latest.json → 上传 GitHub Release → 同步 AtomGit Release。两个文件共享同一 tag；AtomGit 版只有 `url` 不同，`version` / `signature` / `pub_date` 完全一致。

## 四、失败与重跑

同步是**幂等**的：分步失败可能留下不完整的 Release（例如只上传了 exe 没上传 sig），但修复后**重跑同一 workflow / 同一命令即可补齐**——脚本会按名字找到同名旧附件，先 `DELETE /releases/<tag>/attach_files/<id>` 再重新上传，不会重复创建 Release。

失败日志会打印：失败步骤与 HTTP 状态、已完成步骤、缺失文件清单、重跑提示。

### 常见失败对照

| 日志 | 原因 | 处理 |
| --- | --- | --- |
| `ATOMGIT_REQUIRED=1 但缺少 ATOMGIT_TOKEN` | GitHub 仓库没有配 `ATOMGIT_TOKEN` Secret，或 Secret 名字拼错/放在了 Environment secrets | 到 Settings → Secrets and variables → **Actions → Repository secrets** 新建名为 `ATOMGIT_TOKEN` 的 Secret；此时 Build 与 GitHub Release 都已成功，只是 Sync 步骤红，补配后 Re-run failed jobs 即可 |
| `403` + scope 清单 | PAT 权限不足 | 重新生成令牌并给足仓库/用户写权限 |
| `401` | 令牌无效/已过期 | 重新生成 PAT，更新 Secret 后重跑 |
| `429` | AtomGit API 限流 | 稍后重跑（幂等，不会重复建 Release） |

注意：AtomGit 上同名附件直接 PUT 覆盖**无效**（接口返回成功但下载仍是旧字节），所以删除旧附件是必需步骤，不能省略。

## 五、开关

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ATOMGIT_REQUIRED` | 空（等同 `0`） | 设为 `1` 时，缺少 `ATOMGIT_TOKEN` 会直接失败（exit 1）；默认缺 token 只打 warning 并跳过同步，exit 0（便于 fork / 本地调试）。 |
| `ATOMGIT_VERIFY_SHA256` | `1` | 每个附件上传后下载回验 sha256，确保上传的不是旧字节。设为 `0` 可关闭以加快调试，但不建议在生产发版时关闭。 |
| `ATOMGIT_API` | `https://api.atomgit.com/api/v5` | API 根地址，一般无需修改。 |
| `ATOMGIT_WEB` | `https://atomgit.com` | Web 站点根地址，用于构造下载 URL。 |

命令行参数：`--repo --tag --exe --sig --latest-json --dry-run --token-stdin`。`--dry-run` 不联网、不写远端，只打印认证候选顺序、release body、附件计划与下载 URL，适合本地核对。

退出码：`0` 成功或按策略跳过；`1` API / 上传 / 校验失败；`2` 参数或文件缺失。

## 六、重要：Tauri updater endpoints 暂时仍指向 GitHub

**当前不修改 `src-tauri/tauri.conf.json` 的 updater endpoints，仍保持 GitHub。** AtomGit 先只做下载镜像。

原因：AtomGit 的 `/releases/latest/download/<file>` 在文件缺失时会返回 **200 + HTML 页面**（软 404），而不是 404。Tauri updater 只在 non-2XX 响应时才回退到下一个 endpoint，若把 AtomGit 放在首位，遇到缺文件会拿到 HTML 当作更新包，导致自动回退失效。等同步链路稳定运行并确认该行为后再评估是否调整顺序。

另外，POST 创建 Release 后不会自动标记为「最新发行版」，脚本在创建/更新时以及全部完成后都会 PATCH 一次 `release_status=latest`。创建与更新必须使用同一份全量 body（含 `tag_name` / `name` / `body` / `release_status`），PATCH 传部分字段会报 `PARAMETER_ERROR must not be blank`。

## 七、认证与接口要点（排障参考）

- 真正可用的认证是 `PRIVATE-TOKEN` header；`Authorization: Bearer` 也可用；`Authorization: token` 返回 401。文档提到的 `access_token` query 参数作为兜底候选。脚本依次尝试并打印实际命中方式。
- 查重：`GET /releases/tags/<tag>`，失败回退官方写法 `GET /releases/<tag>`。
- Release 没有数字 id，后续一律用 tag 寻址。
- 附件上传两步法：先 `GET /releases/<tag>/upload_url?file_name=<name>` 拿到 OBS 地址和头文件，再 `PUT` 文件字节；没有直接上传接口。
- 自动生成的源码包 `type === 'source'` 无 id、不可删，脚本会跳过，不会上传源码包到 AtomGit Release。
