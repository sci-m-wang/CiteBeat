<div align="center">
  <img src="icons/icon128.png" width="80" />
  <h1>CiteBeat</h1>
  <p><em>听见你引用的节拍。</em></p>
</div>

<p align="center">
  <a href="https://github.com/MLNLP-World/CiteBeat/blob/main/manifest.json">
    <img alt="版本" src="https://img.shields.io/github/manifest-json/v/MLNLP-World/CiteBeat" />
  </a>
  <a href="LICENSE">
    <img alt="许可证" src="https://img.shields.io/badge/License-SymPro-blue" />
  </a>
  <a href="https://github.com/MLNLP-World/CiteBeat/stargazers">
    <img alt="星标" src="https://img.shields.io/github/stars/MLNLP-World/CiteBeat" />
  </a>
  <a href="https://github.com/MLNLP-World/CiteBeat/network/members">
    <img alt="分叉" src="https://img.shields.io/github/forks/MLNLP-World/CiteBeat" />
  </a>
  <a href="https://github.com/MLNLP-World/CiteBeat/issues">
    <img alt="问题" src="https://img.shields.io/github/issues/MLNLP-World/CiteBeat" />
  </a>
  <a href="https://github.com/MLNLP-World/CiteBeat/pulls">
    <img alt="欢迎PR" src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square" />
  </a>
</p>

一个极简的浏览器扩展，定时获取你的 Google Scholar / Semantic Scholar / OpenAlex 总引用数，并一键查看本周期内引用有增长的论文。

## 功能

- 🔄 **定时抓取**：后台按设定间隔（默认 30 分钟）自动刷新引用数据
- 🔁 **四数据源可切换**：支持 Google Scholar、Semantic Scholar、OpenAlex，以及架在 Google Scholar 与 Semantic Scholar 之上的 **CiteBeat 综合（GS ∪ S2 去重）**
- 🧩 **OpenAlex 多条目合并**：同一个人在 OpenAlex 上常被拆成几个作者条目，可同时填写多个作者 ID 和 / 或 ORCID，作品按 OpenAlex 作品 ID 去重合并
- 🔢 **徽章显示总引用**：工具栏图标直接显示最新总引用数（自动简写为 `12.3k`）
- 📈 **本周期新增引用**：点击图标可查看当前统计周期内引用数发生增长的论文列表（每篇论文 `+N` 引用），按增量降序排列
- 🕹 **手动开始新周期**：随时可把当前状态设为新统计周期的起点，重新开始统计
- 📅 **自动统计周期**：可选择手动、每周一、每月 1 号或每 N 天自动开始新周期
- 🗂 **轻量历史缓存**：总引用或论文级变化发生时，在本地记录总量快照和 Top 论文变动摘要
- 📊 **引用趋势图**：弹窗内展示当前作者最近的总引用变化趋势
- 🖼 **一键分享图**：生成 1200×630 PNG，展示引用增长、趋势、Top 论文和 CiteBeat 项目入口
- 💽 **手动备份/恢复**：设置页可导出和导入本地数据备份，方便开发调试或迁移前保存历史
- 🔗 **可选主页上报**：把引用快照发送到你自己的节点，或直接提交到 GitHub Pages 仓库（默认关闭）；可选附带每篇论文的施引文献列表（默认关闭）
- 🔀 **CiteBeat 综合聚合层**：按论文逐篇去重合并 Google Scholar 与 Semantic Scholar 的施引文献，并采用按时间倒序增量翻页、单源跳过与数学短路大幅减少对 Google Scholar 的请求
- 💾 **数据仅本地存储**：默认所有数据保存在浏览器本地 `chrome.storage.local`，不会上传到任何服务器

## 安装

### 开发者模式加载

1. 克隆本仓库：`git clone https://github.com/MLNLP-World/CiteBeat.git`
2. 在仓库目录运行 `./pack.sh`（会生成 `dist/unpacked/` 目录）
3. 打开 `chrome://extensions` 或 `edge://extensions`，启用"开发者模式"
4. 点"加载已解压的扩展程序"，选择 `dist/unpacked`
5. 首次安装会自动打开设置页

> 注意：不要直接加载仓库根目录。根目录下的 `_config.yml`（GitHub Pages 用）
> 以下划线开头，会被 Chromium 视为保留名并拒绝加载。`pack.sh` 会产出干净的扩展目录。
>
> 本地调试时尽量固定使用同一个 `dist/unpacked` 路径，并优先在扩展管理页点击 reload。
> 卸载重装或换目录加载可能导致 Chrome 分配不同扩展 ID，旧的 `chrome.storage.local`
> 数据不会自动迁移。需要保留历史时，请先在设置页导出备份。

### 从 Chrome Web Store 安装

_（待上架后补充链接）_

## 使用

1. 点击扩展图标或右键 → "选项"，打开设置页
2. 选择数据来源（Google Scholar、Semantic Scholar、OpenAlex 或 CiteBeat 综合）
3. 填入对应的作者 ID：
   - **Google Scholar user id**：个人主页 URL `scholar.google.com/citations?user=XXX` 中的 `user=` 参数
   - **Semantic Scholar author id**：作者页 URL `semanticscholar.org/author/NAME/ID` 末尾的数字 ID
   - **OpenAlex author id**：作者页 URL `openalex.org/authors/A…` 末尾的 `A…`，可用逗号分隔填写多个；也可以（或同时）填写 **ORCID**。另有一个可选的 OpenAlex 联系邮箱，留空则不发送
4. （可选）调整刷新间隔和统计周期
5. 保存后会自动开始抓取。点击工具栏图标查看弹窗

## 数据管理

- **导出备份**：设置页会下载一个 `citebeat-backup-*.json` 文件，包含设置、当前引用、统计周期和历史记录
- **导入备份**：手动选择 CiteBeat 备份文件后，会在确认后完整覆盖当前本地数据
- **隐私边界**：备份文件只在本机生成和读取，扩展不会把数据上传到任何服务器

## 分享图

- **生成入口**：弹窗中的"分享"按钮会打开分享页并生成 PNG 预览
- **图片内容**：包含 CiteBeat 标识、本周期引用变化、总引用、引用趋势、Top 论文和 GitHub 仓库二维码
- **降级展示**：趋势不足 2 条时显示 `Trend building`；没有 Top 论文时显示占位说明；未成功刷新过时提示先刷新
- **本地生成**：Canvas 和二维码都在浏览器本地生成，不调用外部图片或二维码服务

## 主页数据上报（可选）

用于把引用数据同步到你自己的个人主页。**默认关闭，不配置就永远不会发送。** 支持两种方式：

| 方式 | 适用场景 | 做法 |
|---|---|---|
| 自定义节点 | 主页有后端 / Serverless 函数 | POST `citation.snapshot` JSON |
| GitHub Pages | 主页是静态站点 | 通过 Contents API 把 JSON 提交进仓库 |

### 方式一：自定义节点

1. 设置页 → "主页数据上报" → 勾选启用 → 上报方式选"自定义节点"
2. 填写节点地址，例如 `https://example.com/api/citations`
3. 需要鉴权时选 Bearer Token 并填入，会以 `Authorization: Bearer <token>` 发送

```
POST <你的节点地址>
Content-Type: application/json
X-CiteBeat-Schema: citation.snapshot/1
Authorization: Bearer <token>   # 仅在选择 Bearer 时
```

节点返回 2xx 视为成功。

### 方式二：GitHub Pages

静态站点没有后端可以接收 POST，所以扩展改为**把 JSON 作为一次提交写进你的仓库**，GitHub Pages 重新部署后主页即可读到。

1. 上报方式选"GitHub Pages"
2. 填用户名/组织、仓库名、分支（默认 `main`）、文件路径（默认 `data/citations.json`）
3. 创建 Token：GitHub → Settings → Developer settings → **Fine-grained personal access token**
   - Repository access：只选这一个仓库
   - Permissions → Repository permissions → **Contents: Read and write**
   - 其它权限都不需要
4. 粘贴 Token → 点"测试" → 授权 `https://api.github.com/*`

扩展会先 `GET` 该文件拿 `sha`（不存在则创建），再 `PUT` 提交。若期间有其他提交导致 `409`，会重新取 `sha` 再试一次。

在主页里读取：

```js
const res = await fetch('/data/citations.json');
const snap = await res.json();
document.querySelector('#citations').textContent = snap.metrics.citations;
document.querySelector('#hindex').textContent = snap.metrics.hIndex;
```

> 提交会计入仓库历史。建议把上报周期设为 1 天或更长，避免频繁提交刷屏。

### 按钮

- **测试**：保存配置并立即发送一次，用于验证连通性与权限
- **立即发送**：忽略周期限制，马上推送一次
- **预览快照**：只在本地生成 JSON 预览，不发送任何数据
- **清除 Token**：删除当前模式下本地保存的凭据

### 载荷格式

```json
{
  "schema": "citation.snapshot",
  "schemaVersion": 1,
  "generatedAt": "2026-06-13T16:00:00.000Z",
  "generator": { "name": "CiteBeat", "version": "0.3.1" },
  "source": {
    "provider": "scholar",
    "authorId": "xxxxxxxx",
    "profileUrl": "https://scholar.google.com/citations?user=xxxxxxxx",
    "fetchedAt": "2026-06-13T15:58:00.000Z"
  },
  "metrics": { "citations": 571, "hIndex": 12, "i10Index": 15, "paperCount": 40 },
  "period": { "mode": "manual", "startedAt": "2026-06-01T00:00:00.000Z", "citationDelta": 8 },
  "papers": [
    { "id": "xxx", "title": "论文标题", "citations": 42, "delta": 2, "url": "https://..." }
  ],
  "trend": [ { "at": "2026-06-10T00:00:00.000Z", "citations": 563 } ]
}
```

- `source.provider` 取值为 `scholar`、`semanticscholar`、`openalex` 或 `combined`。`openalex` 时另有 `source.authorIds`：`{ "openalex": ["A…", "A…"], "orcid": "0000-…" | null }`；联系邮箱不会出现在快照里。
- `papers` 按引用数降序，最多 200 篇。

#### 可选：施引文献列表（`citedBy`）

在设置页勾选「在快照中附带每篇论文的施引文献列表」后（默认关闭，开启后快照体积会明显变大），`papers` 中每篇论文多出两个字段：

```json
{
  "id": "xxx", "title": "论文标题", "citations": 42, "delta": 2, "url": "https://...",
  "citedBy": [
    { "title": "施引文献标题", "year": 2026, "url": "https://doi.org/...", "sources": ["scholar", "semanticscholar"] },
    { "title": "另一篇施引文献", "year": null, "url": null, "sources": ["semanticscholar"] }
  ],
  "citedByComplete": true
}
```

- `citedBy`：按年份从新到旧，每篇最多 1000 条；`year`、`url` 未知时为 `null`；`sources` 表示这条施引文献在哪些来源中出现（`scholar` / `semanticscholar` / `openalex`）。
- `citedByComplete`：只有当这篇论文计入的每个来源都已在本地存有当前引用数下的完整列表时才为 `true`。还在后台校准、Google Scholar 新增引用尚未核对、超过 Google Scholar 1000 条上限、或列表被截到 1000 条时为 `false`。来源列出的施引文献可能少于它统计的引用数，所以即使为 `true`，`citedBy` 的条数也可能小于 `citations`。
- 列表只取扩展本地已有的数据，**生成快照不会发出任何请求，也不会为此多请求 Google Scholar**：
  - **CiteBeat 综合**：使用后台去重校准时已存下的施引文献（双源论文），单源论文没有本地列表；
  - **OpenAlex**：开启该选项后，每次刷新成功后按需抓取施引列表（见下方 OpenAlex 一节）；
  - **单独的 Google Scholar / Semantic Scholar**：没有本地列表，`citedBy` 为空、`citedByComplete` 为 `false`（零引用论文为 `true`）。
- 这是附加字段，`schemaVersion` 仍为 `1`；未开启时快照与之前完全相同。读取方应把缺少这两个字段视为"未提供"。

超时 15 秒，失败最多重试 3 次（仅对超时、429 和 5xx 重试）。

### 隐私边界

- 目标完全由你填写，扩展不内置任何服务器
- `optional_host_permissions` 声明为通配形式，因为无法预知你的域名；实际授权由浏览器逐域名弹窗确认
- Bearer Token 和 GitHub Token 各自单独存储，**都不会写入导出的备份文件**
- 可随时关闭上报、清除 Token，或在浏览器扩展设置里撤销域名授权

## OpenAlex 数据源

[OpenAlex](https://openalex.org) 是免费、无需注册的开放学术数据库 API。选择 **OpenAlex** 来源后：

- **多个作者条目 + ORCID 合并**：OpenAlex 经常把同一个人拆成多个作者条目。设置页可用逗号分隔填写多个作者 ID（如 `A5000000001, A5000000002`），也可以填写 ORCID，或两者都填。多个作者 ID 合并为一次查询（`filter=author.id:A1|A2`），ORCID 单独查询一次（OpenAlex 不支持跨字段"或"），结果按 OpenAlex 作品 ID 去重，同一篇作品只计一次。总引用为各作品 `cited_by_count` 之和，h-index 与 i10-index 在本地计算。
- **请求方式**：逐个顺序请求，间隔 1 秒，每页 200 条并按 `cursor` 翻页，只请求需要的字段，不携带 cookie。遇到 429 或 5xx 会重试两次（2 秒、4 秒，或服务器给出的较短 `Retry-After`）；429 持续或 `Retry-After` 很长时，整个 OpenAlex 来源退避至少 30 分钟，期间刷新不发请求并保留上次数据。
- **可选联系邮箱**：填写后会作为 `mailto=` 参数随 OpenAlex 请求发送（OpenAlex 对 API 调用方的建议做法），默认留空、不发送，也不会写进上报快照。
- **施引文献列表（仅在开启上报的 `citedBy` 选项时）**：每次刷新成功后，对引用数有变化或从未抓过的论文请求 `filter=cites:W…`（按发表日期从新到旧）。每次刷新最多补 10 篇、每篇最多 5 页（1000 条），滚动 24 小时内最多 200 次请求，与上面的 429 退避共用。列表只在该选项开启期间保存在本地，关闭后在下一次刷新时删除，也不进入导出的备份。
- **说明**：OpenAlex 目前对未携带 API key 的请求按 IP 共享每日免费额度，上面的分页与配额就是为此设置的。OpenAlex 自身有时会把同一篇论文的预印本与正式版收录为两条作品，CiteBeat 不做合并，按两篇分别计数；OpenAlex 的施引列表条数也可能略少于它的 `cited_by_count`。
- OpenAlex 目前是独立来源，**不参与 CiteBeat 综合（GS ∪ S2）的去重**。

## CiteBeat 综合来源（GS ∪ S2 去重）

Google Scholar 与 Semantic Scholar 各自收录的施引文献并不完全重合。在设置页的「引用数据来源」中选择 **CiteBeat 综合（GS ∪ S2 去重）** 并**同时填写两个作者 ID**，CiteBeat 会在两个上游来源之上搭建聚合层，直接输出更全面的 **CiteBeat 综合引用数**（徽章、弹窗、趋势图、本周期新增、分享卡片与主页上报全部统一使用该综合口径）。

> 例：某篇论文在 Semantic Scholar 有施引文献 A、B、C，在 Google Scholar 有 B、C、D、E，去重并集为 A、B、C、D、E 共 **5** 篇。

### 口径与计算方式

- **逐篇求并集，再相加**：与两个上游统计总引用的口径一致——同一篇文章引用了你的两篇论文，在两篇里各算一次。
- **单篇保底公式**：单源论文直接取该源计数；双源论文取 `max(GS 计数, S2 计数, |GS 列表 ∪ S2 列表|)`，既保证综合数永远 `≥ max(GS, S2)`，也不会因 Google Scholar 超过 1000 引用截断或折叠重复条目导致综合数反常偏小。
- **靠标题归一化匹配**：忽略大小写、标点与重音，支持中文、日文、韩文、西里尔文、希腊文等 Unicode 标题。
- **自动识别 GS 多版本合并（如改名版本）**：当存在未配对的 S2 论文、且 GS 论文包含逗号分隔的多簇 `cites=` ID（说明你在 GS 里合并过多个版本）时，扩展会自动抓取一次该条目的 GS 论文详情页（`view_op=view_citation`）并长期缓存其全部合并版本标题（例如 `MM-InstructEval` 与 `MM-BigBench`），自动把多个 S2 版本归入同一篇论文联合去重，避免重复计数。
- **首次校准不误报增长**：后台首次把某篇论文从 `max(GS, S2)` 精化到精确并集时，会同步校准该论文在当前统计周期的基线，不会把历史已有的 S2 独有引用误报成今日新增。

### 如何极力减少对 Google Scholar 的请求

Semantic Scholar 是官方公开 JSON API，而 Google Scholar 对高频请求非常敏感。CiteBeat 综合模式采用 5 层减请求策略：

1. **跳过单源论文**：只在 Google Scholar 有（或 S2 引用为 0）的论文不可能存在重合，直接用该源计数，**0 次** Scholar 引文页请求。
2. **首次底账 + 后续按时间倒序增量早停（`scisbd=1`）**：双源论文只在首次建立本地引文底账时全量翻页；之后计数增长时，只请求 Google Scholar 的「按日期排序（`scisbd=1`，不附带易触发风控的 `num=20`）」前几页，找齐新增条数或遇到连续已收录条目立即停止，日常 +1～+10 引用通常仅需 **1 次请求**。
3. **无 S2 独有项时的数学短路**：若某篇论文当前 S2 的所有引文均已落在本地已知 GS 集合中（`S2 独有 = 0`），此时仅 GS 增长时新增引文不可能与 S2 撞车，**0 次** Scholar 请求即可得出准确结果；待日后 S2 也新增未匹配引文时再一次增量补齐。
4. **增量冷却合并抖动**：同一篇论文的日常增量核对默认间隔 **6 小时**合并为一次按时间倒序的首页查询（等待期间先按保底数展示，也可在设置页点「立即核对增量」强制执行）；对大论文的极小计数抖动（如 `-1`）容忍而不立刻触发全量重抓。
5. **即时保底出数 + 人类速度慢速配额**：首次启用立刻基于双源主页给出保底综合数，后台以人类浏览速度建底账（每批仅翻 **1 页** Scholar，批间随机停 **5–8 分钟**，滚动上限 **每小时 ≤ 8 次 / 每天 ≤ 30 次**），进度持久化到本地，可随时在设置页一键**暂停/恢复后台校准**。

### 被限流 / 验证时的保护

- 遇到 Google Scholar 人机验证或 429/503 时立刻停手，保留全部已存引文底账和保底综合数，退避 **2 小时**后重试（连续触发依次延长到 6、24 小时）；**退避冷却期间连定时刷新的 GS 作者主页也自动跳过**，仅刷新免费 S2 接口并使用本地 GS 缓存，绝不在冷却期继续敲门。
- 网络超时或无法识别的页面冷却 30 分钟；同一任务连续失败 3 次暂停 6 小时；重载扩展或启动浏览器时若 15 分钟内刚成功刷新过，不再重复发请求。
- 请求携带浏览器自身已有的 `scholar.google.com` cookie（见隐私政策），在浏览器正常完成验证后扩展即可恢复。

### 局限

- Google Scholar 单篇引文列表上限为前 1000 条，超过时综合数以 `max(GS 计数, S2 计数, 列表并集)` 保底。
- 标题归一化无法识别两边译名或写法差异极大的同一文献，综合数为基于标题去重的保守并集。

## 弹窗界面

- **总引用**：来自当前数据源的最新总数
- **引用趋势**：基于当前作者的本地历史快照绘制最近趋势；少于 2 条历史时显示空状态
- **本周期新增引用 +N**：自本周期起点以来所有论文引用增长之和
- **论文列表**：只展示当前统计周期内引用数增加的论文，显示 `+N` 增量与当前总引用，点击标题直达论文页
- **引用减少 / 被合并**：单独列出引用下降或被数据源合并移除的论文，帮助解释总量差异
- **统计周期**：显示当前周期起点和模式；自动模式会在下一次成功刷新时开启新周期
- **开始新周期**：把当前状态设为新统计周期的起点，自动模式下也可手动使用
- **刷新**：立刻触发一次抓取，不必等下一次定时
- **分享**：生成本地 PNG 分享图，可下载后发布到社交平台或 README

## 权限说明

| 权限 | 用途 |
|---|---|
| `alarms` | 创建周期性刷新任务与可选的上报检查 |
| `storage` | 本地保存作者 ID、引用快照、统计周期起点、历史摘要和备份恢复数据 |
| `scripting` | 仅用于 `https://scholar.google.com/*` 同源上下文发请求（解决 Chrome MV3 后台 `fetch` 剥离 `SameSite=Lax` 会话 cookie 导致验证状态不共享的问题），扩展不读取任何 cookie |
| `https://scholar.google.com/*` | 抓取本人公开的 Google Scholar 个人页 |
| `https://api.semanticscholar.org/*` | 调用 Semantic Scholar 官方 Graph API |
| `https://api.openalex.org/*` | 调用 OpenAlex 公开 API（仅在选择 OpenAlex 来源时） |
| `optional_host_permissions` | 仅在启用上报并授权后，向你自填的节点地址发送快照 |

扩展不会读取其他任何页面，不会与第三方服务器通信，也不会收集任何用户识别信息。对 Google Scholar 的请求会像你自己访问时一样，由浏览器附带该站点已有的 cookie（扩展读取不到它们）；Semantic Scholar、OpenAlex 与上报请求不携带 cookie。
唯一的对外发送是你主动配置并授权的上报节点。详见 [PRIVACY.md](PRIVACY.md)。

## 截图

![popup](docs/screenshot-popup.png)
![options](docs/screenshot-options.png)

## 已知限制

- Google Scholar 在高频抓取下可能会触发临时验证码，建议刷新间隔 ≥ 15 分钟。被限流时扩展会保留上次的数据并在弹窗里提示，不会把总引用清零
- Semantic Scholar 作者页与 API 口径偶有差异，已自动取二者较大值
- Google Scholar 论文列表通过分页抓取；若页面结构变化或被临时限制访问，论文级增长可能暂时无法完整归因
- OpenAlex 的作者条目可能拆分或混入他人作品，请在 openalex.org 上核对所填作者 ID；同一论文的多个 OpenAlex 作品记录不会自动合并

## 参与贡献

欢迎 [issue](https://github.com/MLNLP-World/CiteBeat/issues) / [PR](https://github.com/MLNLP-World/CiteBeat/pulls)。小工具、轻维护，任何改进都欢迎：

- 报 bug：issue 附上数据源、作者 ID（若方便）、service worker console 的日志
- 提新功能前，先开 issue 聊一下思路

## 致谢

本项目由 [MLNLP 社区](https://github.com/MLNLP-World) 维护。

### 发起人&组织者

<a href="https://github.com/sci-m-wang"> <img src="https://images.weserv.nl/?url=github.com/sci-m-wang.png?v=4&mask=circle" width="60"> </a>

### 贡献者列表

<a href="https://github.com/sci-m-wang"> <img src="https://images.weserv.nl/?url=github.com/sci-m-wang.png?v=4&mask=circle" width="60"> </a>
&nbsp;
<a href="https://github.com/ZhangYiqun018"> <img src="https://images.weserv.nl/?url=github.com/ZhangYiqun018.png?v=4&mask=circle" width="60"> </a>
&nbsp;
<a href="https://github.com/lumen-coder"> <img src="https://images.weserv.nl/?url=github.com/lumen-coder.png?v=4&mask=circle" width="60"> </a>

## 许可证

基于 [SymPro License](LICENSE) 开源 © 2026 KinaMind。

SymPro License 继承 MIT License 的全部条款，并在此基础上补充人-Agent 协作的归属与溯源规范
（[SymPro 0.1](https://github.com/kinamind/SymPro)），详见仓库内 `.sympro/` 目录。
