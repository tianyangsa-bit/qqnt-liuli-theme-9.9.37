# 琉璃 · QQNT 9.9.37 适配版

> 上游：[LilycleHeart/qqnt-liuli-theme](https://github.com/LilycleHeart/qqnt-liuli-theme)（`liteloader` 分支，v1.3.5）
> 本仓库把同一份主题适配到 **QQNT 9.9.37-54395 / Electron 40.0.0 / Node.js 24.11.1**，并针对新版 DOM 做了性能与交互修复。

设计语言没有改：MCU 壁纸取色、磨砂玻璃、TG/TIM 气泡、Markdown、@ 高亮、级联入场、布局自定义全部保留。下面的改动只解决新版 QQ 上的可用性与性能问题。

## 适配环境

| 组件 | 版本 |
|---|---|
| QQNT | 9.9.37-54395（Windows x64） |
| Electron | 40.0.0 |
| Node.js | 24.11.1 |
| Chromium | 144.0.7559.60 |
| LiteLoaderQQNT | 1.4.1（需带 9.9.37 文件校验绕过：[liteloader-qqnt-9.9.37](https://github.com/tianyangsa-bit/liteloader-qqnt-9.9.37)） |

---

# 内嵌防撤回（新增）

本版本把防撤回能力直接长进了琉璃，不再依赖独立插件。实现移植自
[xh321/LiteLoaderQQNT-Anti-Recall](https://github.com/xh321/LiteLoaderQQNT-Anti-Recall) v0.3.0，
针对 QQNT 9.9.37 与 NovaShell 宿主做了完整适配。

## 它做什么

1. 拦截 QQ 主进程的 `webContents.send`，监听 `onRecvMsg` / `onRecvActiveMsg` /
   `onAddSendMsg` / `onMsgInfoListUpdate` / `onActiveMsgInfoUpdate`，把正常消息缓存进环形缓冲。
2. 撤回发生时，把灰条提示消息的字段整体写回原文（跳过 `msgSeq` / `cntSeq` / `clientSeq` /
   `sendStatus` / `emojiLikesList`），消息内容原地恢复；同时从增量队列里摘掉这条，避免 UI 立刻变灰条。
3. 无论原文是否命中缓存（例如重启后缓存已空），撤回的 msgId 都会记入持久列表，
   保证标注不会因为气泡重建而消失。
4. 通过 IPC 把撤回 id 推给渲染进程，由琉璃绘制「已撤回」标注。

## 持久化

原版依赖 `level-party`（LevelDB），在 NovaShell 生态里没有 `node_modules`，`require` 必失败，
导致 `saveDb` 永远不可用、重启即丢消息。本实现改为**零依赖单文件 JSON 存储**：

```
data/liuli-dsh-theme/recall/
├── config.json     # 配置
├── messages.json   # 撤回消息原文（防抖 1s 落盘，退出时强制 flush）
└── render-diag.log # 渲染侧诊断（排障用）
```

接口仍对齐 `get / put / clear / close`，上层代码无需感知差异。

## 标注视觉

标注不是套一层白底黑字，而是用琉璃自己的设计令牌画，随明暗主题自动切换：

| 元素 | 令牌 |
|---|---|
| 文字 / 边框 / 圆点 | `--ll-danger`、`--ll-danger-rgb` |
| 底色 | `--ll-acrylic`（0.72 不透明度） |
| 自己发出的消息 | 降为 `--ll-on-glass-2` 中性色，与对方消息区分 |

布局采用「行外空带」方案：给消息行加 `margin-bottom: 20px` 撑出独立空白带，
标注 `position: absolute; top: calc(100% + 2px)` 落在该空带内。
这样既不遮挡消息正文，也不占用 `.message-container` 的 grid 格子（避免头像被挤到对侧）。
自己发的消息标注靠右，对方的靠左，跟随头像方向。

## 关键技术点：为什么不能直接挂到气泡容器上

琉璃的气泡容器（`.msg-content-container`）带 `overflow` 收口，并用 `::before` 绘制气泡底。
绝对定位子元素挂进去会被裁掉或被伪元素压住；直接追加普通子节点又会占用 grid 格子导致头像错位。
最终方案是挂在 `.message-container` 行容器上，靠 `margin-bottom` 留出物理空白带。

## NovaShell 宿主兼容

琉璃原本直接引用全局 `LiteLoader`，而 NovaShell 把全局对象命名为 `NovaShell`。
`main/index.js` 顶部补了一层别名：

```js
if (typeof globalThis.LiteLoader === "undefined" && globalThis.NovaShell) {
    globalThis.LiteLoader = globalThis.NovaShell;
}
```

这层别名必须位于任何 `LiteLoader.path` / `LiteLoader.versions` 求值之前，否则模块顶层直接抛
`LiteLoader is not defined`，整个插件加载失败（此前 renderer 日志里的
`reset config failed: LiteLoader is not defined` 就是这个原因）。

## 排障

打开聊天窗口后若看不到标注，查看：

```
data/liuli-dsh-theme/recall/render-diag.log
```

日志会记录 `boot done | ids=N`、`tipList N`、`tip <msgId>`、`tag appended` 等节点，
可直接定位是「没收到撤回事件」「没找到消息行」还是「插入了但不可见」。

---

# 1.3.7+qq9937

## 新增：列表滑翔高亮

原来每个列表项各自 `background` 淡入淡出：鼠标从一行移到下一行，是「上一行原地消失、下一行原地出现」。现在改成一块共享高亮跟着指针在行间平移。

| 行为 | 实现 |
|---|---|
| 同一列表内换行 | `transform` + `width/height` 连续滑动 |
| 位移时长 | 按距离给：跨一行约 240ms，跨多行封顶 280ms |
| 行间空隙 | 60ms 宽限，指针扫过 1px 行距不会闪断 |
| 跨列表（会话 → 群成员） | 直接跳位淡入，不做横跨窗口的飞行 |
| 滚动列表 | 立即隐藏，停手 140ms 后用 `elementFromPoint` 重新吸附 |
| 离开窗口 / 失焦 / 拉伸 | 立即淡出 |
| 虚拟列表回收节点 | 500ms 巡检 `isConnected`，断开即收 |
| `prefers-reduced-motion` | 关闭过渡，直接跳位 |

覆盖范围：

- 左侧消息/会话列表 `.recent-contact-item`
- 群聊群成员列表 `.group-user`（高亮落在 `.group-user__content`，与原生悬停区域一致）
- 右键菜单项 `.q-context-menu-item`
- 设置页左侧导航 `.nav-item`

实现上只用一块 `body` 级 fixed 合成层，动的只有 `transform / width / height / opacity`，不碰任何 QQ 节点，不触发列表排版。

## 修复：会话列表悬停底色仍在「原地出现 / 消失」

实测（枚举 `document.styleSheets` 得到）QQ 9.9.37 的会话悬停底色不在行元素上，而是画在：

```css
.recent-contact-item:hover .item__content[data-v-6cc45a37]::before
```

所以只清 `.recent-contact-item` 的背景没有用。现在只清**没有未读角标**的行——有角标的行上，同一个伪元素被主题画成了左缘品牌微光，动它会闪。

## 性能：模糊预算

每个 `backdrop-filter` 都是一块独立合成表面，壁纸/内容一变就要重跑一次高斯模糊。原版同时有十几层在跑。

| 表面 | 之前 | 现在 |
|---|---|---|
| 每条对方消息气泡 | `blur(12px)` × 几十个 | 无（底色本就接近不透明） |
| 群成员面板 `.group-box` | 18px，且嵌在 `.right-sidebar` 里 = 双层 | 无（外层已模糊） |
| 左栏 / 会话列表 / 右栏 / 资料卡 | 18px | 9px |
| 弹层、右键菜单 | 28px | 无，0.97 实底 |
| 输入区 / 展开功能栏 | 40px | 10px |
| 琉璃面板 / 壁纸编辑器 | 28–30px | 无，0.94–0.97 实底 |
| 设置页整窗 `.setting-layout` | 18px | 无，0.9 实底 |
| 转发卡片 | 14px | 无 |
| 独立窗口整窗 | 24px | 12px |

群聊一屏 30 条消息：约 **36 个模糊表面 → 5 个**，半径减半。

## 性能：动画

- 群成员「最近 3 位发言者」的头像呼吸是无限循环的 `box-shadow` 动画。`box-shadow` 不可合成，每帧都要重绘该行，而它就长在群成员列表里，滚动和 hover 一直在和它抢绘制 → 改成静态光环。
- 全库 `animation: ... infinite` 现在为 **0**。

## 性能：热路径

| 位置 | 问题 | 处理 |
|---|---|---|
| 侧栏 MutationObserver | 群成员列表 hover 会反复插入/删除行内节点，每批都跑一次全量扫描（遍历成员行 → 算管理块 → 回扫 60 条消息） | 250ms 节流 + 末尾补跑 |
| `fixContrast` | 只给"命中"的节点打标记，颜色正常的节点每 8 秒重新 `getComputedStyle` | `WeakSet` 记账，每个节点只判一次 |
| 消息 MutationObserver | 属性改动、空记录也会触发消息分组重算 | 只认真正的 `childList` 节点增删 |
| 路由同步 | 400ms | 1200ms |
| 全量样式的兜底 pass | 1500ms 跑一整套 | 拆成 2s 轻活 + 8s 重活 |
| 壁纸 revision 轮询 | 1500ms | 3000ms |
| 设置页 `refreshErrors / refreshInfo` | 3000ms | 5000ms |
| `mousemove` | 每次执行 | `requestAnimationFrame` 节流 |
| 兜底 pass 作用域 | 所有窗口 | 仅 `data-liuli-scope="main"` |
| 截图 / 隐藏 / blank 窗口 | 照样注入 | 直接跳过 |
| 设置页 CSS | 16 个文件 | 9 个 |

---

# 1.3.6+qq9937

## 消息气泡过大

`assets/bubbles.css`

- 气泡内边距 `8px 13px` → `6px 10px`；
- 移除 `.message-container` 的 `min-height: 44px` 与 `.msg-content-container` 的 `min-height: 36px`。

这两条 `min-height` 原本是为了「头像不孤立」加的下限，但 9.9.37 的单行气泡自带内边距，叠加后一行文字被撑成 44px 高的胶囊。

## 自己的消息离头像太远

实际间距是「grid 模板间隙 + QQ 自己的 `column-gap`」叠加：

```css
.message-container { column-gap: 0 !important; }
.message-container:has(.msg-content-container.container--others) {
  grid-template-columns: 0px 32px 2px minmax(0, 1fr) 0px 0px !important;
}
.message-container:has(.msg-content-container.container--self) {
  grid-template-columns: 0px minmax(0, 1fr) 2px auto 32px 0px !important;
}
.message-container > [class*="avatar"] { margin-left: 0 !important; margin-right: 0 !important; }
```

## 悬浮窗口里，右上角按钮只有下半截能点

9.9.37 的窗口顶部约 36px 被 QQ 标成 `-webkit-app-region: drag`。Electron 的命中测试在 drag 区**不派发鼠标事件**，胶囊自己写 `no-drag` 也没用。

- 胶囊展开期间（`state.l || state.r`），`syncTopDrag()` 把顶部拖动层临时改成内联 `no-drag`；收起时还原为 `drag`。
- 胶囊 `z-index` 抬到 `99999`，子元素显式 `no-drag`。

## 未选中会话时完全没反应

空状态下 QQ 把 `.empty-panel` 和 `.empty-panel_head` 整块标成内联 `!important` 的 drag 区，外部样式表覆盖不掉。`forceNoDrag()` 用内联 `!important` 反写，并在兜底轮询里持续纠正。

---

## 材质与配置

- 默认模糊半径 `18px → 9px`；老配置里存着的 `18`（老默认值）会在加载时迁移为 9，用户自己调过的其它数值保留。
- 参数在 **设置 → 琉璃 → 外观**：模糊、不透明度、泛光、阴影、壁纸遮罩。

## 安装

1. 先把 LiteLoaderQQNT 装到 QQ 9.9.37 上（需要文件校验绕过，否则改 `package.json` 会被 `error code v2:-8` 拦下）；
2. 把本仓库整个目录放到：

```
<QQ安装目录>/versions/<版本>/resources/app/LiteLoaderQQNT/plugins/liuli-dsh-theme/
```

3. 重启 QQ，设置 → 琉璃 里配置壁纸与配色。

目录名必须是 `liuli-dsh-theme`（与 `manifest.json` 的 `slug` 一致），否则 `local://profile/plugins/<slug>/assets/` 的样式/图片会 404。

## 已知限制

- 只在 9.9.37-54395 实测；同系列小版本大概率通用。
- 气泡与头像的 4px 间距是肉眼调的值，觉得太紧可以把 `assets/bubbles.css` 里两处 `4px` 改回 `6px/8px`。
- 空会话面板改成 `no-drag` 后，不能再用空聊天区拖动窗口，标题栏仍可拖。
- 剩余模糊为 9–10px，核显在 2K 以上窗口仍有成本，可在 设置 → 琉璃 → 外观 里继续调低。
- 列表滑翔高亮依赖 `pointerover/pointerout`，在 `-webkit-app-region: drag` 区域内不会触发（列表区本身不是 drag 区）。

## 上游与许可

- 设计与实现：LilycleHeart，MIT License；
- 本仓库只是针对 QQNT 9.9.37 的兼容性与性能补丁，未改变原主题的视觉设计。
