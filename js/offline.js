/*
 * offline.js — 沒有訊號也打得開
 * ------------------------------------------------------------------
 * 站臺都在山上，常常沒有訊號；iPhone 又會把停在背景的 App 清掉，回來時得重新載入，
 * 沒有備份就只剩一片空白。站臺資料、羅盤、AR、算好的山體輪廓其實都不需要網路。
 *
 * 做法：App 順利開起來之後，把「這一版」的檔案在手機裡存一份，連不上網路時由 sw.js
 * 拿出來開。平常仍然走網路，所以不影響更新（js/update.js）。
 *
 * files.json 由部署流程產生，列出每個檔案的 SHA-256。逐一核對、全部到齊才算數：
 * 網站剛好在換版、或被公共 Wi-Fi 的登入頁攔走時，不會存到混雜或錯誤的內容。
 * 本機預覽沒有版本號，整個機制不啟動。
 */
(function (global) {
  'use strict';

  const PREFIX = 'vrmap-copy-';          // 一個版本一份：PREFIX + 版本號（與 sw.js 相同）
  const READY = 'ready';                 // 有這一筆才算完整

  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

  /** 備份的首頁要做記號，頁面才知道自己是備份、去跟 sw.js 要同一份備份裡的檔案（見 index.html） */
  const mark = (html) => html.replace('<head>', '<head><script>window.APP_COPY = 1;</script>');

  const noStore = { cache: 'no-store' };

  async function grab(path, sha) {
    return Elevation.fetchWithin(30000, `${path}?h=${sha.slice(0, 12)}`, async (res) => {
      const buf = await res.arrayBuffer();
      if (!res.ok || hex(await global.crypto.subtle.digest('SHA-256', buf)) !== sha) throw new Error(path + ' 內容不符');
      return new Response(path === 'index.html' ? mark(new TextDecoder().decode(buf)) : buf,
        { headers: { 'Content-Type': res.headers.get('Content-Type') || '' } });
    }, noStore);
  }

  /** 存一份這個版本的備份。存到一半中斷，下次接著存；新的到齊了才刪舊的 */
  async function save(build) {
    const name = PREFIX + build, box = await global.caches.open(name);
    if (!(await box.match(READY))) {
      const list = await Elevation.fetchWithin(10000, 'files.json?t=' + Date.now(), (r) => (r.ok ? r.json() : null), noStore);
      if (!list || list.build !== build) throw new Error('網站正在換版');
      for (const path of Object.keys(list.files)) {
        if (!(await box.match(path))) await box.put(path, await grab(path, list.files[path]));
      }
      await box.put(READY, new Response(build));
      // 只在剛存好時清：用舊備份開著的時候，別把存到一半的新備份刪掉
      for (const k of await global.caches.keys()) {
        if (k.startsWith(PREFIX) && k !== name) await global.caches.delete(k);
      }
    }
  }

  function show(text, cls) {
    const el = global.document.getElementById('app-offline');
    if (el) { el.textContent = text; el.className = cls || ''; }
  }

  let ready = false, saving = false, last = 0;

  async function run() {
    if (ready || saving || Date.now() - last < 30e3) return;
    saving = true; last = Date.now();
    show('正在準備離線備份…');
    try {
      await save(global.APP_BUILD);
      const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
      reg.update().catch(() => { /* 沒網路：下次開啟再檢查 */ });
      ready = true;
      show('✓ 沒有訊號也打得開', 'ok');
    } catch (_) {
      show('離線備份還沒好，有網路時會自動再試', 'warn');
      setTimeout(run, 60e3);
    }
    saving = false;
  }

  /** App 順利開起來之後才呼叫：開不起來的版本不可以存 */
  function init() {
    if (!global.Updater || !Updater.isStamped(global.APP_BUILD)) return;
    if (global.APP_COPY) UI.toast('連不上網路或訊號太弱，先用手機裡存的版本', '', 5000);
    if (!global.caches || !navigator.serviceWorker || !global.crypto || !crypto.subtle) {
      show('這個瀏覽器不支援離線開啟');
      return;
    }
    // 主畫面 App：請系統不要因為空間不足，把站臺資料和備份清掉
    const alone = navigator.standalone || global.matchMedia('(display-mode: standalone)').matches;
    if (alone && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => { /* 不給也無妨 */ });
    setTimeout(run, 8000);           // 等地形、衛星先抓完，也讓「一開啟就自動更新」先走
    global.addEventListener('online', run);
    global.document.addEventListener('visibilitychange', () => { if (!global.document.hidden) run(); });
  }

  global.Offline = { init, save, mark };
})(typeof window !== 'undefined' ? window : globalThis);
