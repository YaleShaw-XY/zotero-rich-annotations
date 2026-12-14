# Rich Annotations (Markdown + KaTeX)

把 Zotero 原生批注变成可渲染的富文本卡片：**Markdown + KaTeX 公式 + 图片**，正文以 Markdown 源码存在批注的 `comment` 字段里，随 Zotero 正常同步。装了本插件的设备看到渲染结果，没装的设备看到可读源码——不会丢数据、不会乱码。

- Zotero 插件 id：`rich-annotations@dsh.local`
- 版本：**0.1.7**（Zotero 7–10，声明 `strict_min_version` 6.999 / `strict_max_version` 10.*）
- 配套仓库：[zotero-dsh-reader](https://github.com/YaleShaw-XY/zotero-dsh-reader)（DSH 阅读器集成，会把 AI 回答直接插成这种批注）

## 数据格式

Zotero 原生批注只能「选中原文 + 一段纯文本 comment」，不能放公式。于是用 comment 字段承载一个轻量数据模型：

```
%%dsh-rich v1%%
title: 公式渲染验证
model: DeepSeek Harness
page: 81
---
## 结论
行内 $|\Delta \ln A| \ll 1$ 时近似成立，独立公式：
$$ \Delta(\ln A)\big|_T = \sum_{i=1}^{3}\Delta(\ln A)\big|_i $$
```

头里是元数据（标题 / 模型 / 页码），`---` 之后是 Markdown 正文。标记缺失时按普通批注处理，完全不干扰 Zotero 原有行为。

## 功能

- 页面上是一个黄色便签图标（Zotero 的 note 型批注）；**点图标**弹出渲染好的卡片：标题/列表/引用/代码/表格 + KaTeX 公式（输出 MathML，Firefox 原生渲染，不需要额外字体），右上角有 `源码`（切成 Markdown 原文）与 `编辑`。
- **卡片可拖动**（拖标题栏）、**可缩放**（拖右下角）、**双击标题栏**复位；靠近视口下/右边缘时自动翻到上方或向内夹紧；点页面空白处或滚动页面即关闭。
- **编辑弹窗四个标签**：`富文本`（默认，所见即所得，像 Zotero 笔记一样直接改标题/段落/列表/表格/图片）、`双栏`、`源码`、`预览`。公式在富文本里是只读原子，要改 LaTeX 切到 `源码`，改完切回来自动重渲染。
- **富文本 ↔ Markdown 双向**：进入富文本时把 Markdown 渲染成 DOM，切走或保存时用 `htmlToMarkdown()` 序列化回 Markdown（标题、段落、加粗斜体、行内代码、链接、图片、列表、引用、代码块、表格、`$…$`、`$$…$$` 都覆盖），存进批注的始终是那份可读源码。
- **编辑弹窗可移动/缩放**：拖标题栏移动、拖右下角缩放、双击标题栏复位，默认 860×760，三栏随尺寸伸缩。
- **图片**：Markdown 里写标准图片语法，写入时内联成 base64 `data:` URL（comment 是纯文本字段，只有内联才能显示）。支持本机绝对路径、`zotero:<附件KEY>`、`http(s)`、已是 `data:` 的 URL。
- **`MD` 工具栏按钮**：有选区时把选区当引用预填，直接新建一条富文本批注。
- 图标可像普通批注那样**直接拖动换位置**（0.1.5 起不再拦截 `mousedown`），拖完再点仍能打开卡片。
- 写入走 Zotero 自己的模型（`Zotero.Annotations.saveFromJSON`），回收站、同步、导出都按原生批注处理；PDF 导出时是普通批注。

## 安装

```powershell
# 打包 + 安装到本机 Zotero profile（会先关 Zotero，装完再启动）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# 只打包，不碰 Zotero
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -BuildOnly
```

或者 `BuildOnly` 之后在 Zotero 里 `工具 → 插件 → 齿轮 → 从文件安装插件…` 选 `dist\rich-annotations-<版本>.xpi`。

`install.ps1` 会把 `manifest.json` / `bootstrap.js` / `prefs.js` / `content\**` 打成 xpi（白名单打包），关掉 Zotero 后复制到 `<profile>\extensions\rich-annotations@dsh.local.xpi`，刷新 `extensions.json`，再启动 Zotero。

## 使用

- **新建**：在 PDF 里选中一段文字 → 工具栏 `MD`（选区作引用）→ 写 Markdown → 保存；或让 [zotero-dsh-reader](https://github.com/YaleShaw-XY/zotero-dsh-reader) 的 `＋` 按钮 / `zotero_insert_annotation` 工具把 AI 回答插进来。
- **看渲染**：点页面上的黄色便签图标。
- **改内容**：卡片右上角 `编辑` → `富文本` 直接改，公式的 LaTeX 在 `源码` 里改。
- **插图**：
  ```markdown
  ![图 4.10](C:\Users\me\Pictures\fig410.png)
  ![从附件来](zotero:ABCD1234)
  ![网络图](https://example.com/x.png)
  ```
  编辑器里 data URL 会显示成 `image-1`、`image-2` 占位符（否则编辑框里是一屏 base64），保存时自动换回真图。base64 大约让体积涨 1/3 并随批注同步，大图建议先压到 1000px 宽以内。

## 配置

`about:config`，前缀 `extensions.zotero.rich-annotations.`（Zotero 对 profile 安装的插件不加载 `prefs.js`，代码里也有同样的默认值兜底）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不渲染卡片、不注入按钮 |
| `showSourceByDefault` | `false` | 卡片默认以 Markdown 源码打开 |
| `katexStrict` | `false` | KaTeX 严格模式（`true` 时遇到非标准写法直接报错而不是退化） |
| `debug` | `false` | 往控制台打诊断日志 |

## 目录

```
manifest.json  prefs.js  bootstrap.js
content/
  rich.js        主逻辑：数据模型、卡片渲染/拖动/缩放、编辑弹窗、Markdown ↔ HTML、批注挂载
  markdown.js    轻量 Markdown 渲染（公式 → Zotero 原生公式节点，交给 KaTeX）
  katex.min.js   KaTeX（MathML 输出，见 THIRD-PARTY-NOTICES.md）
install.ps1      构建 + 安装
```

调试端点在 Zotero 本地 API 上：`/rich-annotations/{ping,list,create,comment,delete,repair,show,debug,node,cardtest,roundtrip,editortest,editordom,editortype}`。
`list` 会告诉你哪条是富文本批注、标题与字数；`show` 不用点鼠标就能打开某条批注的卡片；`cardtest` 用合成 pointer 序列测拖动。

## 兼容性

- 未装本插件的设备：批注照常同步，显示 `%%dsh-rich v1%%` 那段源码，可读、不丢数据。
- 其它插件对批注 comment 的纯文本假设不受影响（数据仍然是纯文本）。
- 只处理带 `%%dsh-rich` 头的批注；普通批注的行为完全交给 Zotero。

## 变更

- **0.1.7**：修「启动后过一会儿（约 80 秒）再打开的阅读器没有 `MD` 按钮」。原来只在 `onStartup` 里 `integrateAll()` 一次，再用 `startIntegrateTicker()`（2 秒 × 40 次）兜底扫描，之后就再也不管新开的阅读器；改为注册 `Zotero.Reader.registerEventListener('renderToolbar', …)`，每次阅读器建工具栏都会插按钮，ticker 退化为兜底。另外 `manifest.json` 补 `update_url`（Zotero 10 缺这个字段会判 `Extension is invalid`，0.1.6 就是因此装不上）；补 GitHub Releases + `update.json` 自动更新链路。
- **0.1.6**：编辑弹窗支持直接改富文本。新增 `富文本` 标签并设为默认（`contenteditable` 的 `.dsh-rich-wysiwyg`，KaTeX 公式作为只读原子），离开该标签或保存时用 `htmlToMarkdown()` 把 DOM 序列化回 Markdown；`renderMath` 把原始 LaTeX 记在 `data-tex` 上，避免序列化时读到 MathML 文本。弹窗可拖标题栏移动、可拖右下角缩放，默认 860×760。
- **0.1.5**：卡片可拖动（标题栏）、可缩放（右下角）、双击标题栏复位；定位改为按真实尺寸测量 + 到边缘翻转/夹紧；滚动页面或点空白处关闭；`mousedown` 不再被拦截，图标恢复原生拖动换位能力。
- **0.1.3**：笔记与批注卡片支持图片（`![说明](路径)` → 内联 base64），修 `Zotero.File.getBinaryContentsAsync` 返回二进制字符串导致图片 0 字节的问题。
- **0.1.2**：点图标弹出的卡片接管显示（同时隐藏 Zotero 自带的纯文本浮窗），新增 `delete` / `show` 端点、批注缓存（同步命中才能抢在 Zotero 之前吞掉点击）；`onStartup` 接收 `rootURI`（之前为空导致 KaTeX 一直加载失败、公式退化成源码）。
- **0.1.1**：首个可用版本：`%%dsh-rich v1%%` 数据模型、KaTeX MathML 渲染、源码/编辑、`MD` 工具栏按钮、`list/create/render/dom/debug` 端点。

## 第三方

- [KaTeX](https://katex.org/)（`content/katex.min.js`），MIT 许可，见 `THIRD-PARTY-NOTICES.md`。

## 已知限制

- 只在 Zotero 7 的 PDF 阅读器里验证过（Zotero 10.0.10）。
- 卡片定位依赖 PDF.js 视图坐标，高 DPI / 多屏缩放下若图标偏移，滚动一下或重开这篇 PDF 即可重新测量。
- `.zotero-ft-cache` 与全文索引跟本插件无关；中文全文检索是 Zotero 自己的分词问题。

## 官方来源与许可

**唯一官方来源**是本仓库：

- 源码：<https://github.com/YaleShaw-XY/zotero-rich-annotations>
- 下载：<https://github.com/YaleShaw-XY/zotero-rich-annotations/releases/latest>，文件名为 `rich-annotations-<版本>.xpi`
- 自动更新走 `update.json`（`manifest.json` 里的 `update_url` 指向本仓库 main 分支）

v0.1.7 校核值（下载后可比对）：

| 文件 | 大小 | SHA-256 |
| --- | --- | --- |
| `rich-annotations-0.1.7.xpi` | 106032 字节 | `a4fd20d156552f0a4fb0db8021baf273003f2669394095d79860d43ea0ce9698` |

许可：[MIT](LICENSE)（第三方组件 KaTeX 同为 MIT，见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）。fork、修改、再分发都允许，但请务必：

1. 改掉 `manifest.json` 里的插件 id `rich-annotations@dsh.local` 和 `update_url`——两份同 id 的包会在用户机器上互相顶掉；
2. 不要用改过的包冒充本仓库的发布。
