/* ============================================================================
 * 100bcards 一键开卡包  —  content script   v1.1.0
 * 目标站点: https://100bcards.com/   (游戏 "1 in 100 Billion")
 *
 * 站点是纯前端单页应用，所有交互都挂在真实 DOM 上。本脚本不模拟鼠标坐标，
 * 而是直接命中它自己的交互钩子：
 *
 *   #pouch        click -> autoTear()      撕包（event.detail===0 不会被 clickBlocked 拦）
 *   #againButton  click -> advanceResult() 下一张 / 下一包（.cta-row.waiting 时锁住）
 *   body[data-screen]                      当前界面 home|result|market|binder|trophy
 *   #stage.no-packs                        当前卡包已空
 *   #stage.opening / #stage.swapping       撕包动画 / 换包动画进行中
 *   #tray [data-pack]                      托盘里的其它卡包，点一下切换
 *   #marketView .claim[data-claim|data-free|data-base]  免费领包
 *   #levelDialog / #dialog[open]           升级弹窗 & 命名包弹窗，会打断流程
 *
 * v1.1.0 新增：等级宝箱
 *   #levelChest        click -> openChest()   一次把当前所有待领宝箱批量领完
 *   #levelChest.has    / #chestBadge(计数)    表示有宝箱可领
 *   body.chest-collecting / #levelChest[aria-busy=true]   领取动画进行中，站点在此期间锁输入
 *   宝箱里是随机卡包（60% 基础 / 20% 普通 / 10% 蓝 / 5% 紫 / 5% 金），
 *   所以“撕包 -> 升级 -> 开宝箱 -> 更多包”能自己滚起来。
 *
 * 因此整条流水线是：
 *   领宝箱 -> 撕包 -> 等翻牌动画结束 -> 推进 -> 包空切下一个包
 *           -> 全空去市场领免费包 -> 回主页继续。
 * ========================================================================== */

(() => {
  "use strict";
  if (window.__kaboAutoOpenInstalled) return;
  window.__kaboAutoOpenInstalled = true;

  /* 同一个页面只留一个实例。
   * 典型场景：商店外 CRX 版 + 「加载已解压」版同时装着（两个扩展 ID 不同，
   * 各自有独立的隔离世界），两份 content script 会各点一遍、互相抢站点的输入锁。
   * DOM 是跨隔离世界共享的，所以用 documentElement 上的标记挡住后来的那一份。
   * 改完扩展记得刷新页面，标记是随文档走的。 */
  const INSTANCE_ATTR = "data-kabo-instance";
  try {
    const de = document.documentElement;
    if (de.getAttribute(INSTANCE_ATTR) === "1") return;
    de.setAttribute(INSTANCE_ATTR, "1");
  } catch (_) { /* 拿不到 documentElement 就不拦 */ }

  /* ------------------------------------------------------------------ 配置 */

  const DEFAULTS = {
    interval: 200,     // 主循环节拍(ms)，越小越激进；180 以下基本无损
    limit: 0,          // 本次最多开多少包，0 = 不限（开到没包为止）
    autoMarket: true,  // 包空后自动去市场领免费包
    autoChest: true,   // 升级掉的宝箱自动领取
    autoDialog: true,  // 自动关掉升级弹窗 / 命名包弹窗
    mute: false,       // 开始时静音
    namePack: "KABO",  // 命名包(past/namesake)自动填的名字
    pos: null          // 面板位置 {left, top}
  };

  const K = {
    host: "kabo-autoopen-host",
    cfg: "kabo.settings.v1"
  };

  // 宝箱相关节奏（站点本身：每次飞行 1700ms、间隔 500ms、输入锁期间不可点其它东西）
  const CHEST_GAP = 500;      // 两次点击宝箱的最小间隔
  const CHEST_BACKOFF = 2200; // 连续点了没反应后的冷却

  const cfg = Object.assign({}, DEFAULTS);
  const EXT = (() => {
    try {
      return typeof chrome !== "undefined" && !!(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  })();
  const S = {
    running: false,
    packs: 0,        // 本次会话撕开的包数
    cards: 0,        // 本次会话推进的卡数
    chests: 0,       // 本次会话领到的宝箱数
    t0: 0,           // 启动时间
    note: "待机",
    timer: 0,
    uiTimer: 0,
    lastPouch: 0,
    pouchHits: [],
    lastTray: 0,
    lastMarket: 0,
    claimedHere: 0,
    chestSeen: null, // 上次观察到的“待领宝箱”数
    chestTryAt: 0,   // 上次点宝箱的时刻
    chestMiss: 0,    // 点了但被站点忽略的次数
    chestWait: 0,    // 宝箱冷却截止时刻
    idleUntil: 0,
    started: false
  };

  /* ------------------------------------------------------------ DOM 小工具 */

  const byId = (id) => document.getElementById(id);
  const one = (sel, root = document) => root.querySelector(sel);
  const many = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function live(el) {
    return !!(el && el.isConnected && !el.disabled && !el.hidden);
  }

  /** 直接派发原生 click：站点所有钩子都吃 click(mousedown 不需要) */
  function hit(el) {
    if (!live(el)) return false;
    try {
      el.click();
      return true;
    } catch (_) {
      return false;
    }
  }

  const screen = () => document.body.dataset.screen || "";
  const stage = () => byId("stage");

  /** 当前卡包是否还有货（站点用 #stage.no-packs 表达 “当前包为空”） */
  function hasPack() {
    const st = stage();
    return !!st && !st.classList.contains("no-packs");
  }

  function pouchBusy() {
    const p = byId("pouch"), st = stage();
    return !!(
      (p && p.getAttribute("aria-busy") === "true") ||
      (st && st.classList.contains("opening"))
    );
  }

  /** 换包飞行中（站点会忽略托盘 / 撕包 / 宝箱的点击） */
  function swapping() {
    const st = stage();
    return !!(st && st.classList.contains("swapping"));
  }

  /** 翻牌动画是否已经放完（.cta-row.waiting 期间站点会忽略推进） */
  function canAdvance() {
    const rv = byId("resultView");
    if (!rv || rv.hidden) return false;
    const dlg = byId("dialog");
    if (dlg && dlg.open) return false;
    const cta = one("#resultView .cta-row");
    if (!cta || cta.classList.contains("waiting")) return false;
    const cs = byId("cardStage");
    if (cs && cs.classList.contains("advancing")) return false;
    return true;
  }

  function marketClaims() {
    const mv = byId("marketView");
    if (!mv || mv.hidden) return [];
    // 优先金包/日常礼包，再货架
    const order = ['[data-free]', '[data-base]', '[data-claim]'];
    for (const sel of order) {
      const list = many(sel, mv).filter((b) => !b.disabled && !stuckClick(b));
      if (list.length) return list;
    }
    return [];
  }

  /* ------------------------------------------------------------ 等级宝箱 */

  const chestBtn = () => byId("levelChest");

  /** 站点是否正在播放“领取宝箱”的批量动画（这期间它自己锁输入） */
  function chestBusy() {
    const b = chestBtn();
    return !!(
      document.body.classList.contains("chest-collecting") ||
      (b && b.getAttribute("aria-busy") === "true")
    );
  }

  /** 待领宝箱数量：优先读角标数字，退化为 .has 类 */
  function chestCount() {
    const b = chestBtn();
    if (!b) return 0;
    const badge = byId("chestBadge");
    let n = 0;
    if (badge && !badge.hidden) {
      const v = parseInt(String(badge.textContent || "").trim(), 10);
      if (Number.isFinite(v)) n = v;
    }
    if (n > 0) return n;
    return b.classList.contains("has") ? 1 : 0;
  }

  /** 记录“待领数量下降”= 领到了宝箱（升级时数量会上升，不算） */
  function observeChests() {
    if (chestBusy()) return;
    const n = chestCount();
    if (S.chestSeen !== null && n < S.chestSeen) S.chests += S.chestSeen - n;
    S.chestSeen = n;
  }

  /** 手动领取（面板上的“宝箱”数字可点） */
  function claimChestOnce() {
    if (chestBusy()) return false;
    const n = chestCount();
    if (n <= 0) return false;
    if (document.hidden) {
      S.note = "宝箱要页面在前台才能领";
      return false;
    }
    if (swapping() || pouchBusy()) return false;
    S.chestSeen = n;
    if (hit(chestBtn()) && chestBusy()) {
      S.note = "手动领取宝箱 ×" + n;
      return true;
    }
    return false;
  }

  /**
   * 自动领宝箱：有货就点，一次点击站点会把所有待领宝箱批量领完。
   * 返回 true 表示这一拍已经处理掉了，不再做别的动作。
   */
  function tryChest(now) {
    const n = chestCount();
    if (n <= 0) {
      S.chestMiss = 0;
      return false;
    }
    // 后台标签页里站点会取消宝箱动画并把输入锁留着，等回到前台再领
    if (document.hidden) {
      S.note = "宝箱待领 ×" + n + "（等页面回到前台）";
      return true;
    }
    if (now < S.chestWait) {
      // 冷却期间不拦着撕包，宝箱先放着，等冷却过了再领
      S.note = "宝箱冷却 " + Math.ceil((S.chestWait - now) / 1000) + "s";
      return false;
    }
    if (swapping()) {
      S.note = "换包中…";
      return true;
    }
    if (now - S.chestTryAt < CHEST_GAP) {
      S.note = "开宝箱…";
      return true;
    }
    // 弹窗 / 撕包由上层状态机先处理，避免点了被站点丢弃
    const dlg = byId("dialog");
    if (dlg && dlg.open) return false;
    if (pouchBusy()) return false;

    S.chestTryAt = now;
    if (hit(chestBtn()) && chestBusy()) {
      S.chestMiss = 0;
      S.note = "开宝箱 ×" + n;
      return true;
    }
    // 点了没锁上：多半是被 opening/grip/levelDialog 挡住了，退一步再来
    S.chestMiss++;
    S.note = "宝箱暂不可领，重试中";
    if (S.chestMiss >= 4) {
      S.chestMiss = 0;
      S.chestWait = now + CHEST_BACKOFF;
    }
    return true;
  }

  /* 防呆：同一个按钮点了几次还不变灰，就本轮跳过它，避免死循环空转 */
  const memo = new Map();
  function sigOf(el) {
    if (el.id) return "#" + el.id;
    const d = el.dataset || {};
    if (d.claim != null) return "claim:" + d.claim;
    if ("free" in d) return "free";
    if ("base" in d) return "base";
    if (d.pack) return "pack:" + d.pack;
    return String(el.className || "") + ":" + String(el.textContent || "").slice(0, 12);
  }
  function noteClick(el) {
    const k = sigOf(el);
    const m = memo.get(k) || { n: 0, t: 0 };
    if (performance.now() - m.t > 3000) m.n = 0;
    m.n++;
    m.t = performance.now();
    memo.set(k, m);
  }
  function stuckClick(el) {
    const m = memo.get(sigOf(el));
    return !!m && m.n >= 3 && performance.now() - m.t < 3000;
  }

  /* --------------------------------------------------------------- 弹窗处理 */

  function handleDialog(dlg) {
    // 命名包：必须给个名字才能继续撕包
    const input = one("#pastInput", dlg);
    const okPast = one("[data-past]", dlg);
    if (input && okPast) {
      const name = String(cfg.namePack || "KABO").slice(0, 20) || "KABO";
      if (input.value !== name) {
        input.value = name;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return hit(okPast);
    }
    // 其它弹窗：点它自己的确认按钮
    const btn = one(
      ".lu-ok:not([disabled]), [data-close]:not([disabled]), .share-actions .claim:not([disabled]), .claim:not([disabled])",
      dlg
    );
    if (btn && hit(btn)) return true;
    try {
      dlg.close();
      return true;
    } catch (_) {
      return false;
    }
  }

  /* ----------------------------------------------------------- 状态机：一步 */

  function step(now) {
    observeChests();

    // 0) 站点正在播“领取宝箱”的批量动画：它自己锁了输入，等它放完
    if (chestBusy()) {
      S.note = "领取宝箱中…";
      return;
    }

    if (S.idleUntil > now) {
      const left = Math.ceil((S.idleUntil - now) / 1000);
      S.note = "等待补货 " + left + "s";
      return;
    }

    // 1) 升级结算弹窗（会挡住 pouch / againButton / 宝箱）
    const ld = byId("levelDialog");
    if (ld && !ld.hidden && cfg.autoDialog) {
      const ok = byId("levelDialogOk");
      if (hit(ok)) {
        S.note = "关闭升级弹窗";
        return;
      }
    }

    // 2) 通用 <dialog>（命名包 / 说明 / 分享…）
    const dlg = byId("dialog");
    if (dlg && dlg.open && cfg.autoDialog) {
      if (handleDialog(dlg)) {
        S.note = "处理弹窗";
        return;
      }
    }

    const sc = screen();
    if (sc === "result") return stepResult(now);
    if (sc === "home") return stepHome(now);
    if (sc === "market") return stepMarket(now);
    if (!sc) {
      S.note = "等待游戏加载…";
      return;
    }
    // 图鉴 / 奖杯等：先回家（宝箱只能在主页领）
    if (S.running && sc !== "home") {
      S.note = "返回主页";
      hit(byId("homeButton"));
    }
  }

  function stepResult(now) {
    if (!canAdvance()) {
      const prog = byId("resultProgress");
      S.note = prog && !prog.hidden ? "翻牌 " + prog.textContent.trim() : "翻牌动画…";
      return;
    }
    if (hit(byId("againButton"))) {
      S.cards++;
      S.note = "推进下一张";
    }
  }

  function stepHome(now) {
    if (pouchBusy()) {
      S.note = "撕包中…";
      return;
    }

    // 1) 宝箱优先：一次点击批量领完，里头的卡包会让流水线继续滚
    if (cfg.autoChest && tryChest(now)) return;

    // 2) 当前包还有货就撕
    if (hasPack()) {
      if (now - S.lastPouch < Math.max(150, cfg.interval)) return;
      // 连点几次都没引起任何变化，说明这一包其实打不开，先退一步
      S.pouchHits = S.pouchHits.filter((t) => now - t < 2500);
      if (S.pouchHits.length >= 4) {
        S.pouchHits = [];
        S.note = "撕包未响应，稍后重试";
        S.idleUntil = now + 1200;
        return;
      }
      if (hit(byId("pouch"))) {
        S.lastPouch = now;
        S.pouchHits.push(now);
        S.packs++;
        S.note = "开包 ×" + S.packs;
        pushState();
        if (cfg.limit > 0 && S.packs >= cfg.limit) {
          stop("已达到设定上限 " + cfg.limit + " 包");
        }
      }
      return;
    }
    S.pouchHits = [];

    // 3) 当前包已空：先试托盘里的其它卡包
    const slot = nextTraySlot();
    if (slot && !stuckClick(slot) && now - S.lastTray > 1200) {
      S.lastTray = now;
      if (hit(slot)) {
        noteClick(slot);
        S.note = "切换到下一款卡包";
        return;
      }
    }

    // 4) 真的一包不剩
    if (cfg.autoMarket && now - S.lastMarket > 1000) {
      S.lastMarket = now;
      if (hit(byId("marketButton"))) {
        S.note = "去市场领免费包";
        return;
      }
    }
    S.note = "卡包已开完";
    S.idleUntil = now + 2500;
  }

  /**
   * 托盘槽位：站点只把“非当前包”放进 #tray，数量为 0 的槽位会被设成
   * visibility:hidden。优先挑一个还有货的，别在空包上打转。
   */
  function nextTraySlot() {
    const slots = many("#tray [data-pack]");
    for (const s of slots) {
      if (s.style.visibility === "hidden") continue;
      const n = parseInt(String((s.querySelector(".tray-count") || {}).textContent || "").replace(/[^\d]/g, ""), 10);
      if (Number.isFinite(n) && n <= 0) continue;
      return s;
    }
    return slots[0] || null;
  }

  function stepMarket(now) {
    const claims = marketClaims();
    if (claims.length) {
      if (now - S.lastMarket < 300) return;
      S.lastMarket = now;
      const target = claims[0];
      if (hit(target)) {
        noteClick(target);
        S.claimedHere++;
        S.note = "领取免费包 ×" + S.claimedHere;
      }
      return;
    }
    // 没得领：回家继续开（领到过就不必等，真的没货才歇一会儿）
    if (now - S.lastMarket > 500) {
      S.lastMarket = now;
      S.note = "回主页";
      hit(byId("homeButton"));
      if (!S.claimedHere) S.idleUntil = now + 2500;
      S.claimedHere = 0;
    }
  }

  /* --------------------------------------------------------------- 主循环 */

  function loop() {
    S.timer = 0;
    if (!S.running) return;
    const now = performance.now();
    try {
      step(now);
    } catch (e) {
      S.note = "异常：" + (e && e.message ? e.message : e);
    }
    S.timer = setTimeout(loop, Math.max(120, cfg.interval));
  }

  function start(reason) {
    if (S.running) return;
    S.running = true;
    S.started = true;
    S.t0 = performance.now();
    S.packs = 0;
    S.cards = 0;
    S.chests = 0;
    S.idleUntil = 0;
    S.claimedHere = 0;
    S.pouchHits = [];
    S.chestSeen = chestCount();
    S.chestMiss = 0;
    S.chestWait = 0;
    S.note = "启动" + (reason ? "（" + reason + "）" : "");
    if (cfg.limit > 0) S.note += " · 上限 " + cfg.limit + " 包";
    if (cfg.mute) muteIfNeeded();
    paint();
    pushState();
    clearTimeout(S.timer);
    S.timer = setTimeout(loop, 60);
  }

  function stop(why) {
    if (!S.running) return;
    S.running = false;
    clearTimeout(S.timer);
    S.timer = 0;
    S.note = why || "已停止";
    paint();
    pushState();
  }

  function toggle() {
    S.running ? stop("手动停止") : start("手动");
  }

  function muteIfNeeded() {
    const b = byId("soundButton");
    // aria-label === 关闭音效 表示当前是开着的
    if (b && (b.getAttribute("aria-label") || "").includes("关闭音效")) hit(b);
  }

  /* ------------------------------------------------------------- 面板 (UI) */

  let host = null, root = null, els = {};

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
    .wrap {
      width: 236px; color: #e9ecf5; background: linear-gradient(160deg, rgba(18,19,30,.97), rgba(12,12,20,.98));
      border: 1px solid rgba(120,140,255,.28); border-radius: 14px;
      box-shadow: 0 12px 34px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.06);
      overflow: hidden; backdrop-filter: blur(8px); user-select: none;
    }
    .wrap.min .body { display: none; }
    .head { display:flex; align-items:center; gap:6px; padding:9px 10px; cursor:grab;
      background: linear-gradient(90deg, rgba(88,101,242,.22), rgba(88,101,242,0)); }
    .head:active { cursor:grabbing; }
    .dot { width:7px; height:7px; border-radius:50%; background:#6b7280; box-shadow:0 0 8px currentColor; flex:none; }
    .dot.on { background:#31d158; }
    .title { font-size:12px; font-weight:600; letter-spacing:.2px; flex:1; white-space:nowrap; }
    .mini { border:0; background:transparent; color:#9aa3bd; font-size:14px; line-height:1; cursor:pointer; padding:2px 4px; border-radius:6px; }
    .mini:hover { background:rgba(255,255,255,.08); color:#fff; }
    .body { padding:0 10px 10px; }
    .run {
      width:100%; margin-top:2px; padding:11px 8px; border:0; border-radius:10px; cursor:pointer;
      font-size:14px; font-weight:800; letter-spacing:.6px; color:#fff;
      background: linear-gradient(135deg,#4f6bff,#7a3cff); box-shadow:0 6px 18px rgba(79,107,255,.38);
    }
    .run:hover { filter:brightness(1.08); }
    .run.stop { background: linear-gradient(135deg,#ff5a5a,#b3244f); box-shadow:0 6px 18px rgba(255,90,90,.32); }
    .note { margin:8px 2px 2px; font-size:11px; color:#9aa3bd; min-height:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .stats { display:grid; grid-template-columns:repeat(4,1fr); gap:5px; margin-top:8px; }
    .stat { background:rgba(255,255,255,.045); border:1px solid rgba(255,255,255,.06); border-radius:9px; padding:6px 3px; text-align:center; }
    .stat b { display:block; font-size:14px; font-weight:800; color:#fff; }
    .stat span { font-size:10px; color:#8b93ad; }
    .stat.hot { border-color:rgba(246,200,78,.55); box-shadow:0 0 10px rgba(246,200,78,.25) inset; cursor:pointer; }
    .stat.hot b { color:#f6c84e; }
    .set { margin-top:9px; border-top:1px solid rgba(255,255,255,.07); padding-top:8px; display:grid; gap:6px; }
    .row { display:flex; align-items:center; justify-content:space-between; font-size:11px; color:#b9c0d6; gap:8px; }
    .row input[type=number], .row input[type=text] {
      width:74px; padding:3px 6px; font-size:11px; color:#fff; background:rgba(255,255,255,.06);
      border:1px solid rgba(255,255,255,.12); border-radius:6px; outline:none;
    }
    .row input[type=text] { width:100px; }
    .row input[type=checkbox] { width:14px; height:14px; accent-color:#6f7bff; cursor:pointer; }
    .foot { margin-top:8px; font-size:10px; color:#6b7288; line-height:1.5; }
    .foot kbd { background:rgba(255,255,255,.08); border-radius:4px; padding:0 4px; font-size:10px; }
    .hint { color:#8a6d3b; }
  `;

  function mountPanel() {
    if (host && host.isConnected) return;
    host = document.createElement("div");
    host.id = K.host;
    host.style.cssText =
      "position:fixed!important;z-index:2147483647!important;top:88px!important;right:14px!important;" +
      "left:auto!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;" +
      "display:block!important;visibility:visible!important;opacity:1!important;transform:none!important;";
    if (cfg.pos) {
      host.style.left = cfg.pos.left + "px";
      host.style.top = cfg.pos.top + "px";
      host.style.right = "auto";
    }
    root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;

    const wrap = document.createElement("div");
    wrap.className = "wrap";
    wrap.innerHTML = `
      <div class="head" data-drag="1">
        <i class="dot" data-el="dot"></i>
        <div class="title">一键开卡包</div>
        <button class="mini" data-el="min" title="折叠">–</button>
      </div>
      <div class="body">
        <button class="run" data-el="run">开始开卡</button>
        <div class="note" data-el="note">待机</div>
        <div class="stats">
          <div class="stat"><b data-el="packs">0</b><span>本次包数</span></div>
          <div class="stat"><b data-el="cards">0</b><span>翻牌数</span></div>
          <div class="stat" data-el="chestStat" title="点一下立即领取宝箱"><b data-el="chests">0</b><span>宝箱</span></div>
          <div class="stat"><b data-el="rate">0</b><span>包/分钟</span></div>
        </div>
        <div class="set">
          <label class="row"><span>这次开多少包</span><input type="number" min="0" step="1" data-el="limit" title="0 = 不限"></label>
          <label class="row"><span>节拍 (ms)</span><input type="number" min="120" step="10" data-el="interval"></label>
          <label class="row"><span>自动领宝箱</span><input type="checkbox" data-el="autoChest"></label>
          <label class="row"><span>自动领免费包</span><input type="checkbox" data-el="autoMarket"></label>
          <label class="row"><span>自动关弹窗</span><input type="checkbox" data-el="autoDialog"></label>
          <label class="row"><span>开始时静音</span><input type="checkbox" data-el="mute"></label>
          <label class="row"><span>命名包名字</span><input type="text" maxlength="20" data-el="namePack"></label>
        </div>
        <div class="foot">
          <kbd>Alt</kbd>+<kbd>O</kbd> 开关 · 开包时要保持本标签页在前台<br>
          <span class="hint" data-el="hint"></span>
        </div>
      </div>`;
    root.append(style, wrap);

    els = {
      wrap,
      dot: root.querySelector('[data-el="dot"]'),
      note: root.querySelector('[data-el="note"]'),
      run: root.querySelector('[data-el="run"]'),
      packs: root.querySelector('[data-el="packs"]'),
      cards: root.querySelector('[data-el="cards"]'),
      chests: root.querySelector('[data-el="chests"]'),
      chestStat: root.querySelector('[data-el="chestStat"]'),
      rate: root.querySelector('[data-el="rate"]'),
      limit: root.querySelector('[data-el="limit"]'),
      interval: root.querySelector('[data-el="interval"]'),
      autoChest: root.querySelector('[data-el="autoChest"]'),
      autoMarket: root.querySelector('[data-el="autoMarket"]'),
      autoDialog: root.querySelector('[data-el="autoDialog"]'),
      mute: root.querySelector('[data-el="mute"]'),
      namePack: root.querySelector('[data-el="namePack"]'),
      hint: root.querySelector('[data-el="hint"]')
    };

    els.run.addEventListener("click", () => toggle());
    root.querySelector('[data-el="min"]').addEventListener("click", () => {
      wrap.classList.toggle("min");
    });

    // 宝箱数字可点：不跑循环也能一键把宝箱领掉
    els.chestStat.addEventListener("click", () => {
      if (chestBusy()) S.note = "宝箱正在领取中…";
      else if (chestCount() <= 0) S.note = "现在没有宝箱";
      else if (!claimChestOnce()) S.note = "宝箱暂不可领（等动画/弹窗收尾后再点）";
      paint();
    });

    // 绑定设置
    const bindNum = (el, key, min) => {
      el.value = String(cfg[key]);
      el.addEventListener("change", () => {
        let v = parseInt(el.value, 10);
        if (!Number.isFinite(v) || v < (min ?? 0)) v = min ?? 0;
        cfg[key] = key === "interval" ? Math.max(120, v) : v;
        el.value = String(cfg[key]);
        save();
      });
    };
    bindNum(els.limit, "limit", 0);
    bindNum(els.interval, "interval", 120);
    const bindBool = (el, key) => {
      el.checked = !!cfg[key];
      el.addEventListener("change", () => {
        cfg[key] = el.checked;
        save();
      });
    };
    bindBool(els.autoChest, "autoChest");
    bindBool(els.autoMarket, "autoMarket");
    bindBool(els.autoDialog, "autoDialog");
    bindBool(els.mute, "mute");
    els.namePack.value = cfg.namePack;
    els.namePack.addEventListener("change", () => {
      cfg.namePack = (els.namePack.value || "KABO").slice(0, 20);
      els.namePack.value = cfg.namePack;
      save();
    });

    // 拖动
    const head = root.querySelector('[data-drag="1"]');
    let drag = null;
    head.addEventListener("pointerdown", (e) => {
      if (e.target && e.target.dataset && e.target.dataset.el === "min") return;
      const r = host.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top };
      head.setPointerCapture(e.pointerId);
    });
    head.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const left = Math.max(4, Math.min(innerWidth - 60, drag.left + (e.clientX - drag.x)));
      const top = Math.max(4, Math.min(innerHeight - 40, drag.top + (e.clientY - drag.y)));
      host.style.left = left + "px";
      host.style.top = top + "px";
      host.style.right = "auto";
    });
    head.addEventListener("pointerup", () => {
      if (!drag) return;
      drag = null;
      const r = host.getBoundingClientRect();
      cfg.pos = { left: Math.round(r.left), top: Math.round(r.top) };
      save();
    });

    document.documentElement.appendChild(host);
    paint();
  }

  function paint() {
    if (!els.run) return;
    const pending = chestCount();
    els.run.textContent = S.running ? "停止" : "开始开卡";
    els.run.classList.toggle("stop", S.running);
    els.dot.classList.toggle("on", S.running);
    els.note.textContent = chestBusy()
      ? "领取宝箱中…"
      : S.running && document.hidden
        ? "标签页在后台，动画会暂停"
        : S.note;
    els.packs.textContent = String(S.packs);
    els.cards.textContent = String(S.cards);
    els.chests.textContent = String(S.chests);
    els.chestStat.classList.toggle("hot", pending > 0);
    els.chestStat.title = pending > 0
      ? "待领宝箱 " + pending + " 个 · 点一下立即领取"
      : "点一下立即领取宝箱";
    const mins = S.t0 ? (performance.now() - S.t0) / 60000 : 0;
    els.rate.textContent = mins > 0.02 ? String(Math.round(S.packs / mins)) : "0";
    if (pending > 0) {
      els.hint.textContent = cfg.autoChest && S.running
        ? "待领宝箱 " + pending + " 个"
        : "有 " + pending + " 个宝箱待领（点上方“宝箱”领取）";
    } else {
      els.hint.textContent = hasPack() ? "" : "当前没有卡包";
    }
  }

  function uiTick() {
    observeChests();
    paint();
    pushState();
  }

  /* ------------------------------------------------------------- 持久化 */

  function load() {
    if (!EXT) return;
    try {
      chrome.storage.local.get(K.cfg, (data) => {
        if (chrome.runtime.lastError) return;
        const saved = data && data[K.cfg];
        if (saved && typeof saved === "object") Object.assign(cfg, saved);
        syncInputs();
        paint();
      });
    } catch (_) { /* ignore */ }
  }

  function syncInputs() {
    if (!els.limit) return;
    els.limit.value = String(cfg.limit);
    els.interval.value = String(cfg.interval);
    els.autoChest.checked = !!cfg.autoChest;
    els.autoMarket.checked = !!cfg.autoMarket;
    els.autoDialog.checked = !!cfg.autoDialog;
    els.mute.checked = !!cfg.mute;
    els.namePack.value = cfg.namePack;
  }

  function save() {
    if (!EXT) return;
    try {
      chrome.storage.local.set({ [K.cfg]: cfg });
    } catch (_) { /* ignore */ }
  }

  function pushState() {
    if (!EXT) return;
    try {
      chrome.runtime.sendMessage({ type: "kabo-state", running: S.running, packs: S.packs });
    } catch (_) { /* ignore */ }
  }

  /* --------------------------------------------------------------- 启动 */

  function boot() {
    let tries = 0;
    const ensure = () => {
      try {
        mountPanel();
      } catch (_) { /* 稍后重试 */ }
      if (!(host && host.isConnected) && ++tries < 20) setTimeout(ensure, 500);
    };
    ensure();
    load();
    S.uiTimer = setInterval(uiTick, 400);
    // 排查用：控制台里 __kabo() 可以看当前状态
    try {
      Object.defineProperty(window, "__kabo", {
        value: () => ({
          running: S.running,
          note: S.note,
          screen: screen(),
          hasPack: hasPack(),
          pouchBusy: pouchBusy(),
          swapping: swapping(),
          canAdvance: canAdvance(),
          chests: S.chests,
          chestCount: chestCount(),
          chestBusy: chestBusy(),
          autoChest: cfg.autoChest,
          packs: S.packs,
          cards: S.cards,
          idleIn: Math.max(0, Math.round(S.idleUntil - performance.now()))
        }),
        configurable: true
      });
      // 手动补一刀：__kaboChest() 立刻领宝箱
      Object.defineProperty(window, "__kaboChest", {
        value: () => claimChestOnce(),
        configurable: true
      });
    } catch (_) { /* ignore */ }
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "o" || e.key === "O")) {
          e.preventDefault();
          toggle();
        }
      },
      true
    );
    if (EXT) {
      try {
        chrome.runtime.onMessage.addListener((msg) => {
          if (msg && msg.type === "kabo-toggle") toggle();
        });
      } catch (_) { /* ignore */ }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
