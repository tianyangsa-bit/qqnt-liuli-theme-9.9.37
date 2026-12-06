// 琉璃 · 内嵌防撤回（渲染进程侧）
// ---------------------------------------------------------------------------
// 职责：接收主进程推送的撤回 id，在对应消息行上用琉璃的视觉语言画「已撤回」标注。
// 视觉令牌全部取自琉璃主题（--ll-danger / --ll-acrylic / --ll-on-glass），
// 不再使用独立插件的硬编码颜色，确保与主题一致。
// 所有 DOM 操作失败只记日志，不影响聊天界面。
// ---------------------------------------------------------------------------
"use strict";

const api = window.liuli_api;
if (!api) {
    console.warn("[liuli.recall] liuli_api 不存在，防撤回渲染未启动");
}

const STYLE_ID = "liuli-recall-style";
const TAG_CLASS = "liuli-recall-tag";
const PARENT_CLASS = "liuli-recall-parent";

let recalledIds = [];
let enabled = true;
let scanTimer = null;

function diag(msg) {
    try { api && api.recallDiag && api.recallDiag(msg); } catch (e) {}
    try { console.log("[liuli.recall]", msg); } catch (e) {}
}

/* ---------- 样式：全部用琉璃令牌，随主题明暗自动切换 ----------
 * 布局要点：.message-container 是 grid，往它末尾追加子节点会占一格，
 * 把头像挤到对面。所以标注必须"脱离布局"：
 *   .message-container { position: relative }  +  .tag { position: absolute }
 * 同时给行留出底部空间（padding-bottom），并让行本身 overflow 可见，
 * 既不被裁、也不改动任何 grid 格子。 */
function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
        .message-container.${PARENT_CLASS} {
            position: relative !important;
            overflow: visible !important;
            /* 用 margin 而不是 padding：grid 容器的 padding-bottom 只会撑大盒子，
               内容仍按原行高排布，绝对定位的标注会压在消息文字上。
               margin-bottom 在行与行之间真正留出空白带，标注落在这条空带里。 */
            margin-bottom: 20px !important;
        }
        .${TAG_CLASS} {
            position: absolute !important;
            left: 44px;
            /* 挂在行下沿之外的空带中，与消息正文完全分离 */
            top: calc(100% + 2px);
            display: inline-flex !important;
            align-items: center;
            gap: 5px;
            margin: 0 !important;
            padding: 1px 9px !important;
            border-radius: 999px;
            font-size: 11px;
            line-height: 17px;
            white-space: nowrap;
            pointer-events: none;
            z-index: 5;
            color: var(--ll-danger, #ffb4ab) !important;
            background: rgba(var(--ll-acrylic, 24, 26, 30), 0.72);
            border: 1px solid rgba(var(--ll-danger-rgb, 255, 180, 171), 0.38);
            opacity: 1 !important;
            visibility: visible !important;
            transform: none !important;
        }
        .${TAG_CLASS}[data-self="1"] {
            left: auto;
            right: 44px;
            color: var(--ll-on-glass-2, #c2c7cf) !important;
            border-color: rgba(var(--ll-on-glass-rgb, 226, 226, 229), 0.28);
        }
        .${TAG_CLASS}::before {
            content: "";
            width: 5px;
            height: 5px;
            border-radius: 50%;
            background: var(--ll-danger, #ffb4ab);
        }
        .${TAG_CLASS}[data-self="1"]::before {
            background: var(--ll-on-glass-2, #c2c7cf);
        }
    `;
    document.head.appendChild(style);
}

/* ---------- 找消息行 ----------
 * 琉璃 1.3.7 把行上的 .ml-item 类抹掉了，实测容器只剩 .message-container，
 * 行 id 形如 "ml-<msgId>"（挂在外层 div 上）。三级查找：精确 id → message-container
 * 反查 → 全文档 id 包含匹配。 */
function findRowById(msgId) {
    const idStr = String(msgId);
    let el = document.getElementById("ml-" + idStr);
    if (el) return el;
    el = document.getElementById(idStr);
    if (el) return el;

    // 遍历 .message-container，看它自己或内部节点的 id 是否含 msgId
    const rows = document.querySelectorAll(".message-container");
    for (const n of rows) {
        if (n.id && n.id.indexOf(idStr) !== -1) return n;
        const inner = n.querySelector('[id*="' + idStr + '"]');
        if (inner) return n;
    }

    // 最后兜底：全文档扫 id
    for (const n of document.querySelectorAll("[id]")) {
        if (n.id.indexOf(idStr) !== -1) return n;
    }
    return null;
}

let diagDomDumped = 0;
function dumpDomOnce(msgId) {
    if (diagDomDumped >= 3) return;
    diagDomDumped++;
    try {
        const items = document.querySelectorAll(".message-container");
        const ids = [];
        for (let i = 0; i < Math.min(items.length, 6); i++) ids.push(items[i].id || "(no-id)");
        const alt = document.querySelectorAll(".ml-item, [id^='ml-'], .chat-msg-area__vlist");
        diag("DOM dump#" + diagDomDumped + " | message-container=" + items.length +
            " ml-like=" + alt.length + " ids=" + JSON.stringify(ids) +
            " url=" + location.hash + " target=" + msgId);
        const row = findRowById(msgId);
        diag(row ? ("row found | " + row.className) : ("row NOT found for " + msgId));
    } catch (e) {
        diag("dump failed " + e);
    }
}

function tagTarget(row) {
    if (!row) return null;
    return (
        row.querySelector(".msg-content-container") ||
        row.querySelector(".message-content__wrapper") ||
        row.querySelector(".file-message--content") ||
        row
    );
}

/* ---------- 画标注 ---------- */
function paint(msgId, isSelf) {
    const row = findRowById(msgId);
    if (!row) { dumpDomOnce(msgId); return false; }

    // 标注挂在「消息行」上，而不是气泡容器上。
    // 气泡容器带 overflow 收口与琉璃的 ::before 伪元素，挂里面会被裁；
    // 行本身是 grid 容器，末尾追加子节点会落到新的一格，正常参与布局。
    const host = row.querySelector(".message-container") || row;
    if (host.querySelector(":scope > ." + TAG_CLASS)) {
        const t = host.querySelector(":scope > ." + TAG_CLASS);
        t.dataset.self = isSelf ? "1" : "0";
        return true;
    }

    host.classList.add(PARENT_CLASS);
    const tag = document.createElement("div");
    tag.className = TAG_CLASS;
    tag.textContent = "已撤回";
    tag.dataset.self = isSelf ? "1" : "0";
    host.appendChild(tag);

    const r = tag.getBoundingClientRect();
    diag("tag appended " + msgId + " | host=" + (host.className || "").slice(0, 60) +
        " rect=" + [r.width | 0, r.height | 0] + " parentOverflow=" +
        (getComputedStyle(host).overflow || ""));
    return true;
}

function paintAll() {
    if (!enabled) return;
    let ok = 0;
    for (const id of recalledIds) ok += paint(id, false) ? 1 : 0;
    return ok;
}

/* ---------- 主进程推送 ---------- */
function hookIpc() {
    if (!api) return;
    api.onRecallTipList((ids) => {
        recalledIds = Array.isArray(ids) ? ids : [];
        injectStyle();
        paintAll();
        diag("tipList " + recalledIds.length);
    });
    api.onRecallTip((id) => {
        if (id == null) return;
        if (!recalledIds.includes(id)) recalledIds.push(id);
        injectStyle();
        // 立即画一次，DOM 还没渲染出来就交给轮询
        if (!paint(id, false)) {
            scheduleScan();
        }
        diag("tip " + id);
    });
}

/* ---------- 轮询兜底：消息列表虚拟滚动，行会反复重建 ---------- */
function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
        scanTimer = null;
        paintAll();
    }, 120);
}

function installObserver() {
    const attach = () => {
        const list = document.querySelector(".chat-msg-area__vlist") || document.querySelector(".ml-list");
        if (!list) return false;
        const mo = new MutationObserver(() => scheduleScan());
        mo.observe(list, { childList: true, subtree: true });
        return true;
    };
    if (attach()) return;
    let tries = 0;
    const finder = setInterval(() => {
        if (attach() || ++tries > 100) clearInterval(finder);
    }, 300);
}

async function boot() {
    if (!api) return;
    injectStyle();
    try {
        const cfg = await api.recallConfig();
        enabled = cfg ? cfg.enabled !== false : true;
    } catch (e) {
        diag("config load failed " + e);
    }
    hookIpc();
    installObserver();
    // 打开聊天窗口时把历史撤回消息一次铺开
    try {
        const ids = await api.recallIds();
        recalledIds = Array.isArray(ids) ? ids : [];
        paintAll();
    } catch (e) {}
    setInterval(paintAll, 1500);
    diag("boot done | ids=" + recalledIds.length);
}

boot().catch((e) => diag("boot failed " + e));
