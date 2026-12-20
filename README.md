<p align="center"><img src="assets/icon.svg" width="88" alt="gzh icon"></p>

# gzh · 微信公众号 MCP 与 CLI

[![Node.js](https://img.shields.io/badge/Node.js-22.18%2B-43853d)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**v2 是原生 TypeScript 实现。** 无参数启动 stdio MCP 服务，保留 `gzh mcp` 和 CLI 子命令。使用官方 MCP SDK，npm 包自带所需的 JavaScript 和三套排版主题，不调用 Go、不下载平台二进制。

> **项目来源与致谢**：`elves-ai/gzh-mcp` 基于 [xiayuguo/gzh](https://github.com/xiayuguo/gzh) 的源码继续开发，沿用原项目的 `gzh` 命令和 [MIT 许可证](LICENSE)。感谢原作者 [xiayuguo](https://github.com/xiayuguo) 和所有贡献者。本仓库在原有 CLI 和 MCP 服务的基础上，增加了 `draft.json` 图文包导入，并改进了凭证隔离和发布前检查。

适用于 Claude Code、Codex、Cursor 等支持 stdio 的客户端。无需微信凭据即可发现工具、预览本地图文和渲染 Markdown。原 Go 实现见 [v1.0.2](https://github.com/elves-ai/gzh-mcp/releases/tag/v1.0.2)，本仓库的 `cmd/` 和 `internal/` 仅作 v1 维护和兼容性对照，不进入 npm 包。

## 核心亮点

- **MCP 优先**：同一个 npm 包提供 21 个工具及 CLI，共用参数校验与业务实现。
- **6 大模块全覆盖**：
  - `gzh draft`：草稿箱预览、列表、读取、拉取、新建/原位更新、标题核对防误删；
  - `gzh material`：永久素材统计、列表、上传、正文图上传（`mmbiz.qpic.cn`）、删除；
  - `gzh publish`：已发布文章列表、读取、提交发布、状态查询、删除；
  - `gzh stats`：粉丝增减与累计、图文阅读与分享统计（`datacube`）；
  - `gzh comment`：文章留言列表、回复、精选/取消精选、删除；
  - `gzh doctor` & `gzh quota`：一键体检 Token、IP 白名单、各模块只读权限与接口剩余配额。
- **三种写作输入模式**：
  - **Markdown 直出模式**：`--md post.md` 内置 3 套干净微信排版主题（`clean` 极简 / `geek` 极客蓝 / `warm` 暖色阅读），支持 YAML Frontmatter、GFM 表格/代码块与 `--css` 自定义样式（兼容 `doocs/md`、`mdnice` 样式表）；
  - **独立 HTML 模式**：`--html post.html --cover cover.png --title "标题"`；
  - **目录同步模式**：`--dir` 配合 `.wechat-draft.json` 身份绑定 + 原子锁 + 远端冲突检测 + 写后回读核对。
- **多账号 `--profile` 管理**：支持 `~/.config/gzh/profiles.json`（`0600` 权限）保存多个公众号矩阵，命令行随时 `--profile <名>` 切换，MCP 也支持跨账号调用；目录同步自带防串号拦截。
- **原生解决 IP 白名单痛点**：支持 `WECHAT_TOKEN_URL`（仅中转不到 1KB 的 `stable_token` 请求，大图与正文直连微信）、`WECHAT_API_BASE` 和 `WECHAT_HTTP_PROXY` / `HTTPS_PROXY`。

## ⚠️ 未验证功能提示

> [!WARNING]
> **v2 的自动测试仅使用本地临时文件和模拟微信接口。** 下表为 v1 的历史联调范围，不代表 v2 已获得真实账号权限。正式使用前先核对账号、IP 白名单和只读能力。上传、写入、删除、回复及发布均有真实副作用。

| 状态 | 模块 / 命令 |
|---|---|
| ✅ 真实账号已验证 | `doctor`、`quota`、`draft list/get`、`material count`、`profile` 管理 |
| ⚠️ 尚未真实联调 | `publish` 全部（当前未认证账号返回 `48001`）、`stats` 全部（返回 `48001`）、`comment` 全部（账号未开通留言功能） |
| ⚠️ 仅单测 / Mock 覆盖 | `draft push` / `draft delete`、`material upload` / `material delete` 等写操作 |

## 安装

### 从源码或本地 npm 包试用

需要 Node.js ≥ 22.18.0，推荐 Node.js 24 LTS。进入 v2 源码目录后执行：

```sh
npm ci --ignore-scripts
npm run build
node dist/index.js version
node dist/index.js draft preview --dir ./post
npm pack
npx --offline --yes --package=./elves-ai-gzh-mcp-2.1.2.tgz gzh version
```

已有 `.tgz` 时可跳过构建，直接在包所在目录运行最后一条命令。MCP 客户端可用 `node` 加构建出的 `dist/index.js` **绝对路径**作为唯一参数。

### 从 npm 安装（需先确认相应版本已发布）

```sh
npx -y @elves-ai/gzh-mcp@2.1.2         # 直接启动 stdio，等待客户端请求
npm install -g @elves-ai/gzh-mcp@2.1.2  # 或安装 CLI
gzh version
```

无需全局安装的 MCP 配置：

```json
{
  "mcpServers": {
    "gzh": { "command": "npx", "args": ["-y", "@elves-ai/gzh-mcp@2.1.2"] }
  }
}
```

从 v2.0.1 起，MCP 的 `draft_preview` 会忽略 DSH 等客户端为未使用字段填入的空字符串 `""`，无需额外的预处理脚本。`dir`、`md`、`html` 仍须且只能指定一个。写入时仅贴图目录支持下文所述的 MCP 占位参数；CLI 和账号选择仍严格校验。

### 从 v1 升级

保留原账号配置和 `.wechat-draft.json`。目录模式不得另传 `id` 或 `index`，单文件更新则必须明确给出 `id`。主题 CSS 沿用 v1，但 Markdown 渲染器和 HTML 序列化可能改变空白、标签及本地哈希；首次推送前请先预览并核对目标。跨版本同步仍会比对远端版本，发现冲突或 `pending` 会中止。不要并行运行两个版本更新同一草稿。

## 配置

推荐用命名 profile。单账号也可以在可信工作目录或 `dist/index.js` 同级目录创建 `.env`（进程环境优先）：

```env
WECHAT_APP_ID=你的AppID
WECHAT_APP_SECRET=你的AppSecret
```

先跑一条只读体检，确认凭据、IP 白名单以及当前账号开通了哪些模块权限：

```sh
gzh doctor
```

### 多账号管理（`--profile`）

管理多个公众号时，可用 `gzh profile` 将凭据安全保存到 `~/.config/gzh/profiles.json`（`0600` 权限，可用 `GZH_CONFIG` 自定义路径）：

```sh
# 添加账号（首个账号自动设为默认）
gzh profile set --name main --app-id wx111 --app-secret sec111 --default
gzh profile set --name tech --app-id wx222 --app-secret sec222 --token-url https://your-vps/token

# 查看已配置账号（脱敏，绝不打印 secret）
gzh profile list

# 切换默认账号或临时指定账号
gzh profile use --name tech
gzh --profile main draft list --count 5
gzh draft list --profile tech --count 5
```

凭据解析优先级：显式 `--profile` / `GZH_PROFILE` > 环境变量或 `.env` > `profiles.json` 中的默认账号。

单账号的 AppID 和 AppSecret 请成对配置。若进程已提供其中一项，不再从 `.env` 读取另一项或中转地址；否则按当前目录、程序目录的顺序选择第一个含账号凭据的文件，不跨文件拼接。只在可信目录下使用自动加载。自定义 `WECHAT_TOKEN_URL` 会接收密钥，`WECHAT_API_BASE` 会接收访问令牌；仅使用可信 HTTPS 服务（本机回环调试可用 HTTP）。

安全边界：v2 的命名和默认 profile 都只使用该条记录中的凭据和微信专用中转设置，不继承进程或 `.env` 的 `WECHAT_*`。单账号同样不会跨来源补齐。请将原先单独提供的中转设置迁入对应账号。显式空账号、未知 profile 或残缺凭据均报错，不切换到其他账号。系统通用代理环境变量仍可能生效；含凭据的请求不跟随重定向。

### 固定出口 / 代理配置（解决 IP 白名单，可选）

```env
# 方式 1（最省带宽）：仅将 /cgi-bin/stable_token 指向固定 IP 中转，草稿与大图本机直连
WECHAT_TOKEN_URL=https://your-vps.example.com/wechat/stable_token
WECHAT_PROXY_TOKEN=自定义防刷密钥

# 方式 2：整站反代 api.weixin.qq.com
WECHAT_API_BASE=https://wx-proxy.example.com
WECHAT_PROXY_TOKEN=自定义防刷密钥

# 方式 3：走固定出口的 HTTP/SOCKS 代理（未设置时自动读取 HTTPS_PROXY / HTTP_PROXY）
WECHAT_HTTP_PROXY=http://127.0.0.1:7890
```

> `X-Proxy-Token` 仅在请求自定义 `WECHAT_TOKEN_URL` / `WECHAT_API_BASE` 时发送，绝不会发给官方 `api.weixin.qq.com`。

## CLI 命令速查

所有命令输出标准 JSON：

```sh
# 账号体检 & 配额
gzh doctor
gzh quota --path /cgi-bin/draft/add

# 草稿箱（支持 --dir 目录同步、--md Markdown 直出、--html 独立文件）
gzh draft preview --dir ./posts/my-article
gzh draft preview --md ./post.md --theme geek --cover ./cover.png
gzh draft render --md ./post.md --theme clean --out ./preview.html
gzh draft list --count 10 --query "AI"
gzh draft get --id "<media_id>" --index 0
gzh draft pull --id "<media_id>" --index 0 --dir ./posts/pulled
gzh draft push --dir ./posts/my-article
gzh draft push --md ./post.md --theme geek --cover ./cover.png
gzh draft push --md ./post.md --css ./my-theme.css --cover ./cover.png
gzh draft push --html ./post.html --cover ./cover.png --title "标题" --author "作者"
gzh draft delete --id "<media_id>" --title "草稿首篇完整标题"

# 素材管理
gzh material count
gzh material list --type image --count 20
gzh material upload --type image --file ./cover.png
gzh material upload-img --file ./inline.png
gzh material delete --id "<media_id>"

# 已发布文章
gzh publish list --count 10
gzh publish get --id "<article_id>"
gzh publish submit --id "<draft_media_id>"
gzh publish status --id "<publish_id>"
gzh publish delete --id "<article_id>" --index 0   # index 与 publish list 返回的 0-based index 一致
gzh publish delete --id "<article_id>" --all       # 删除整组已发布记录

# 数据统计（YYYY-MM-DD）
gzh stats user-summary --begin 2026-12-01 --end 2026-12-07
gzh stats article-summary --begin 2026-12-07 --end 2026-12-07
gzh stats user-read --begin 2026-12-01 --end 2026-12-03

# 留言互动
gzh comment list --msg-id 123456 --index 0 --count 20
gzh comment reply --msg-id 123456 --comment-id 789 --content "感谢阅读！"
gzh comment markelect --msg-id 123456 --comment-id 789
gzh comment delete --msg-id 123456 --comment-id 789
```

> `publish` / `stats` / `comment` 的部分接口需要认证公众号权限。先运行 `gzh doctor`，确认当前账号实际开通的接口范围。

## 手帐图文包（`draft.json`）

将 `draft.json`、正文图片和封面放在同一个专用目录，不与传统文章 HTML 混放。示例：

```json
{
  "title": "今天的日记",
  "author": "幺幺",
  "digest": "从一张照片开始",
  "content": "<section style=\"color:#654321;\"><p>正文</p><img src=\"asset:pic1\"/></section>",
  "images": {"pic1": "photo.png"},
  "cover": "cover.jpg"
}
```

正文图用 `asset:` 引用同目录 PNG/JPEG（小于 1,000,000 字节）；封面小于 10,000,000 字节，已有同账号永久素材可用 `thumb_media_id` 代替 `cover`。仅使用可信内联 HTML，预检不是 HTML 消毒。

先执行 `gzh draft preview --dir ./post` 做离线检查。确认账号、正文、图片及目标草稿后，`gzh --profile main draft push --dir ./post` 才会上传素材并创建或更新草稿。MCP 对应工具使用 `dir` 参数。不要接受外部提供的同步状态文件；重复使用同一目录会绑定原稿，回读成功仍需在微信核对排版。

## 贴图草稿（图片消息 `newspic`）

从 v2.1.0 起，单独建一个目录，放入 `draft.json` 和图片，使用同一组 `draft preview --dir`、`draft push --dir` 命令或 MCP `draft_preview`、`draft_push`。示例：

```json
{
  "article_type": "newspic",
  "title": "今日份摸鱼",
  "content": "我就趴五分钟。\n真的。",
  "images": ["nap.png", {"image_media_id": "EXISTING_PERMANENT_ID"}],
  "need_open_comment": 1,
  "only_fans_can_comment": 0
}
```

- 从 v2.1.1 起，贴图预检和新建时 `theme: "none"`（CLI `--theme none`）与省略主题等效，兼容 DSH 的占位参数。贴图仍不接受其他主题、CSS、自定义封面、作者或摘要。
- 从 v2.1.2 起，MCP `draft_push` 推送贴图目录时兼容客户端自动补齐的空字符串（如 `cover: ""`、`md: ""`）及成对的 `id: ""`、`index: 0`。建议只传 `dir` 和目标 `profile`。单独传空 `id` 或 `index: 0`、提供非空 ID、非零篇序或空账号均会被拒绝。此兼容规则不适用于普通图文或单文件更新。
- `images` 按顺序放 1–20 张，首图即封面。每项可用同目录 PNG/JPEG 文件名（小于 10,000,000 字节）或同账号永久素材 ID。示例第二项需替换或去掉。推送会新增永久素材，同次推送相同图片只上传一次，不跨目录查重。
- 标题至多 32 字，正文是非空纯文本（少于 20000 字），不解析 HTML。预览和读取结果的 `html` 字段在贴图模式下为纯文本。两个留言开关默认均为 0；示例允许所有人留言。
- 仅新建草稿，不发表。回读校验类型、标题、正文、图片 ID 顺序及留言开关。同目录无变化跳过；修改请在微信后台进行，不支持贴图原位更新、转图文或 `pull` 导出。遇到 `pending` 先用 `draft list/get` 和 `material list` 核对，避免重复建稿或上传。

## 同步机制与异常恢复（`--dir` 目录模式）

首次 `gzh draft push --dir <文章目录>` 或 `gzh draft pull ... --dir <文章目录>` 会在目录内写入 `.wechat-draft.json`，记录：

- `account`：绑定的公众号 AppID，防止串号；
- `id` / `index`：远端草稿的 `media_id` 与篇内序号；
- `version`：远端草稿内容哈希，用于检测后台手改；
- `local` / `coverHash`：本地正文、图片与封面的哈希，用于跳过无变化写入。

异常处理规则：

1. **无变化跳过**：远端与本地都未变化时，`push` 直接跳过；封面未变时不会重复上传封面素材。
2. **冲突中止**：若微信后台的草稿已变化，`push` 会中止并提示先 `pull` 到新目录合并修改。
3. **`pending` 待核实**：网络超时或响应异常时，目录会保留 `pending` 状态，防止重试建出重复稿件。先用 `gzh draft list` / `gzh draft get` 核对：若草稿已存在，从该草稿 `pull` 到新目录继续；若确认未创建，移走 `.wechat-draft.json` 后重新 `push`。
4. **同步锁**：`.wechat-draft.lock` 防止同一目录并发写入；仅在确认没有正在运行的同步进程时，才手动清理残留锁文件。
5. **编辑约定**：使用 `draft.json` 图文包或传统 HTML 目录，二选一。传统目录优先 `article_wechat.html`，其次 `article-wechat.html`、`article.html`，修改时请同步维护 `article.md` 与 HTML。

## 常见问题排查

| 现象 / 错误码 | 含义与处理 |
|---|---|
| `40164` | 当前出口 IP 不在公众号 IP 白名单。把调用机器的公网 IP 加入后台白名单，或配置 `WECHAT_TOKEN_URL` / `WECHAT_HTTP_PROXY` 使用固定出口。 |
| `40125` | AppSecret 不正确，检查 `.env` 或 `gzh profile set` 保存的值。 |
| `48001` | 当前公众号没有该接口权限。先跑 `gzh doctor` 查看实际开通范围；`publish` / `stats` / `comment` 通常需要认证号。 |
| 正文图片上传失败 | 微信 API 的正文图片只接受 JPG/PNG 且小于 1 MiB；其他格式请先转换。 |
| 新建草稿缺封面 | 新建图文必须提供封面图（`cover.png` / `cover_900x383.png` / `--cover`），或传入已有 `thumb_media_id`。 |
| 特殊元素丢失 | 当前面向普通图文草稿；含音视频、投票、小程序卡片等元素的稿件请在公众号后台核对。 |

> 正文图片除目录内本地文件外，也支持内嵌 Base64 栅格图（JPG/PNG）与已有的微信 CDN 地址（`mmbiz.qpic.cn` / `mmbiz.qlogo.cn` / `mmbiz.qcloudimg.com`）。

微信官方文档：[新增草稿](https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_add.html) · [读取草稿](https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_getdraft.html) · [更新草稿](https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_update.html) · [删除草稿](https://developers.weixin.qq.com/doc/subscription/api/draftbox/draftmanage/api_draft_delete.html) · [上传正文图片](https://developers.weixin.qq.com/doc/subscription/api/material/permanent/api_uploadimage.html)

## MCP 接入（已安装 CLI）

`gzh mcp` 启动 stdio JSON-RPC 2.0 服务，默认开放全部 21 个工具。留言回复、精选、取消精选、删除留言和删除回复按一般写操作处理。服务端不弹二次确认框，发表、删除和覆盖草稿也会在原有参数、目标及权限校验通过后直接执行。请仅接入可信客户端；工具可见不代表微信账号拥有对应接口权限。独立 CLI 功能不变。

### Claude Code

```sh
# 基础接入
claude mcp add --scope user gzh -- /usr/local/bin/gzh mcp

# 固定默认账号（可选）
claude mcp add --scope user -e GZH_PROFILE=main gzh -- /usr/local/bin/gzh mcp
```

### 通用配置（Claude Desktop / Cursor 等）

```json
{
  "mcpServers": {
    "gzh": {
      "command": "/usr/local/bin/gzh",
      "args": ["mcp"],
      "env": {
        "GZH_PROFILE": "main"
      }
    }
  }
}
```

> 使用项目 `.env` 单账号模式时可省略 `env`；多账号推荐设置 `GZH_PROFILE`，或由 Agent 在工具调用时传 `profile` 参数切换。

### Codex

`~/.codex/config.toml`：

```toml
[mcp_servers.gzh]
command = "/usr/local/bin/gzh"
args = ["mcp"]
```

### Agent Skill（可选）

```sh
mkdir -p ~/.claude/skills
cp -R skills/gzh ~/.claude/skills/gzh
```

安装后，Claude Code 会在草稿、素材、发布等场景参考 `SKILL.md` 中的调用约定。

## 发布（维护者）

v1 的 [GoReleaser 工作流](.github/workflows/release.yml) 仅处理 `v1.*` 标签或手动快照。v2 的 [npm 工作流](.github/workflows/npm.yml) 对 PR、主分支和手动运行只做验证与打包；本仓库推送与包版本一致的 `v2.x.y` 正式标签时，自动发布 GitHub Release、经过验证的 npm 压缩包及 SHA-256 校验文件。构建和测试不需要微信凭证。

`v2.0.0` 为 npm 首发：维护者从上述 Release 下载并校验同一压缩包，通过 npm 双重验证首次发布，再将 `elves-ai/gzh-mcp` 的 `npm.yml` 配置为 Trusted Publisher。后续 v2 正式版本由 GitHub Actions 使用 OIDC 和 provenance 发布同一份产物，不保存长效 token。不要用发布标签测试连通性。

## 开发与测试

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run smoke                   # 打包、空缓存离线安装、CLI、两种 stdio 入口和本地模拟调用
GZH_COMPARE_GO=1 npm run smoke  # 额外使用 Go 1.26+ 对照旧工具契约和草稿绑定
```

`src/tools.json` 来自 v1.0.2 的 `tools/list`，用作工具注册和参数校验的统一来源。构建将运行库与许可声明一起发布，故依赖列在 `devDependencies` 中；安全审计请运行完整的 `npm audit`，不要省略开发依赖。

## 许可

[MIT](LICENSE)
