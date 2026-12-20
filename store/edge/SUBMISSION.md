# Edge Add-ons 提交材料 · CiteBeat

控制台：https://partner.microsoft.com/dashboard/microsoftedge

Edge Add-ons 商店**免费**，不收注册费。审核周期通常 1-7 天。

---

## 1. 账号准备

首次使用需要"Microsoft 合作伙伴中心"账号：
1. 用 Microsoft 账号登录 https://partner.microsoft.com/dashboard/microsoftedge
2. 同意 Edge 扩展开发者协议
3. 个人发布者选"个人 / Individual"即可，不需要公司资料

---

## 2. 上传扩展包

- 扩展包：`dist/citebeat-<version>.zip`（运行 `./pack.sh` 生成）

上传后进入条目编辑页，按左侧菜单逐项填。

---

## 3. Availability（发布范围）

- **Markets**: All markets
- **Visibility**: Public
- **Age group**: Not age-restricted

---

## 4. Properties（属性）

- **Category**: Productivity
- **支持的语言**: Chinese (Simplified)（可后续加英文）
- **Privacy policy URL**: `https://sci-m-wang.github.io/CiteBeat/privacy/`
- **Website**: `https://github.com/sci-m-wang/CiteBeat`
- **Support contact**: GitHub Issues `https://github.com/sci-m-wang/CiteBeat/issues`
- **是否收集数据 (Data collection)**: **No** — 开发者不接收任何数据。可选上报功能的目标地址由用户自填，数据只发往用户自己的服务器。

---

## 5. Store listing（商店条目 · 中文简体）

### 显示名称
```
CiteBeat · 引用追踪
```

### 简短说明（≤ 200 字符）
```
听见你引用的节拍。Chrome / Edge 扩展，支持 Google Scholar、Semantic Scholar、OpenAlex 与 CiteBeat 综合去重并集，按论文粒度记录基线，追踪引用增长。
```

### 详细说明（Long description）
```
CiteBeat 是一个轻量级浏览器扩展，用于自动追踪你在 Google Scholar、
Semantic Scholar、OpenAlex 以及 GS 与 S2 去重并集（CiteBeat 综合）上的论文引用变化。

核心功能
━━━━━━━━━━━━━━━
• 徽章实时显示作者总引用数
• 四数据源可切换：Google Scholar / Semantic Scholar / OpenAlex（可合并多个作者条目与 ORCID）/ CiteBeat 综合（GS ∪ S2 逐篇去重并集）
• 自动识别 GS 多版本合并与 S2 同名版本，避免改名论文重复计数
• 低请求增量校准：按时间倒序（scisbd=1）早停、单源跳过、无 S2 独有项数学短路、人类浏览节奏配额（每小时 ≤ 8 / 每天 ≤ 30）与一键暂停
• 按论文粒度记录引用基线，本周期新增与减少一目了然
• 本地趋势折线图与一键 PNG 分享图
• 可选主页数据上报（自定义节点或 GitHub Pages，默认关闭）

使用场景
━━━━━━━━━━━━━━━
• 学术工作者日常关注自己论文被引用情况
• 研究生答辩 / 申请季监控数据变化
• 实验室维护多篇论文的引用动态

隐私与许可
━━━━━━━━━━━━━━━
• 默认所有数据本地存储（浏览器 storage），不上传任何服务器
• 仅访问所选来源对应的 scholar.google.com、api.semanticscholar.org 或 api.openalex.org
• 可选功能：可把引用快照发送到你自己填写的节点地址，默认关闭，需逐域名授权
• 不收集任何用户识别信息
• 开源协议，源码公开于 GitHub

开源地址：https://github.com/sci-m-wang/CiteBeat
```

### 搜索关键词（Search terms，最多 7 个）
```
谷歌学术, Google Scholar, Semantic Scholar, 引用, 学术, citations, scholar
```

---

## 6. Store logos and images（图片资源）

| 字段 | 要求 | 使用文件 |
|---|---|---|
| Store logo | **300×300 PNG** | `store/edge/logo-300.png` |
| Promotional tile（大宣传图，可选但强烈建议填） | **920×680 PNG** | `store/edge/promo-tile-920x680.png` |
| Small promotional tile（可选） | **440×280 PNG** | `store/edge/promo-tile-440x280.png` |
| Screenshot 1 | **1280×800 PNG**（至少 1 张，最多 10 张） | `store/screenshot-1-popup.png` |
| Screenshot 2 | 同上 | `store/screenshot-2-options.png` |
| Screenshot 3 | 同上 | `store/screenshot-3-hero.png` |

> Edge 允许的 screenshot 尺寸：1280×800、640×400、2560×1600、1920×1080。
> CiteBeat 的截图已按 1280×800 制作，直接可用。

---

## 7. Properties 里的"权限说明"

Edge 条目后台有"权限使用说明"（justification）文本框，逐项填：

| 权限 | 说明 |
|---|---|
| `storage` | 在浏览器本地保存引用基线、本地引文底账与用户设置 |
| `alarms` | 定时触发后台引用数据刷新、慢速校准与可选的上报检查 |
| `scripting` | 仅作用于 `https://scholar.google.com/*`：由于 MV3 后台跨站 `fetch` 会剥离 `SameSite=Lax` 会话 cookie，使用“CiteBeat 综合”时会在后台静默打开 Scholar 静态说明页执行同源请求后立即关闭；扩展不读取、不存储、不转发任何 cookie |
| Host: `https://scholar.google.com/*` | 抓取用户 Google Scholar 作者主页及（选择“CiteBeat 综合”时）本人论文的公开引文与多版本详情页 |
| Host: `https://api.semanticscholar.org/*` | 调用 Semantic Scholar 官方公开 Graph API |
| Host: `https://api.openalex.org/*` | 仅在选择 OpenAlex 来源时调用 OpenAlex 公开 API，读取用户所填作者 ID / ORCID 的作品与引用数，以及（用户开启时）施引文献列表；请求不携带 cookie |
| Optional host: `https://*/*`, `http://*/*` | 可选功能：把用户本人的引用快照同步到**用户自己配置**的位置 —— 自填的节点地址，或用户自己的 GitHub 仓库（`api.github.com`，用于 GitHub Pages 主页）。默认关闭；地址无法预知，故声明为通配。实际访问范围由浏览器在运行时逐域名向用户请求授权，用户不授权则不会发送。 |

> 通配 optional host 是本条目审核的关注点，请在"Notes to certification team"中一并说明（见第 9 节）。

---

## 8. Publisher display name

填 `sci-m-wang` 或 `KinaMind`，两者均可。出现在商店条目的"作者"字段。

---

## 9. Notes to certification team（给审核员的备注）

```
This extension requires a user-provided Google Scholar author ID or
Semantic Scholar author ID to function. On first install, the options
page opens automatically.

For testing:
  Google Scholar ID example: a valid public profile, e.g. "JicYPdAAAAAJ"
  Semantic Scholar ID example: "1741101"

The extension:
  - Does NOT collect or transmit any user data to the developer
  - Stores baselines in chrome.storage.local only
  - Accesses only scholar.google.com (public author pages) and
    api.semanticscholar.org (official public API) by default
  - Requests to scholar.google.com use credentials: 'include', so the
    browser attaches the user's existing Scholar cookies exactly as when
    visiting the page (without them Scholar demands human verification).
    The extension cannot read, store or forward these cookies. Requests
    to Semantic Scholar and to the optional reporting target never carry
    cookies.
  - When the user selects the "CiteBeat Combined" source, the extension also
    reads the "cited by" list (using scisbd=1 date-sorted incremental checks
    after initial calibration) and merged-version detail pages
    (view_op=view_citation) for the user's own papers from the same two hosts,
    paced to 1 Scholar page every 5-8 minutes (capped at 8/hour and 30/day)
    with full backoff silence on rate limits and a one-click pause control.
    The "scripting" permission is used strictly on https://scholar.google.com/*
    via a brief inactive static page (about.html) so Chrome attaches existing
    SameSite=Lax session cookies on same-origin fetch without the extension
    ever reading or storing any cookies.

About the broad optional_host_permissions ("https://*/*", "http://*/*"):

  The extension has an OPTIONAL, DISABLED-BY-DEFAULT feature that lets a
  researcher publish their own public citation metrics to their own
  personal homepage, so the numbers can be rendered on their own website.

  Two delivery modes, both fully user-configured:

    1. Custom endpoint - POST the JSON to an http(s) URL the user types in.
    2. GitHub Pages - a static site cannot receive a POST, so the extension
       instead commits the JSON file into the user's OWN repository using
       the official GitHub Contents API (https://api.github.com), with a
       token the user creates themselves.

  We cannot know the destination domain in advance, which is why the
  optional permission is declared as a wildcard rather than a fixed host.

  Nothing is ever sent unless ALL of the following are true:
    1. The user ticks "enable reporting" in the options page
    2. The user configures a destination (endpoint URL, or repo + path)
    3. The user grants the runtime permission prompt for that exact origin
       (requested via chrome.permissions.request from a user gesture)

  The extension contains no hardcoded endpoint and never contacts any
  developer-operated or third-party server. The payload contains only the
  user's own public scholarly data (citations, h-index, i10-index, paper
  titles and counts). Credentials (an optional Bearer token, or the user's
  GitHub token) are stored under their own local keys, are excluded from
  exported backups, and are sent only as request headers to the user's own
  destination.

  To verify without any server or repository, use the "预览快照" (Preview
  snapshot) button in the options page, which renders the exact JSON
  locally and sends nothing.

Source code and privacy policy:
  https://github.com/sci-m-wang/CiteBeat
  https://sci-m-wang.github.io/CiteBeat/privacy/
```

---

## 10. 提交

填完所有必填项后，右上角 **Publish**（Edge 用 Publish，不是 Submit）。

- 状态变为 **In review**
- 审核通过：自动上架，邮件通知，条目状态变 **In the store**
- 审核失败：邮件给出具体原因；改完重新 Publish 即可

上架后扩展 URL 类似：
```
https://microsoftedge.microsoft.com/addons/detail/<generated-id>
```

---

## 11. 上架后要做的事

1. README 顶部加 Edge Add-ons 徽章：
   ```markdown
   [![Edge Add-ons](https://img.shields.io/badge/Edge%20Add--ons-available-brightgreen)](<商店 URL>)
   ```
2. GitHub Release 描述里加上商店链接
3. 仓库 About 部分的"Homepage"可以改成商店 URL
