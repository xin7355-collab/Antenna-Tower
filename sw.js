/*
 * sw.js — 沒有訊號時，用手機裡的備份開啟 App（備份由 js/offline.js 存）
 * ------------------------------------------------------------------
 * 只管兩種請求，其餘完全不插手（version.json、地形、衛星…都照常走網路）：
 *   1. 開啟頁面：一律先走網路，所以拿到的永遠是最新版；連不上或等太久，才改用備份。
 *   2. 備份頁面要的檔案（網址帶 ?copy=版本號）：只從同一份備份拿，新舊檔案不會混在一起。
 *
 * 這支程式裝進手機後，每次開啟 App 都會先經過它，寫錯的話 App 會整個打不開。所以：
 *   - 保持簡單，不要改成「先用備份、背景再更新」：備份萬一是壞的，就永遠換不掉。
 *   - 不要啟用 navigation preload：iOS 的主畫面 App 曾因此整頁空白（WebKit bug 236483）。
 *   - 不想用了，要換成會自己解除註冊的內容；只刪掉檔案，手機裡的那份不會消失。
 */
'use strict';

const PREFIX = 'vrmap-copy-';                                    // 與 js/offline.js 相同
const HOME = new URL('./', self.location.href).pathname;

// 內容跟 App 版本無關，新的裝好就直接接手，不必等舊的結束
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('fetch', (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  const copy = url.searchParams.get('copy');
  if (req.mode !== 'navigate') {
    if (copy) e.respondWith(stored(copy, url.pathname).catch(() => fetch(req)));
  } else if (url.pathname === HOME || url.pathname === HOME + 'index.html') {
    if (copy) e.respondWith(newest().catch(() => fetch(req)));   // 頁面載入到一半卡住，指名要備份（見 index.html）
    // 剛查到新版、正要換過去（?u=）：網路是通的，多等一下，免得又開到舊的
    else e.respondWith(openPage(req, url.searchParams.has('u') ? 15000 : 4000));
  }
});

/** 先走網路；失敗、伺服器出錯、或過了 wait 毫秒還沒回應，就用備份。沒有備份時，跟沒有這支程式一樣 */
function openPage(req, wait) {
  let done = false;
  const net = fetch(req).then((r) => {
    if (!r.ok && r.type !== 'opaqueredirect') throw new Error('HTTP ' + r.status);
    done = true;
    return r;
  });
  const copy = new Promise((go) => { net.catch(go); setTimeout(go, wait); })
    .then(() => { if (done) throw new Error('用不到'); return newest(); });
  return Promise.any([net, copy]).catch(() => fetch(req));
}

/** 最新一份完整備份的首頁。存到一半的沒有 ready 這一筆，不可以用 */
async function newest() {
  for (const name of (await caches.keys()).reverse()) {
    if (!name.startsWith(PREFIX)) continue;
    const c = await caches.open(name);
    const page = (await c.match('ready')) && (await c.match('index.html'));
    if (page) return page;
  }
  throw new Error('沒有備份');
}

async function stored(build, path) {
  const hit = (await caches.has(PREFIX + build)) && (await (await caches.open(PREFIX + build)).match(path));
  if (!hit) throw new Error('備份裡沒有 ' + path);
  return hit;
}
