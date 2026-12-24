/*
 * ui.js — 輕量對話框與提示
 * ------------------------------------------------------------------
 * 取代瀏覽器內建的 alert / confirm / prompt。
 *
 * 為什麼要自己做：本 App 支援「加入主畫面」以獨立模式執行，而 iOS 在
 * 獨立模式下對這三個內建對話框的支援一向不可靠（可能直接被忽略，按了
 * 就像沒反應）。改用自繪的浮層才能保證在手機上一定看得到、按得到。
 *
 * 全部回傳 Promise，呼叫端用 await 即可。
 */
(function (global) {
  'use strict';

  const doc = global.document;
  let host = null;

  function ensureHost() {
    if (host && host.isConnected) return host;
    host = doc.createElement('div');
    host.className = 'ui-host';
    doc.body.appendChild(host);
    return host;
  }

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // 同一次觸控已經由 bindTap 處理過，系統事後補送的 click 就要吃掉。它會落在「換上來的」
  // 元素上：對話框才剛打開就被關掉，或卡片收起後點到底下的地圖。必須在最外層攔，
  // 只看同一顆按鈕攔不到。程式自己呼叫的 el.click() 不算（isTrusted 為 false）。
  let lastTouch = 0;
  doc.addEventListener('touchstart', () => { lastTouch = 0; }, { capture: true, passive: true });
  doc.addEventListener('click', (e) => {
    if (e.isTrusted && Date.now() - lastTouch < 700) { e.stopPropagation(); e.preventDefault(); }
  }, true);

  // 面板還在滑的時候用手指按停，Android 照樣送出 touchstart/touchend，手指又沒移動，就會變成
  // 「點了」底下的東西（實測每次都會關掉一個群組）。落指時那一塊還在捲動，就只是要它停下來。
  // 連續捲動好幾次才算還在滑：程式把畫面捲到定位、內容變高變矮，只會有一兩次，之後馬上點要有效。
  let rolled = null, rolledAt = 0, rolls = 0;
  doc.addEventListener('scroll', (e) => {
    const now = Date.now();
    rolls = rolled === e.target && now - rolledAt < 100 ? rolls + 1 : 1;
    rolled = e.target; rolledAt = now;
  }, { capture: true, passive: true });
  const rolling = (el) => rolls > 3 && Date.now() - rolledAt < 100 && rolled.contains(el);

  /**
   * 可靠的「點一下」綁定。
   * iOS（尤其是加入主畫面的獨立模式）對「觸控 → 合成 click」的轉換不可靠，
   * 動態插入的浮層按鈕常常按了沒反應。這裡直接聽 touchend 觸發動作
   * （並 preventDefault 阻止合成 click 造成雙觸發），click 留給滑鼠/鍵盤。
   * 手指有明顯位移（>12px，是在捲動）、或只是把滑動中的面板按停，都不觸發。
   */
  function bindTap(el, fn, when) {
    let sx = 0, sy = 0, movedFar = false, stopping = false;
    el.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      sx = t.clientX; sy = t.clientY; movedFar = false; stopping = rolling(e.target);
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (Math.hypot(t.clientX - sx, t.clientY - sy) > 12) movedFar = true;
    }, { passive: true });
    el.addEventListener('touchend', (e) => {
      if (movedFar) return;
      // when 條件不成立就完全不介入（含不 preventDefault），
      // 例如浮層背景綁定時，別攔掉冒泡上來的按鈕/輸入框事件。
      if (when && !when(e)) return;
      lastTouch = Date.now();
      if (e.cancelable) e.preventDefault();
      if (!stopping) fn(e);
    });
    el.addEventListener('click', (e) => {
      if (when && !when(e)) return;
      fn(e);
    });
  }

  /** 按下換行。注音、倉頡選字時按的 Enter 不算（Safari 選字完才送出，只能用 229 分辨） */
  const isEnter = (e) => e.key === 'Enter' && !e.isComposing && e.keyCode !== 229;

  /**
   * 顯示一個浮層。resolve 由 buttons 的 value 決定，點背景等同取消。
   * @param opts.title   標題
   * @param opts.body    說明文字（可省）
   * @param opts.input   有給就顯示輸入框，值為預設內容
   * @param opts.placeholder 輸入框提示
   * @param opts.buttons [{ label, value, kind, map }]，kind: 'primary'|'danger'|''
   *                     沒給 value 的回傳輸入內容；有 map 就回傳 map(輸入內容)，同一格可以有兩種用途
   * @param opts.cancelValue 點背景/Esc 時回傳的值
   * @param opts.check   (輸入內容) → 錯誤說明；有說明就留在原地顯示，不關閉
   * @param opts.stack   true = 按鈕直排（字比較長時）
   */
  function modal(opts) {
    const h = ensureHost();
    return new Promise((resolve) => {
      const wrap = doc.createElement('div');
      wrap.className = 'ui-modal';
      const hasInput = opts.input !== undefined && opts.input !== null;
      wrap.innerHTML =
        `<div class="ui-card" role="dialog" aria-modal="true">` +
        `<div class="ui-title">${esc(opts.title)}</div>` +
        (opts.body ? `<div class="ui-body">${esc(opts.body)}</div>` : '') +
        (hasInput ? `<input class="ui-input" type="text" value="${esc(opts.input)}" ` +
          `placeholder="${esc(opts.placeholder || '')}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />` +
          `<div class="ui-err"></div>` : '') +
        `<div class="ui-btns${opts.stack ? ' stack' : ''}">` +
        (opts.buttons || []).map((b, i) =>
          `<button data-i="${i}" class="ui-btn ${b.kind || ''}">${esc(b.label)}</button>`).join('') +
        `</div></div>`;
      h.appendChild(wrap);

      const input = wrap.querySelector('.ui-input');
      let settled = false;   // touchend 與殘留的合成 click 都可能到達，只認第一次
      const done = (v) => {
        if (settled) return;
        settled = true;
        doc.removeEventListener('keydown', onKey, true);
        wrap.remove();
        resolve(v);
      };
      const cancel = () => done(opts.cancelValue !== undefined ? opts.cancelValue : null);
      const press = (spec) => {
        if (spec.value !== undefined) { done(spec.value); return; }
        const err = input && opts.check ? opts.check(input.value) : '';
        if (err) { wrap.querySelector('.ui-err').textContent = err; return; }
        done(!input ? true : spec.map ? spec.map(input.value) : input.value);
      };

      wrap.querySelectorAll('.ui-btn').forEach((b) => {
        bindTap(b, () => press(opts.buttons[Number(b.dataset.i)]));
      });
      // 點卡片外面 = 取消。條件限定目標是背景本身，
      // 按鈕/輸入框冒泡上來的事件完全不介入。
      bindTap(wrap, () => cancel(), (e) => e.target === wrap);
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); cancel(); }
        else if (isEnter(e) && input) {
          e.preventDefault();
          press((opts.buttons || []).find((b) => b.kind === 'primary') || {});
        }
      };
      doc.addEventListener('keydown', onKey, true);

      if (input) {
        // iOS 需要在浮層真的顯示後才 focus 得起來
        setTimeout(() => { input.focus(); input.select(); }, 40);
      }
    });
  }

  /** 詢問一段文字，取消回傳 null。opts：{ body, okLabel, check } */
  function ask(title, defaultValue = '', placeholder = '', opts = {}) {
    return modal({
      title, input: defaultValue, placeholder, cancelValue: null, body: opts.body, check: opts.check,
      buttons: [{ label: '取消', value: null }, { label: opts.okLabel || '確定', kind: 'primary' }],
    });
  }

  /** 是/否確認 */
  function confirm(title, body = '', okLabel = '確定', danger = false) {
    return modal({
      title, body, cancelValue: false,
      buttons: [{ label: '取消', value: false },
        { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' }],
    });
  }

  /** 只是告知一件事 */
  function alert(title, body = '') {
    return modal({ title, body, cancelValue: true, buttons: [{ label: '知道了', value: true, kind: 'primary' }] });
  }

  /** 短暫提示，不打斷操作。kind: '' | 'ok' | 'warn' */
  function toast(msg, kind = '', ms = 3200) {
    const h = ensureHost();
    const el = doc.createElement('div');
    el.className = `ui-toast ${kind}`;
    el.textContent = msg;
    h.appendChild(el);
    setTimeout(() => el.classList.add('out'), Math.max(400, ms - 300));
    setTimeout(() => el.remove(), ms);
    return el;
  }

  global.UI = { modal, ask, confirm, alert, toast, bindTap, isEnter, esc };
})(typeof window !== 'undefined' ? window : globalThis);
