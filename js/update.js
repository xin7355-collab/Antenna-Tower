/*
 * update.js — 自動更新
 * ------------------------------------------------------------------
 * iOS「加入主畫面」的 App 平常只是停在背景，再打開時接著跑，不會重新載入
 * 網頁 —— 部署了新版，手機可能好幾天都還在跑舊的（實際發生過：修正上線 5 小時後，
 * 使用者錄影裡仍是舊版）。所以要自己檢查：
 *
 *   部署流程（.github/workflows/deploy-pages.yml）把版本號寫進 index.html
 *   （APP_BUILD）與 version.json；App 每次回到前景就比對兩者，不同就更新。
 *
 * 沒在用羅盤/相機、沒有開對話框、沒在打字時直接更新；正在用就只跳提示列，
 * 由使用者決定何時更新（重新載入後要重新按「羅盤」）。
 * 本機開發沒有經過部署，版本號仍是佔位字串，整個機制不啟動。
 */
(function (global) {
  'use strict';

  const KEY = 'vrmap.updTried';               // 已自動嘗試更新過的版本，避免無限重新載入
  const isStamped = (b) => typeof b === 'string' && /^[0-9a-f]{7,40}$/.test(b);

  /**
   * 該怎麼處理（純函式，方便測試）
   * @returns 'none' 已是最新或無法判斷 / 'auto' 直接更新 / 'ask' 顯示提示列
   */
  function decide(current, latest, busy, tried) {
    if (!isStamped(current) || !isStamped(latest) || current === latest) return 'none';
    return busy || tried === latest ? 'ask' : 'auto';
  }

  const build = global.APP_BUILD;
  let last = 0, bar = null, busyFn = () => false;

  function store(v) { try { global.localStorage.setItem(KEY, v); } catch (_) { /* 無痕模式 */ } }
  function tried() { try { return global.localStorage.getItem(KEY); } catch (_) { return null; } }

  const fetchLatest = () => Elevation.fetchWithin(10000, 'version.json?t=' + Date.now(),
    (r) => (r.ok ? r.json() : null), { cache: 'no-store' });

  /**
   * 換成新版。先把新的首頁抓下來確認，再離開目前這一頁：訊號不穩時直接跳走，
   * 會連現在還能用的這一頁都沒有。（順便把主畫面啟動網址的快取也換新，下次開啟就是新版）
   * @param auto 自動更新：抓的這段時間使用者可能已經開始用了；網路很慢的話，換過去會空白很久。
   *             兩種情況都不要自作主張，改成顯示提示列
   * @returns 換不過去的原因；成功就已經離開這一頁了
   */
  async function apply(latest, auto) {
    const base = location.pathname, t0 = Date.now();
    let html = '';
    try {
      html = await Elevation.fetchWithin(15000, base, (r) => (r.ok ? r.text() : ''), { cache: 'reload' });
    } catch (_) { /* 斷線或太慢 */ }
    if (!html) return '網路不穩，抓不到新版，請稍後再試';
    if (html.indexOf(latest) < 0) return '新版正在上線，請過幾分鐘再試';
    if (auto && (busyFn() || Date.now() - t0 > 3000)) return '先不打斷';
    store(latest);
    location.replace(base + '?u=' + latest);       // 網址帶版本號，才不會又拿到快取裡的舊頁面
    return '';
  }

  function showBar() {
    if (bar) return;
    const d = global.document;
    bar = d.createElement('div');
    bar.className = 'upd-bar';
    bar.innerHTML = '<span>有新版本</span><button type="button">立即更新</button>';
    const btn = bar.querySelector('button');
    // 按下去時重新查一次版本：提示列擺著的這段時間，可能又出了更新的
    const go = async () => { btn.textContent = '更新中…'; await check(true); btn.textContent = '立即更新'; };
    if (global.UI && UI.bindTap) UI.bindTap(btn, go); else btn.onclick = go;
    d.body.appendChild(bar);
  }

  /**
   * @param manual 使用者自己按「檢查更新」：不受間隔限制，並回報結果
   * @param hold   有新版也先不要自動換，只顯示提示列
   */
  async function check(manual, hold) {
    if (!isStamped(build)) { if (manual) UI.toast('本機預覽，沒有版本資訊', '', 2500); return; }
    if (!manual && Date.now() - last < 60e3) return;
    last = Date.now();
    let info = null;
    try { info = await fetchLatest(); } catch (_) { /* 離線 */ }
    if (!info || !isStamped(info.build)) { if (manual) UI.toast('查不到版本資訊，請確認網路後再試', 'warn'); return; }
    if (info.build === build) {
      if (bar) { bar.remove(); bar = null; }
      if (manual) UI.toast('已經是最新版', 'ok', 2500);
      return;
    }
    if (manual) {
      const why = await apply(info.build);
      if (why) UI.toast(why, 'warn', 4500);
      return;
    }
    if (decide(build, info.build, hold || busyFn(), tried()) === 'auto' && !(await apply(info.build, true))) return;
    showBar();
  }

  /** @param opts.busy 回傳 true 表示正在使用中，不要自動重新載入 */
  function init(opts) {
    busyFn = (opts && opts.busy) || busyFn;
    const d = global.document;
    const el = d.getElementById('app-version');
    if (el) el.textContent = isStamped(build) ? `版本 ${build}（${global.APP_BUILD_TIME}）` : '版本 本機預覽';
    const btn = d.getElementById('btn-update');
    if (btn) { if (global.UI && UI.bindTap) UI.bindTap(btn, () => check(true)); else btn.onclick = () => check(true); }

    const q = location.search;
    if (/[?&](u|copy)=/.test(q)) {               // 剛更新完、或剛改用備份（index.html）：網址還原
      try { history.replaceState(null, '', location.pathname); } catch (_) { /* 無妨 */ }
      if (/[?&]u=/.test(q) && !global.APP_COPY && tried() === build && global.UI) UI.toast('✓ 已更新到最新版', 'ok', 3000);
    }
    d.addEventListener('visibilitychange', () => { if (!d.hidden) check(); });
    global.addEventListener('pageshow', (e) => { if (e.persisted) check(); });
    setInterval(() => { if (!d.hidden) check(); }, 30 * 60e3);
    // 剛改用備份，代表訊號太弱或新版開不起來。馬上又去換，只會再空白十幾秒、再跳回備份；
    // 先讓他用，下次回到 App 再自動換
    check(false, !!global.APP_COPY);
  }

  global.Updater = { init, check, decide, isStamped };
})(typeof window !== 'undefined' ? window : globalThis);
