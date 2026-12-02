/* 100bcards 一键开卡包 — 后台脚本
 * 只做两件事：点图标 = 开关（转发给页面），并把运行状态画在图标角标上。 */

const BADGE_ON = { text: "开", color: "#2ea043" };
const BADGE_OFF = { text: "", color: "#555555" };

function paint(tabId, running, packs) {
  if (tabId == null) return;
  const b = running ? BADGE_ON : BADGE_OFF;
  try {
    chrome.action.setBadgeBackgroundColor({ tabId, color: b.color });
    chrome.action.setBadgeText({ tabId, text: running ? String(packs ?? BADGE_ON.text) : BADGE_OFF.text });
  } catch (_) { /* 标签页可能已关闭 */ }
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || tab.id == null) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "kabo-toggle" });
  } catch (_) {
    // 不是目标站点或内容脚本未注入时，给个安静的提醒
    try {
      chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#a33" });
      chrome.action.setBadgeText({ tabId: tab.id, text: "×" });
      setTimeout(() => {
        chrome.action.setBadgeText({ tabId: tab.id, text: "" }).catch(() => {});
      }, 1500);
    } catch (_e) { /* ignore */ }
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "kabo-state") return;
  const tabId = sender?.tab?.id;
  paint(tabId, !!msg.running, msg.packs);
});

chrome.tabs?.onRemoved?.addListener(() => { /* 角标随标签页销毁，无需处理 */ });
