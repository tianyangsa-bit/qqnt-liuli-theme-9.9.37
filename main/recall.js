// 琉璃 · 内嵌防撤回（main 进程侧）
// ---------------------------------------------------------------------------
// 移植自 xh321/LiteLoaderQQNT-Anti-Recall v0.3.0，适配 NovaShell(9.9.37-54395) 与琉璃私有存储。
// 职责：
//   1. 挂钩 QQ 的 webContents.send，拦截 onRecvMsg / onRecvActiveMsg / onAddSendMsg /
//      onMsgInfoListUpdate，把消息缓存进环形缓冲，撤回发生时把灰条替换回原文。
//   2. 持久化到 JSON（零依赖），重启后仍能恢复。
//   3. 通过 IPC 把「已撤回消息 id 列表」推给渲染进程，由琉璃渲染标注。
// 任何异常只写日志，绝不抛到 QQ 主进程。
// ---------------------------------------------------------------------------
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ipcMain } = require("electron");

const SLUG = "liuli-dsh-theme";
const MSG_TYPE_GRAY_TIP = 5;
const SUB_TYPE_REVOKE = 4;

function createRecall(core) {
    // core: { dataDir, log, localPath }
    const log = (m) => { try { core.log("[recall] " + m); } catch (e) {} };
    const dataDir = path.join(core.dataDir, "recall");
    const configFile = path.join(dataDir, "config.json");
    const storeFile = path.join(dataDir, "messages.json");

    const defaultConfig = {
        enabled: true,
        antiSelf: false,      // 是否连自己的撤回也拦
        maxCache: 10000,      // 内存缓存上限
        dropPerTime: 500,     // 超限时一次丢多少
        persist: true,        // 落盘
    };

    let config = Object.assign({}, defaultConfig);
    let msgFlow = [];         // [{ id, sender, msg }]
    let recalled = [];        // [{ id, sender, msg }]
    let store = new Map();
    let dirty = false;
    let flushTimer = null;
    const watched = new WeakSet();

    /* ---------- 持久化 ---------- */
    function loadStore() {
        try {
            fs.mkdirSync(dataDir, { recursive: true });
            if (fs.existsSync(configFile)) {
                config = Object.assign({}, defaultConfig, JSON.parse(fs.readFileSync(configFile, "utf8")));
            } else {
                fs.writeFileSync(configFile, JSON.stringify(config, null, 2), "utf8");
            }
        } catch (e) { log("load config failed: " + e.message); }
        try {
            if (fs.existsSync(storeFile)) {
                const obj = JSON.parse(fs.readFileSync(storeFile, "utf8"));
                for (const k of Object.keys(obj)) store.set(k, obj[k]);
                log("store loaded: " + store.size + " msgs");
            }
        } catch (e) { log("load store failed: " + e.message); }
    }

    function flushNow() {
        if (!dirty || !config.persist) return;
        try {
            fs.mkdirSync(dataDir, { recursive: true });
            const obj = {};
            for (const [k, v] of store) obj[k] = v;
            const tmp = storeFile + ".tmp";
            fs.writeFileSync(tmp, JSON.stringify(obj), "utf8");
            fs.renameSync(tmp, storeFile);
            dirty = false;
        } catch (e) { log("flush failed: " + e.message); }
    }

    function flushSoon() {
        dirty = true;
        if (flushTimer) return;
        flushTimer = setTimeout(() => { flushTimer = null; flushNow(); }, 1000);
        if (flushTimer.unref) flushTimer.unref();
    }

    /* ---------- 撤回拦截 ---------- */
    function isRevokeMsg(item) {
        if (!item || item.msgType !== MSG_TYPE_GRAY_TIP) return false;
        const el = item.elements && item.elements[0];
        const rev = el && el.grayTipElement && el.grayTipElement.revokeElement;
        if (!rev) return false;
        if (config.antiSelf) return true;
        return !rev.isSelfOperate;
    }

    function pushFlow(msg, sender) {
        const id = msg && msg.msgId;
        if (!id) return;
        const idx = msgFlow.findIndex((x) => x.id === id);
        const rec = { id, sender, msg };
        if (idx === -1) msgFlow.push(rec); else msgFlow[idx] = rec;
        if (msgFlow.length > config.maxCache) msgFlow.splice(0, config.dropPerTime);
    }

    function rememberRecalled(rec) {
        if (!rec) return;
        if (!recalled.some((x) => x.id === rec.id)) recalled.push(rec);
        if (config.persist) { store.set(String(rec.id), rec); flushSoon(); }
    }

    function findOriginal(id) {
        const a = recalled.find((x) => x.id === id);
        if (a) return a;
        const b = msgFlow.find((x) => x.id === id);
        if (b) { rememberRecalled(b); return b; }
        const c = store.get(String(id));
        if (c) { rememberRecalled(c); return c; }
        return null;
    }

    /* 把撤回灰条替换为原文：把原文对象的字段写回灰条对象，
       跳过会影响列表排序/加载状态的字段。 */
    function restoreInto(tipMsg, original) {
        if (!original || !(original.msg instanceof Object)) return false;
        const skip = new Set(["msgSeq", "cntSeq", "clientSeq", "sendStatus", "emojiLikesList"]);
        const src = Object.assign({}, original.msg);
        src.isOnlineMsg = true;
        for (const key of Object.keys(src)) {
            if (skip.has(key)) continue;
            const nv = src[key];
            const ov = tipMsg[key];
            if (["msgAttrs", "msgMeta", "generalFlags"].includes(key) &&
                nv instanceof Object && ov instanceof Object) {
                tipMsg[key] = Object.assign(ov, nv);
            } else {
                tipMsg[key] = nv;
            }
        }
        return true;
    }

    /* 处理 args 里可能含 msgList 的包 */
    function handleMessageList(win, channel, args) {
        const payload = args.find(
            (a) => a && Array.isArray(a.msgList) && a.msgList.length > 0
        );
        if (!payload) return;
        const list = payload.msgList;
        const needIdx = [];
        let peer = "";
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            peer = item.peerUid || peer;
            if (isRevokeMsg(item)) needIdx.push(i);
        }
        if (!needIdx.length) return;
        needIdx.sort((a, b) => b - a);
        for (const i of needIdx) {
            const tip = list[i];
            const rec = findOriginal(tip.msgId);
            if (rec && restoreInto(tip, rec)) log("restored " + tip.msgId);
        }
        // 不按 peer 过滤：同一会话在不同窗口里 peerUid 可能不一致，
        // 过滤会把列表清空导致渲染侧拿不到任何 id。渲染侧找不到行会自动忽略。
        const ids = recalled.map((r) => r.id);
        sendToWindow(win, "liuli.recall.tipList", ids);
    }

    /* 处理增量 cmd 包 */
    function handleCommand(win, args) {
        const cmd = args.find((a) => a && typeof a.cmdName === "string");
        if (!cmd) return;
        const name = cmd.cmdName || "";
        const payload = cmd.payload;
        if (!payload) return;

        // 撤回事件
        if ((name.includes("onMsgInfoListUpdate") || name.includes("onActiveMsgInfoUpdate")) &&
            Array.isArray(payload.msgList) && payload.msgList.length &&
            isRevokeMsg(payload.msgList[0])) {
            const tip = payload.msgList[0];
            const rec = findOriginal(tip.msgId);
            if (rec) log("detected recall " + tip.msgId);
            // 关键：即便原文没找到（例如重启后缓存已空），也要把这条撤回 id 记进列表。
            // 否则渲染侧拿到的 tipList 永远是空，气泡一重建标注就消失。
            if (!recalled.some((r) => r.id === tip.msgId)) {
                const sender = tip.peerUid || (rec && rec.sender) || null;
                recalled.push({ id: tip.msgId, sender, msg: (rec && rec.msg) || null });
                if (config.persist) {
                    store.set(String(tip.msgId), { id: tip.msgId, sender, msg: (rec && rec.msg) || null });
                    flushSoon();
                }
            }
            sendToWindow(win, "liuli.recall.tip", tip.msgId);
            const peerNow = tip.peerUid || null;
            const idsNow = recalled
                .filter((r) => !peerNow || r.sender === peerNow || r.sender == null)
                .map((r) => r.id);
            sendToWindow(win, "liuli.recall.tipList", idsNow);
            // 从增量队列里摘掉这条，避免 UI 立刻变成灰条
            cmd.cmdName = "none";
            payload.msgList.pop();
            return;
        }

        // 正常消息入缓存
        let msgs = null;
        if ((name.includes("onRecvMsg") || name.includes("onRecvActiveMsg")) &&
            Array.isArray(payload.msgList)) {
            msgs = payload.msgList.map((m) => [m, m.peerUid]);
        } else if (name.includes("onAddSendMsg") && payload.msgRecord) {
            msgs = [[payload.msgRecord, payload.msgRecord.peerUid]];
        } else if ((name.includes("onMsgInfoListUpdate") || name.includes("onActiveMsgInfoUpdate")) &&
            Array.isArray(payload.msgList)) {
            msgs = payload.msgList.map((m) => [m, m.peerUid]);
        }
        if (msgs) for (const [m, s] of msgs) pushFlow(m, s);
    }

    function sendToWindow(win, channel, payload) {
        try {
            if (!win || win.isDestroyed()) return;
            const wc = win.webContents;
            if (!wc || wc.isDestroyed()) return;
            const raw = (wc.__nsOriginalSend || wc.send);
            raw.call(wc, channel, payload);
        } catch (e) { log("send failed: " + e.message); }
    }

    /* ---------- 窗口挂载 ---------- */
    function attachWindow(win) {
        try {
            if (!win || !win.webContents) return;
            const wc = win.webContents;
            if (watched.has(wc)) return;
            watched.add(wc);

            const original = wc.send.bind(wc);
            wc.__nsOriginalSend = original;

            wc.send = function (channel, ...args) {
                try {
                    if (Array.isArray(args) && args.length) {
                        handleMessageList(wc.__ownerWindow || win, channel, args);
                        handleCommand(wc.__ownerWindow || win, args);
                    }
                } catch (e) { log("intercept error: " + e.message); }
                return original.call(wc, channel, ...args);
            };
            // 兼容某些版本挂 _events 的原始对象
            if (wc.__qqntim_original_object) {
                wc.__qqntim_original_object.send = wc.send;
            }
            log("attached window " + (wc.getURL ? wc.getURL() : ""));
        } catch (e) { log("attach failed: " + e.message); }
    }

    /* ---------- IPC ---------- */
    function registerIpc() {
        ipcMain.handle("liuli.recall.getConfig", () => config);
        ipcMain.handle("liuli.recall.setConfig", (_e, next) => {
            config = Object.assign({}, config, next || {});
            try {
                fs.mkdirSync(dataDir, { recursive: true });
                fs.writeFileSync(configFile, JSON.stringify(config, null, 2), "utf8");
            } catch (e) { log("save config failed: " + e.message); }
            return config;
        });
        ipcMain.handle("liuli.recall.getRecalledIds", (_e, peer) => {
            return recalled.filter((r) => !peer || r.sender === peer).map((r) => r.id);
        });
        ipcMain.handle("liuli.recall.clear", async () => {
            recalled = [];
            store.clear();
            dirty = true;
            flushNow();
            return true;
        });
        ipcMain.handle("liuli.recall.diag", (_e, msg) => {
            try {
                fs.appendFileSync(path.join(dataDir, "render-diag.log"),
                    new Date().toISOString() + " " + String(msg ?? "") + "\n", "utf8");
            } catch (e) {}
            return true;
        });
    }

    /* ---------- 生命周期 ---------- */
    function start() {
        loadStore();
        registerIpc();
        log("started | enabled=" + config.enabled + " persist=" + config.persist);
    }

    function stop() { flushNow(); }

    return {
        start, stop, attachWindow,
        get config() { return config; },
        log,
    };
}

module.exports = { createRecall };
