/*
 * ar.js — AR / VR 全景視角
 * ------------------------------------------------------------------
 * 重現照片中的「抬頭看山」概念：把每個站臺/山峰依「方位角、仰角」
 * 疊在地平線上，顯示名稱、海拔、直線距離，並對選定目標畫一條
 * 藍色瞄準線（含遮蔽狀態）。
 *
 * 方向來源：
 *   - 手機（HTTPS）：DeviceOrientation，由 attitude.js 換算成方位/仰角/傾斜
 *   - 桌機：滑鼠/觸控左右拖曳改變視向（heading），上下拖曳改變俯仰
 * 相機背景（選用）：getUserMedia，若不可用則以漸層天空取代。
 */
(function (global) {
  'use strict';

  const Geo = global.Geo;
  const HFOV_DEFAULT = 70;    // 沒開相機時的水平視野角預設值 (deg)；實際值在 this.hfov
  const FOV_MIN = 20, FOV_MAX = 120;
  // 手機主鏡頭在影像「長邊」方向的視角。等效焦距 24–26 mm 的主鏡頭約 67–72°。
  // 開相機時的畫面視角由它與串流尺寸、視窗尺寸推算（見 camDisplayHfov），
  // 雙指縮放校正改的就是這個值，所以換方向、進出全螢幕都還是對得準。
  const CAM_FOV_DEFAULT = 68;
  // AR 疊加畫面「顯示」用的等效地球半徑：可見光 ≈1.13，與山稜線一致。
  // 無線電分析（遮蔽/連結預算）仍用設定裡的 4/3，兩者差異 <0.2°。
  const K_DISPLAY = (global.Elevation && global.Elevation.K_OPTICAL) || 1.13;
  // 可抬頭/低頭的範圍。上限必須到 90°（天頂）——星座常在 60° 以上
  // （獵戶座可到 70 幾度），上限訂在 60° 的話手機根本轉不過去。
  const PITCH_MAX = 90, PITCH_MIN = -60;
  const RING = 12;            // 瞄準圈半徑（含線寬、留白），選中的標籤要往上讓這麼多
  const clampPitch = (p) => Math.max(PITCH_MIN, Math.min(PITCH_MAX, p));

  /**
   * 估算一段文字畫出來的寬度（px）。用來判斷 AR 標籤會不會互相疊到。
   * 中日韓字元約一個字高，其餘（英數、符號、空白）約半個字高。
   */
  function textWidth(text, fontPx) {
    let w = 0;
    for (const ch of String(text || '')) {
      w += /[ᄀ-ᇿ⺀-鿿가-힯豈-﫿︰-﹏＀-｠]/.test(ch)
        ? fontPx : fontPx * 0.55;
    }
    return w;
  }

  /** 名稱、備註可能是別人檔案裡的，寫進 HTML 前一律跳脫 */
  const esc = (s) => (global.UI && UI.esc ? UI.esc(s) : String(s == null ? '' : s));

  /** 角度取一位小數；把 -0.04 之類的寫成 0.0 而不是 -0.0 */
  const deg1 = (v) => (Math.round(v * 10) / 10 + 0).toFixed(1);

  /** 提示訊息。有 ui.js 就用浮動提示，沒有才退回 alert。 */
  function notify(msg, kind, ms) {
    if (global.UI && global.UI.toast) global.UI.toast(msg, kind, ms);
    else alert(msg);
  }

  /**
   * 稜線顏色：依距離由近到遠，暖褐 → 藍灰。
   * 這是空氣透視（遠處偏藍偏淡）的簡化版，用來分辨前後山稜。
   */
  function ridgeColor(distM) {
    const near = [0xb8, 0x8a, 0x5c];   // 近：暖褐
    const far = [0x8f, 0xb4, 0xd8];    // 遠：淡藍
    let t = Math.max(0, Math.min(1, ((distM || 0) / 1000 - 15) / 65)); // 15km→80km
    t = Math.round(t * 12) / 12;       // 分 13 階：同色的相鄰線段可併成一條折線
    const c = near.map((n, i) => Math.round(n + (far[i] - n) * t));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  }

  /**
   * 針孔相機投影：方位/仰角 → 螢幕座標，與手機相機的成像方式相同。
   *
   * 舊版把角度「線性」對應到像素：畫面中央被拉開、邊緣被壓縮，垂直方向
   * 還另外誇大，開相機對照實景時，離中心越遠的山偏得越多。透視投影下
   * 水平與垂直同一個比例尺，地平線是一條直線，與相機畫面一致。
   *
   * roll 是手機左右歪的角度（正 = 順時針）。相機畫面會跟著歪，疊加也要
   * 跟著轉，不然歪 5° 時畫面邊緣的山就對不上了。
   *
   * @returns proj(az, alt) → {x, y, front}；front=false 表示在背後看不到。
   *          另附 proj.f（焦距 px）、proj.horizonY（roll = 0 時的地平線）、proj.vfov。
   */
  function makeProjection(heading, pitch, hfov, W, H, roll) {
    const rad = Math.PI / 180;
    const h = heading * rad, p = pitch * rad;
    const sh = Math.sin(h), ch = Math.cos(h), sp = Math.sin(p), cp = Math.cos(p);
    const f = (W / 2) / Math.tan((hfov * rad) / 2);
    // 相機三軸（以 東、北、上 表示）：F 正前方、R 右方、U 畫面上方
    const Fx = cp * sh, Fy = cp * ch, Fz = sp;
    const cr = Math.cos((roll || 0) * rad), sr = Math.sin((roll || 0) * rad);
    const Rx = ch * cr + sh * sp * sr, Ry = -sh * cr + ch * sp * sr, Rz = -cp * sr;
    const Ux = -sh * sp * cr + ch * sr, Uy = -ch * sp * cr - sh * sr, Uz = cp * cr;
    const proj = (az, alt) => {
      const a = az * rad, e = alt * rad, ce = Math.cos(e);
      const vx = ce * Math.sin(a), vy = ce * Math.cos(a), vz = Math.sin(e);
      const zc = vx * Fx + vy * Fy + vz * Fz;           // 沿視線方向的深度
      if (zc < 0.02) return { x: NaN, y: NaN, front: false };
      return {
        x: W / 2 + (f * (vx * Rx + vy * Ry + vz * Rz)) / zc,
        y: H / 2 - (f * (vx * Ux + vy * Uy + vz * Uz)) / zc,
        front: true,
      };
    };
    proj.f = f;
    proj.horizonY = H / 2 + f * Math.tan(Math.max(-89, Math.min(89, pitch)) * rad);
    proj.vfov = (2 * Math.atan(H / 2 / f)) / rad;
    return proj;
  }

  /**
   * 相機畫面在 AR 視窗裡實際呈現的水平視角 (deg)。
   * 影像用 object-fit: cover 鋪滿視窗：等比放大到蓋滿、多的裁掉。
   * 直拿手機時，串流是直的（例如 480×640），視窗也是直的，
   * 主鏡頭 68° 的長邊對應到畫面高度，水平只剩約 40°。
   *
   * @param vw,vh   串流解析度
   * @param W,H     AR 視窗大小 (CSS px)
   * @param longFov 鏡頭在串流長邊方向的視角 (deg)
   */
  function camDisplayHfov(vw, vh, W, H, longFov) {
    const s = Math.max(W / vw, H / vh);                                   // cover 縮放倍率
    const f = ((Math.max(vw, vh) / 2) / Math.tan((longFov * Math.PI) / 360)) * s; // 焦距 (CSS px)
    return (2 * Math.atan(W / 2 / f) * 180) / Math.PI;
  }

  /** camDisplayHfov 的反推：畫面視角被校正成 hfov 時，鏡頭長邊視角是多少 */
  function camLongFov(vw, vh, W, H, hfov) {
    const s = Math.max(W / vw, H / vh);
    const f = (W / 2) / Math.tan((hfov * Math.PI) / 360);
    return (2 * Math.atan(((Math.max(vw, vh) / 2) * s) / f) * 180) / Math.PI;
  }

  class ARView {
    constructor(rootId, handlers = {}) {
      this.h = handlers;
      this.root = document.getElementById(rootId);
      this.heading = 315;  // 初始朝西北
      this.pitch = 6;      // 略微抬頭
      this.roll = 0;       // 手機左右歪的角度（只有開羅盤時不為 0）
      this.tracker = global.Attitude ? new Attitude.Tracker() : null;
      this.baseHfov = HFOV_DEFAULT;  // 沒開相機時的視野（設定裡的「視野」）
      this.hfov = HFOV_DEFAULT;      // 目前實際使用的視野；開相機時由鏡頭推算
      this.vfov = HFOV_DEFAULT;      // 由 hfov 與畫面長寬比推得，每次重繪更新
      this._pinch = null;  // 雙指縮放校正視野中
      this.state = null;
      this.usingSensor = false;
      this._paintPending = false;  // rAF 節流用
      this._skyCache = null;       // 天文計算快取（見 _skyData）
      this._camBusy = false;       // 相機開關進行中，擋掉重複點擊
      // 用手指操作的裝置才有羅盤可開；桌機不提示
      this.touch = !!(global.matchMedia && matchMedia('(pointer: coarse)').matches);
      this._build();
    }

    _build() {
      this.root.innerHTML = `
        <video class="ar-cam" playsinline autoplay muted style="display:none"></video>
        <div class="ar-sky"></div>
        <div class="ar-horizon"></div>
        <svg class="ar-ecliptic" preserveAspectRatio="none"></svg>
        <svg class="ar-constel" preserveAspectRatio="none"></svg>
        <svg class="ar-skyline" preserveAspectRatio="none"></svg>
        <div class="ar-compass"></div>
        <div class="ar-labels"></div>
        <svg class="ar-aim" preserveAspectRatio="none"></svg>
        <div class="ar-crosshair">+</div>
        <div class="ar-aimhud" style="display:none"><div class="hud-text"></div>
          <button class="hud-fix" style="display:none">我不在這裡，用 GPS 定位</button></div>
        <div class="ar-dir" style="display:none"></div>
        <div class="ar-readout"></div>
        <div class="ar-controls">
          <button data-act="sensor" title="使用手機羅盤">🧭 羅盤</button>
          <button data-act="camera" title="開啟相機背景">📷 相機</button>
          <button data-act="full" title="全螢幕">⛶ 全螢幕</button>
          <span class="ar-hint">拖曳轉視角・點山對準</span>
        </div>`;
      this.$sky = this.root.querySelector('.ar-sky');
      this.$horizon = this.root.querySelector('.ar-horizon');
      this.$controls = this.root.querySelector('.ar-controls');
      this.$labels = this.root.querySelector('.ar-labels');
      this.$compass = this.root.querySelector('.ar-compass');
      this.$ecliptic = this.root.querySelector('.ar-ecliptic');
      this.$skyline = this.root.querySelector('.ar-skyline');
      this.$constel = this.root.querySelector('.ar-constel');
      this.$aim = this.root.querySelector('.ar-aim');
      this.$readout = this.root.querySelector('.ar-readout');
      this.$aimhud = this.root.querySelector('.ar-aimhud');
      this.$hudText = this.root.querySelector('.hud-text');
      this.$fix = this.root.querySelector('.hud-fix');
      this.$dir = this.root.querySelector('.ar-dir');
      this.$cam = this.root.querySelector('.ar-cam');

      // 桌機拖曳 + 點擊對準
      // 控制列的按鈕也在 root 裡，若讓它們啟動拖曳，手指稍微移動就會被判成
      // 轉視角而吃掉點擊 —— 這正是「按相機/羅盤有時沒反應」的原因。
      const isUI = (e) => !!(e.target && e.target.closest && e.target.closest('.ar-controls, .hud-fix'));
      let drag = null, moved = 0;
      const down = (x, y) => { drag = { x, y, h: this.heading, p: this.pitch }; moved = 0; };
      const move = (x, y) => {
        if (!drag) return;
        moved = Math.max(moved, Math.hypot(x - drag.x, y - drag.y));
        if (this.usingSensor) return;
        // 以畫面中央的比例尺換算（透視投影下每度像素數 = 焦距），
        // 手指拖多少、中央的景物就跟著移多少
        const f = (this.root.clientWidth / 2) / Math.tan((this.hfov * Math.PI) / 360);
        const k = 180 / Math.PI / f;
        this.heading = (drag.h - (x - drag.x) * k + 360) % 360;
        this.pitch = clampPitch(drag.p + (y - drag.y) * k);
        this._paint();
      };
      const up = (x, y) => {
        if (drag && moved < 8 && x != null) this._tap(x, y); // 幾乎沒移動 = 點擊
        drag = null;
      };
      this.root.addEventListener('mousedown', (e) => { if (isUI(e)) return; down(e.clientX, e.clientY); });
      window.addEventListener('mousemove', (e) => move(e.clientX, e.clientY));
      window.addEventListener('mouseup', (e) => up(e.clientX, e.clientY));
      const pinchDist = (e) => Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY);
      this.root.addEventListener('touchstart', (e) => {
        if (isUI(e)) return;
        if (e.touches.length >= 2) {
          // 第二指按下 → 進入視野校正，取消單指拖曳
          drag = null;
          this._pinch = { d0: pinchDist(e), fov0: this.hfov };
          return;
        }
        const t = e.touches[0]; down(t.clientX, t.clientY);
      }, { passive: true });
      this.root.addEventListener('touchmove', (e) => {
        if (this._pinch && e.touches.length >= 2) {
          // 兩指拉開 = 放大（視野變窄）；捏合 = 縮小（視野變寬）。
          // 開相機時用這個把標籤位置校正到與實景對齊。
          const scale = this._pinch.d0 / pinchDist(e);
          this.setFov(this._pinch.fov0 * scale);
          this._showFovBadge();
          return;
        }
        if (!drag) return;
        const t = e.touches[0]; move(t.clientX, t.clientY);
      }, { passive: true });
      this.root.addEventListener('touchcancel', () => { drag = null; this._pinch = null; });
      this.root.addEventListener('touchend', (e) => {
        if (this._pinch) {
          if (e.touches.length < 2) {
            this._pinch = null;
            this._commitFov();   // 讓 app 存檔
          }
          return;
        }
        if (!drag) return;
        const t = e.changedTouches[0]; up(t.clientX, t.clientY);
      });

      // 控制列按鈕用 touchend 直接觸發（UI.bindTap），不能只靠 click ——
      // iOS 獨立模式的合成 click 不可靠，會變成「按了沒反應」。
      const bindBtn = (el, fn) => {
        if (global.UI && UI.bindTap) UI.bindTap(el, fn);
        else el.onclick = fn;
      };
      // 開著羅盤時 HUD 的文字每一格都重寫，所以這顆按鈕放在文字外面，不然按到一半就被換掉了
      bindBtn(this.$fix, (e) => { if (this.h.onRelocate) this.h.onRelocate(e); });
      this.$sensorBtn = this.root.querySelector('[data-act="sensor"]');
      bindBtn(this.$sensorBtn, () => {
        if (this.usingSensor) this.disableSensor(); else this.enableSensor();
      });
      this.$camBtn = this.root.querySelector('[data-act="camera"]');
      bindBtn(this.$camBtn, () => this.toggleCamera());
      this.$fullBtn = this.root.querySelector('[data-act="full"]');
      bindBtn(this.$fullBtn, () => this.toggleFullscreen());
      document.addEventListener('fullscreenchange', () => {
        this._syncControlState();
        setTimeout(() => this._paint(), 100);
      });
      // 偽全螢幕沒有原生的 Esc 行為，自己補一個
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this.root.classList.contains('ar-pseudo-full')) this._setPseudoFull(false);
      });
      // 尺寸/方向改變時重繪，避免殘留壞掉的版面。開相機時視窗長寬比
      // 變了，cover 裁切也跟著變，畫面視角要重算。
      const relayout = () => { if (this.camOn) this._applyCamFov(); this._paint(); };
      window.addEventListener('resize', relayout);
      window.addEventListener('orientationchange', () => { setTimeout(relayout, 250); });
      // 串流尺寸要等 metadata 才知道；轉向時串流也可能換成橫的
      this.$cam.addEventListener('loadedmetadata', () => { this._applyCamFov(); this._paint(); });
      this.$cam.addEventListener('resize', () => { this._applyCamFov(); this._paint(); });
      document.addEventListener('visibilitychange', () => { if (!document.hidden) this._resume(); });
    }

    /** 從背景回到 App：相機常停在最後一格，或已經被系統關掉；螢幕恆亮也要重新申請 */
    async _resume() {
      this._keepAwake();
      if (!this.camOn || this._camBusy) return;
      const s = this.$cam.srcObject, tr = s && s.getVideoTracks && s.getVideoTracks()[0];
      if (!tr || tr.readyState === 'ended') { this._stopCamera(); await this.toggleCamera(); return; }
      try { await this.$cam.play(); } catch (_) { /* 本來就在播 */ }
    }

    /** 羅盤或相機開著時別讓螢幕自動變暗、上鎖；裝置不支援或不准就算了 */
    async _keepAwake() {
      if (this._wakeBusy || !navigator.wakeLock) return;
      const want = () => (this.usingSensor || this.camOn) && !document.hidden;
      const on = want(), held = !!this._wake && !this._wake.released;
      if (on === held) return;
      this._wakeBusy = true;
      try {
        if (held) { await this._wake.release(); this._wake = null; }
        else this._wake = await navigator.wakeLock.request('screen');
      } catch (_) { this._wake = null; }
      this._wakeBusy = false;
      if (want() !== on) this._keepAwake();      // 等待期間又被開或關了
    }

    /** 供外部（切回 AR 分頁時）重新繪製 */
    repaint() { this._paint(); }

    /** 設定目前的水平視野角（雙指縮放用）；垂直視野由畫面長寬比決定 */
    setFov(deg) {
      const v = Math.max(FOV_MIN, Math.min(FOV_MAX, Number(deg) || HFOV_DEFAULT));
      if (!this.camOn) this.baseHfov = v;
      if (v === this.hfov) return;
      this.hfov = v;
      this._paint();
    }

    /** 設定「沒開相機時」的視野（設定面板的數值）；開著相機時先記著 */
    setBaseFov(deg) {
      this.baseHfov = Math.max(FOV_MIN, Math.min(FOV_MAX, Number(deg) || HFOV_DEFAULT));
      if (!this.camOn) { this.hfov = this.baseHfov; this._paint(); }
    }

    /** 鏡頭長邊視角（設定值，可被雙指縮放校正） */
    _camLongFov() {
      const v = this.state && this.state.settings && Number(this.state.settings.camFov);
      return v > 10 && v < 170 ? v : CAM_FOV_DEFAULT;
    }

    /** 串流與視窗尺寸都已知時，回傳 {vw, vh, W, H}；否則 null */
    _camGeom() {
      const vw = this.$cam.videoWidth, vh = this.$cam.videoHeight;
      const W = this.root.clientWidth, H = this.root.clientHeight;
      return vw && vh && W && H ? { vw, vh, W, H } : null;
    }

    /**
     * 開相機時，把 AR 視野設成「相機畫面實際的視角」，標籤與山稜線
     * 才會疊在實景上。沒有這一步，預設 70° 會比真實畫面（直拿約 40°）
     * 寬將近一倍：偏離中心的山，標籤會往中間縮，對不上。
     */
    _applyCamFov() {
      if (!this.camOn) return;
      const g = this._camGeom();
      if (!g) return;
      this.hfov = Math.max(FOV_MIN, Math.min(FOV_MAX,
        camDisplayHfov(g.vw, g.vh, g.W, g.H, this._camLongFov())));
    }

    /** 雙指縮放結束：開相機時存成鏡頭視角，否則存成一般視野 */
    _commitFov() {
      const g = this.camOn && this._camGeom();
      if (g) {
        const L = camLongFov(g.vw, g.vh, g.W, g.H, this.hfov);
        if (this.h.onCamFov) this.h.onCamFov(L);
      } else if (this.h.onFov) {
        this.h.onFov(this.hfov);
      }
    }

    /** 外部改了鏡頭視角設定後呼叫 */
    refreshCamFov() { this._applyCamFov(); this._paint(); }

    /** 雙指縮放時短暫顯示目前視野角 */
    _showFovBadge() {
      if (!this.$fovBadge) {
        this.$fovBadge = document.createElement('div');
        this.$fovBadge.className = 'ar-fov-badge';
        this.root.appendChild(this.$fovBadge);
      }
      const g = this.camOn && this._camGeom();
      this.$fovBadge.textContent = g
        ? `相機視野 ${Math.round(this.hfov)}°（鏡頭 ${Math.round(camLongFov(g.vw, g.vh, g.W, g.H, this.hfov))}°）`
        : `視野 ${Math.round(this.hfov)}°`;
      this.$fovBadge.style.display = 'block';
      clearTimeout(this._fovBadgeTimer);
      this._fovBadgeTimer = setTimeout(() => { this.$fovBadge.style.display = 'none'; }, 1200);
    }

    /**
     * 重繪排程：把同一個 animation frame 內的多次要求合併成一次。
     * 羅盤事件約 60Hz，若每次都直接重繪，手機上會因為來不及畫而看起來卡住。
     */
    _paint() {
      if (this._paintPending) return;
      this._paintPending = true;
      const run = () => { this._paintPending = false; this._paintNow(); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 16);
    }

    /**
     * 天文計算快取。太陽/月亮/行星/星星的位置變化很慢，沒必要每一幀重算
     * （一次要跑 5 顆行星的 Kepler 迭代 + 50 幾顆星的座標轉換）。
     * 「現在」模式下每 20 秒換一次快取鍵，與 app.js 的天空更新節奏一致。
     */
    _skyData(st, me) {
      const timeKey = st.settings.skyTime || Math.floor(Date.now() / 20000);
      const key = [timeKey, me.lat.toFixed(3), me.lng.toFixed(3),
        st.settings.starMag, !!st.settings.showConstellations].join('|');
      if (this._skyCache && this._skyCache.key === key) return this._skyCache.val;
      const date = st.settings.skyTime ? new Date(st.settings.skyTime) : new Date();
      const val = {
        objs: Sky.skyObjects(date, me.lat, me.lng, {
          maxMag: st.settings.starMag != null ? st.settings.starMag : 2.2,
          constellations: !!st.settings.showConstellations,
        }),
        ecliptic: Sky.eclipticPath(date, me.lat, me.lng, 1),
        cons: st.settings.showConstellations ? Sky.constellationLines(date, me.lat, me.lng) : [],
      };
      this._skyCache = { key, val };
      return val;
    }

    /**
     * 全螢幕。iPhone Safari 沒有「元素」全螢幕 API（只有 video 能全螢幕），
     * 原本的寫法會被 `|| function(){}` 靜靜吞掉，按了完全沒反應。
     * 這裡在沒有原生 API（或呼叫被拒）時退回 CSS 偽全螢幕。
     */
    toggleFullscreen() {
      const el = this.root;
      const inNative = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (inNative) {
        (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
        return;
      }
      if (el.classList.contains('ar-pseudo-full')) { this._setPseudoFull(false); return; }

      // 獨立模式（加入主畫面）或明確不支援全螢幕的平台：直接走偽全螢幕。
      // iPhone 上 fullscreenEnabled 為 false，即使 API「存在」也不會動作。
      const standalone = navigator.standalone === true ||
        (global.matchMedia && matchMedia('(display-mode: standalone)').matches);
      const req = el.requestFullscreen || el.webkitRequestFullscreen;
      if (!req || standalone ||
          document.fullscreenEnabled === false || document.webkitFullscreenEnabled === false) {
        this._setPseudoFull(true);
        return;
      }
      let fell = false;
      const fallback = () => { if (!fell) { fell = true; this._setPseudoFull(true); } };
      try {
        const r = req.call(el);
        if (r && typeof r.catch === 'function') r.catch(fallback);
      } catch (_) { fallback(); return; }
      // 有些平台的 API 存在、呼叫也不報錯，但就是什麼都不發生（iPhone 對非
      // video 元素就是如此）。呼叫後驗證真的進了全螢幕，沒有就走偽全螢幕。
      setTimeout(() => {
        if (!document.fullscreenElement && !document.webkitFullscreenElement) fallback();
      }, 350);
    }

    _setPseudoFull(on) {
      this.root.classList.toggle('ar-pseudo-full', on);
      document.body.classList.toggle('ar-full-active', on);
      this._syncControlState();
      // 尺寸整個變了，等版面套用後再重繪
      setTimeout(() => this._paint(), 60);
    }

    /** 目前是否在全螢幕（原生或偽全螢幕皆算） */
    get isFullscreen() {
      return !!(document.fullscreenElement || document.webkitFullscreenElement ||
        this.root.classList.contains('ar-pseudo-full'));
    }

    async enableSensor() {
      // 已開啟（或正在等使用者按「允許」）就別重複註冊，否則每次事件都做兩份工
      if (this.usingSensor || this._sensorBusy) return;
      this._sensorBusy = true;
      try {
        if (typeof DeviceOrientationEvent !== 'undefined' &&
            typeof DeviceOrientationEvent.requestPermission === 'function') {
          const p = await DeviceOrientationEvent.requestPermission();
          if (p !== 'granted') {
            const msg = '沒有取得「動作與方向」的權限。請把本 App 完全關閉（從多工畫面往上滑掉）再打開，' +
              '按「羅盤」後在跳出的詢問選「允許」。';
            if (global.UI && UI.alert) UI.alert('無法開啟羅盤', msg); else notify(msg, 'warn', 6000);
            return;
          }
        }
        // 兩種事件都要聽（iOS 只有 deviceorientation + webkitCompassHeading，
        // Android 多半是 deviceorientationabsolute），但只採用其中一種來源：
        // 絕對方位一旦到過就不再理會相對方位，否則兩邊互相覆蓋會左右跳動。
        // 只有在絕對方位「真的算得出方位角」時才切換到它。有些裝置會送出
        // alpha 為 null 的空事件，若無條件認定它可用，相對方位會被永久擋掉
        // ——羅盤就會完全不動。
        this._absSeen = false;
        this._gotOrient = false;
        this._accWarned = false;
        this.tracker.reset();
        this._onAbs = (e) => { if (this._onOrient(e, true)) this._absSeen = true; };
        this._onRel = (e) => { if (!this._absSeen) this._onOrient(e, false); };
        window.addEventListener('deviceorientationabsolute', this._onAbs, true);
        window.addEventListener('deviceorientation', this._onRel, true);
        this.usingSensor = true;
        // 開了卻收不到資料（桌機、感測器被系統關閉）：自動關掉並說明，
        // 不然畫面卡住不動、又因為「羅盤開著」而不能拖曳
        clearTimeout(this._sensorTimer);
        this._sensorTimer = setTimeout(() => {
          if (!this.usingSensor || this._gotOrient) return;
          this.disableSensor();
          notify('收不到方向感測器的資料，已改回拖曳操作', 'warn', 5000);
        }, 2500);
      } catch (err) { notify('此裝置不支援方向感測器', 'warn'); }
      finally {
        // 狀態要在「使用者回應權限詢問之後」才更新。以前是按下後 50ms 就更新，
        // 那時還在等人按「允許」，按鈕永遠不會亮，再按一次反而把羅盤關掉。
        this._sensorBusy = false;
        this._syncControlState();
        this._paint();
      }
    }

    /** 關閉羅盤，回到拖曳操作 */
    disableSensor() {
      if (!this.usingSensor) return;
      clearTimeout(this._sensorTimer);
      window.removeEventListener('deviceorientationabsolute', this._onAbs, true);
      window.removeEventListener('deviceorientation', this._onRel, true);
      this.usingSensor = false;
      this.roll = 0;
      this.pitch = clampPitch(this.pitch);
      this._syncControlState();
      if (this.h.onSensorOff) this.h.onSensorOff();
      this._paint();
    }

    /** 畫面相對於手機自然方向轉了幾度（直拿 0，橫拿 ±90） */
    _screenAngle() {
      if (typeof window.orientation === 'number') return window.orientation;
      const so = window.screen && window.screen.orientation;
      return so && typeof so.angle === 'number' ? so.angle : 0;
    }

    /** @returns {boolean} 這個事件是否真的提供了可用的方位角 */
    _onOrient(e, absolute) {
      const s = this.state && this.state.settings;
      const a = this.tracker.update(e, {
        now: typeof performance !== 'undefined' ? performance.now() : Date.now(),
        screenAngle: this._screenAngle(),
        // 感測器給的是「磁北」，AR 的目標方位都是「真北」。台灣磁偏角約 -4.5°
        //（西偏），不修正等於每個目標固定偏 4~5°。
        declination: s && isFinite(s.declination) ? Number(s.declination) : -4.5,
        absolute,
        heading: this.heading,
      });
      if (!a) return false;
      const first = !this._gotOrient;
      this._gotOrient = true;
      this._relative = a.relative;
      // 開羅盤時不夾仰角：畫面要如實反映手機朝向，夾住反而會跟實景脫節
      this.heading = a.heading;
      this.pitch = a.pitch;
      this.roll = a.roll;
      if (this.tracker.poor && !this._accWarned) {
        this._accWarned = true;
        notify('🧭 羅盤受到干擾，方位可能偏很多。請遠離鐵門、車輛、磁吸手機殼，拿著手機在空中畫 8 字。', 'warn', 7000);
      }
      this._paint();
      // 地圖的方向跟隨：手機平放時要看「畫面上方」指向哪，不是鏡頭朝哪
      if (a.calibrated && this.h.onHeading) this.h.onHeading(a.mapHeading);
      if (first && this.h.onSensorOn) this.h.onSensorOn();
      return a.calibrated;
    }

    /** 關閉相機並復原背景。開啟失敗時也走這裡收尾，避免卡在半開狀態。 */
    _stopCamera() {
      this.$cam.style.display = 'none';
      this.root.classList.remove('ar-cam-on');
      const s = this.$cam.srcObject;
      if (s && s.getTracks) s.getTracks().forEach((t) => t.stop());
      this.$cam.srcObject = null;
      this.camOn = false;
      this.hfov = this.baseHfov;      // 回到沒開相機時的視野
      this._syncControlState();
      this._paint();
    }

    async toggleCamera() {
      // 開關進行中就忽略，連點兩下會同時要到兩個串流、其中一個漏掉不會關
      if (this._camBusy) return;
      if (this.camOn) { this._stopCamera(); return; }
      this._camBusy = true;
      const standalone = navigator.standalone === true ||
        (global.matchMedia && matchMedia('(display-mode: standalone)').matches);
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          // 舊版 iOS 的「加入主畫面」獨立模式沒有 getUserMedia，
          // 這不是本 App 能繞過的 —— 給準確的替代路徑而不是泛泛的錯誤。
          throw new Error(standalone
            ? '此 iOS 版本在「加入主畫面」模式下不提供相機。請改用 Safari 直接開啟本網頁（相機在 Safari 中可用），或更新 iOS 後再試。'
            : '此瀏覽器不支援相機（請用 Safari/Chrome 並以 https 開啟）');
        }
        // 優先用後鏡頭；不支援時退回任一相機
        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' } }, audio: false,
          });
        } catch (_) {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
        // iOS 需要這些屬性才能行內自動播放
        this.$cam.setAttribute('playsinline', '');
        this.$cam.setAttribute('webkit-playsinline', '');
        this.$cam.muted = true;
        this.$cam.srcObject = stream;
        this.$cam.style.display = 'block';
        this.root.classList.add('ar-cam-on'); // 隱藏天空/地面漸層讓鏡頭透出
        this.camOn = true;
        try { await this.$cam.play(); } catch (_) { /* 部分瀏覽器 autoplay 屬性已接手 */ }
        this._applyCamFov();   // metadata 已到就馬上套用；還沒到的話 loadedmetadata 會再套一次
        this._syncControlState();
        this._paint();
      } catch (err) {
        this._stopCamera();   // 收乾淨，下次再按才不會以為已經開著
        const msg = (err && err.name === 'NotAllowedError')
          ? (standalone
              ? '相機權限被拒。iOS 的獨立模式每次啟動都會重新詢問相機權限——請再按一次「相機」並在跳出的詢問選「允許」；若沒有跳出詢問，請到 設定 → 隱私權與安全性 → 相機 檢查。'
              : '相機權限被拒。請在瀏覽器網址列的權限設定允許「相機」後再試。')
          : (err && (err.name === 'NotReadableError' || err.name === 'AbortError'))
            ? '相機被其它 App 佔用（或系統暫時鎖住）。請關掉其它使用相機的程式再試。'
            : (location.protocol !== 'https:'
                ? '相機需要 HTTPS。請用 https 的網址開啟。'
                : '無法開啟相機：' + (err && err.message ? err.message : err));
        // 用會停留的浮層說明原因——3 秒就消失的提示常常沒被看到，
        // 使用者只會留下「按了沒反應」的印象。
        if (global.UI && UI.alert) UI.alert('無法開啟相機', msg);
        else notify(msg, 'warn', 6000);
      } finally {
        this._camBusy = false;
      }
    }

    /** 讓控制列按鈕反映目前狀態（開著的用實心底色標示） */
    _syncControlState() {
      this._keepAwake();
      if (this.$sensorBtn) {
        this.$sensorBtn.classList.toggle('on', !!this.usingSensor);
        this.$sensorBtn.textContent = this.usingSensor ? '🧭 羅盤開' : '🧭 羅盤';
      }
      if (this.$camBtn) {
        this.$camBtn.classList.toggle('on', !!this.camOn);
        this.$camBtn.textContent = this.camOn ? '📷 相機開' : '📷 相機';
      }
      if (this.$fullBtn) {
        const f = this.isFullscreen;
        this.$fullBtn.classList.toggle('on', f);
        this.$fullBtn.textContent = f ? '✕ 離開全螢幕' : '⛶ 全螢幕';
      }
    }

    render(state) { this.state = state; this._paint(); }

    /**
     * 點擊 AR 畫面：選取點到的標籤，沒點中就選最近的。
     *
     * 標籤本身不接收觸控（pointer-events:none）—— 開羅盤時每秒重繪 60 次、
     * 標籤元素一直被換新，手指按下的那個元素放開前就被銷毀，事件會落在
     * 脫離 DOM 的節點上，點擊永遠不生效。所以一律由穩定的外層用座標判定。
     */
    _tap(clientX, clientY) {
      const r = this.root.getBoundingClientRect();
      const x = clientX - r.left, y = clientY - r.top;
      const targets = (this._placed || []).filter((c) => c.kind !== 'sky-con' && c.kind !== 'sky-ecl');
      // 先看有沒有直接點在標籤框內（標籤錨點在底部中央，往上約 40px）
      let hit = targets.find((c) =>
        Math.abs(x - c.xl) <= c.w / 2 + 6 && y <= c.b + 8 && y >= c.b - 46);
      if (!hit) {
        let bd = Infinity;
        targets.forEach((c) => {
          const d = Math.hypot(c.xl - x, (c.b - 20) - y);
          if (d < bd) { bd = d; hit = c; }
        });
        if (bd > 70) hit = null;
      }
      if (hit && this.h.onSelect) this.h.onSelect(hit.id);
    }

    /** 程式化轉向面對某方位/仰角（選取目標時用；感測器模式下不干預）。 */
    lookAt(bearingDeg, pitchDeg) {
      if (this.usingSensor) return;
      this.heading = (bearingDeg + 360) % 360;
      if (typeof pitchDeg === 'number') this.pitch = clampPitch(pitchDeg);
      this._paint();
    }

    _paintNow() {
      if (!this.state) return;
      // 視角被隱藏（切到地圖分頁）時尺寸為 0，若此時重繪會把版面算壞，
      // 導致切回來「一半黑」。直接略過，等重新可見時再繪。
      if (!this.root.clientWidth || !this.root.clientHeight) return;
      const st = this.state;
      const me = st.me;
      const H = this.root.clientHeight;
      const W = this.root.clientWidth;

      // 透視投影（與相機成像一致）；垂直視野由畫面長寬比決定
      const proj = makeProjection(this.heading, this.pitch, this.hfov, W, H, this.roll);
      this.vfov = proj.vfov;

      // 天空/地面：地平線隨仰角上下移動、隨手機歪斜轉動。用一個帶角度的漸層
      // 畫（天空、地面都在裡面），不必放大元素再旋轉，手機上省記憶體。
      const drop = Math.max(-4 * H, Math.min(4 * H, proj.horizonY - H / 2)); // 地平線在畫面中心下方多遠
      const rr = this.roll * Math.PI / 180;
      const gl = Math.abs(W * Math.sin(rr)) + Math.abs(H * Math.cos(rr));    // CSS 漸層線長度
      const hz = gl / 2 + drop;
      if (!this.camOn) {
        this.$sky.style.background = `linear-gradient(${(180 - this.roll).toFixed(2)}deg,` +
          `#3a5a80 ${Math.min(0, hz - 1).toFixed(1)}px,#9fb6c9 ${hz.toFixed(1)}px,` +
          `#2f3a2a ${hz.toFixed(1)}px,#1a1f16 ${Math.max(gl, hz + 1).toFixed(1)}px)`;
      }
      this.$horizon.style.transform = `rotate(${(-this.roll).toFixed(2)}deg) translateY(${drop.toFixed(1)}px)`;

      this._paintCompass(proj, W, H);

      const angDiff = (a) => ((a - this.heading + 540) % 360) - 180;
      const obsAlt = (me.alt || 0) + (me.antenna || 0);
      // 投影點是否在畫面內（含邊緣緩衝，讓剛好在邊上的標籤仍能夾進畫面）
      const onScreen = (p, mx, my) => p.front && p.x > -mx && p.x < W + mx && p.y > -my && p.y < H + my;
      let aim = null;
      const cand = [];

      // 0) 山體輪廓（天際線）：先畫，之後標籤的引線會落在稜線上而不是地平線
      const sl = st.skyline;
      const E = global.Elevation;
      this._paintSkyline(sl, angDiff, proj, W, H);
      // 標籤引線的落點：有輪廓就用稜線高度，沒有就退回地平線
      const footAt = (az) => {
        const e = E ? E.skylineElevAt(sl, az) : null;
        const p = proj(az, e == null ? 0 : e);
        return p.front ? p : null;
      };
      const canHide = !!(E && sl && sl.bp && isFinite(sl.obsAlt));

      // 1a) 陸地目標（山 / 站臺 / 自訂標註）；被隱藏的群組不畫
      const land = [...st.stations, ...st.peaks, ...(st.markers || [])];
      const hidden = (st.settings && st.settings.hiddenGroups) || [];
      (global.Groups ? Groups.visible(land, hidden) : land).forEach((t) => {
        const brg = Geo.bearing(me, t);
        if (Math.abs(angDiff(brg)) > 95) return;       // 在背後
        const dist = Geo.distance(me, t);
        if (dist < Geo.SAME_PLACE_M) return;           // 就在腳下，沒有方向可標
        const tgtTop = Geo.targetTopAlt(t, st.settings.tgtAntenna);
        // 海拔還不知道就先放在地平線上，不要拿 0 去算仰角、也不要寫成 0 m
        const known = Geo.altKnown(t);
        const elev = known ? Geo.elevationAngle(obsAlt, tgtTop, dist, st.settings.withCurvature, K_DISPLAY) : 0;
        const pt = proj(brg, elev);
        if (!onScreen(pt, 30, 60)) return;
        const selected = t.id === st.selectedId;
        const a = st.analysisById[t.id];
        const status = a ? (a.clear ? 'ok' : a.losClear ? 'marg' : 'bad') : '';
        const blocked = a && !a.losClear;
        const isMarker = t.type === 'marker';
        const gcolor = global.Groups ? Groups.colorOf(t) : '#9fb0c0';
        // 被更近的稜線擋住、肉眼看不到？用輪廓的觀測高度重算仰角，
        // 與稜線同一個基準比較才公平。
        const behind = known && canHide && E.skylineHides(sl, brg, dist,
          Geo.elevationAngle(sl.obsAlt, tgtTop, dist, true, K_DISPLAY)) === true;
        const sub = isMarker
          ? `${Geo.fmtDistance(dist)}${t.note ? ' · ' + [...t.note].slice(0, 14).join('') + (t.note.length > 14 ? '…' : '') : ''}`
          : `${known ? Math.round(tgtTop) + ' m' : this._altPending(t)} · ${Geo.fmtDistance(dist)}`;
        cand.push({
          id: t.id, name: (isMarker && t.icon ? t.icon + ' ' : '') + t.name,
          kind: t.type, selected, status, stick: true, custom: !!t.custom, behind,
          x: pt.x, y: pt.y, foot: footAt(brg), gcolor,
          sub: behind ? '被山擋住 · ' + sub : sub,
          // 看得到的優先佔位置；被擋住的在擁擠時讓出來。山峰也要排在星星、星座（1e5～2e5）前面：
          // 這是對準山頭用的，以前一顆貼著稜線的星星就會把後面兩座山的名字擠掉
          prio: (selected ? 1e9 : 0)
            + (t.type === 'station' ? 1e6 : isMarker ? 5e5 : 4e5)
            + (behind ? -4e5 : 0)
            + tgtTop - dist / 1000,
          readout: () => this._geoReadout(t, dist, brg, elev, blocked, behind),
          color: blocked ? '#e23b3b' : gcolor,
        });
      });

      // 1b) 天文層（太陽/月亮/行星/星星）+ 黃道線
      if (st.settings.showSky && global.Sky) {
        const sky = this._skyData(st, me), sun = sky.objs.find((o) => o.type === 'sun');
        // 白天看不到星星：名字還是標（有人就是要知道方向），但位置不夠時最先讓開
        const faint = sun && sun.alt > -1 ? -1e6 : 0;
        const ridge = (az) => (E && E.skylineElevAt(sl, az)) || 0;
        const line = this._paintEcliptic(sky.ecliptic, proj, W, H, ridge);
        if (line) {
          cand.push({ id: 'ecliptic', name: '黃道', kind: 'sky-ecl', selected: false, stick: false,
            x: line.x, y: line.y, sub: '太陽、月亮、行星走的路線', prio: 5e4 + faint });
        }
        // 星座連線（北斗七星、獵戶座…）＋ 星座名稱標籤
        if (st.settings.showConstellations) {
          const cons = sky.cons;
          this._paintConstellations(cons, proj, W, H);
          cons.forEach((c) => {
            if (c.label.alt < ridge(c.label.az)) return;
            const pt = proj(c.label.az, c.label.alt);
            if (!onScreen(pt, 0, 0)) return;
            cand.push({
              id: 'con-' + c.id, name: c.name, kind: 'sky-con', selected: false, stick: false,
              x: pt.x, y: pt.y,
              // 排在所有恆星之上（亮星最高約 1.03e5）：星座名是整組的抬頭，
              // 被其中一顆星的名字擠掉的話就白畫了。行星(2e5)仍優先於它。
              sub: '星座', prio: 1.5e5 + faint,
              readout: () => `<div class="ro-name">${c.name}</div><div class="ro-line">星座 / 星群連線</div>`,
              color: '#9ad0ff',
            });
          });
        } else {
          this.$constel.innerHTML = '';
        }
        sky.objs.forEach((o) => {
          if (o.alt < -2) return;                        // 地平線下不畫
          const pt = proj(o.az, o.alt);
          if (!onScreen(pt, 30, 30)) return;
          const selected = o.id === st.selectedId, star = o.type === 'star';
          if (star && !selected && o.alt < ridge(o.az)) return;       // 在山後面
          const pr = o.type === 'sun' || o.type === 'moon' ? 5e5 : faint + (star ? 1e5 - (o.mag || 0) * 1000 : 2e5);
          cand.push({
            id: o.id, name: o.name, kind: 'sky-' + o.type, selected, stick: false,
            x: pt.x, y: pt.y,
            sub: `方位 ${Math.round(o.az)}° · 仰角 ${o.alt.toFixed(0)}°`,
            prio: (selected ? 1e9 : 0) + pr,
            readout: () => this._skyReadout(o),
            color: '#ffd36b',
          });
        });
      } else {
        this.$ecliptic.innerHTML = '';
        this.$constel.innerHTML = '';
      }

      // 1c) 衛星（如 ISS）— 獨立於天空開關
      if (st.satellites && st.satellites.length) {
        st.satellites.forEach((o) => {
          if (o.alt < -2) return;
          const pt = proj(o.az, o.alt);
          if (!onScreen(pt, 30, 30)) return;
          const selected = o.id === st.selectedId;
          cand.push({
            id: o.id, name: o.name, kind: 'sky-sat', selected, stick: false,
            x: pt.x, y: pt.y,
            sub: o.orbit === 'GEO' ? `同步·固定 仰角 ${o.alt.toFixed(0)}°`
              : `仰角 ${o.alt.toFixed(0)}° · ${Math.round(o.rangeKm)} km${o.nakedEye ? ' · ✨可見' : ''}`,
            prio: (selected ? 1e9 : 0) + 3e5,
            readout: () => this._skyReadout(o), color: '#7dffcf',
          });
        });
      }

      // 2) 去重疊
      // 用「估算出來的標籤實際寬度」判斷，而不是固定的像素門檻——固定門檻是照
      // 桌面寬度調的，在手機上會讓一堆名字疊在一起。
      // 另外要用「夾到畫面內之後」的 x 來判斷：擠在邊緣的標籤會被夾到同一個
      // 位置，用夾擠前的座標判斷就看不出它們其實重疊了。
      cand.forEach((c) => {
        c.w = Math.max(textWidth(c.name, 15), textWidth(c.sub, 11)) + 16;
        // 依標籤自己的寬度夾進畫面：固定邊距的話，長的說明文字會被切掉一截
        const half = Math.min(c.w / 2 + 4, W / 2);
        c.xl = Math.max(half, Math.min(W - half, c.x));
        c.b = c.selected ? c.y - RING : c.y;      // 標籤下緣：選中的要讓開瞄準圈，不然第二行會被蓋住
      });
      // HUD、方向箭頭、按鈕也佔位置：標籤壓在底下、或超出上下緣只露半截，反而看不懂，乾脆不畫。
      // HUD 要先畫好才知道它佔多大。
      this._blocks = [];
      this._paintAimHud(this._aimOf(st, me), proj);
      const covered = (c) => c.b < 40 || c.b > H + 4 || this._blocks.some((b) =>
        c.xl + c.w / 2 > b.l && c.xl - c.w / 2 < b.r && c.b + 2 > b.t && c.b - 42 < b.b);
      const placed = [];
      cand.sort((a, b) => b.prio - a.prio).forEach((c) => {
        if (!c.selected && covered(c)) return;
        const hit = placed.some((p) =>
          Math.abs(p.xl - c.xl) < (p.w + c.w) / 2 && Math.abs(p.b - c.b) < 40);
        if (!c.selected && hit) return;
        placed.push(c);
        if (c.selected) aim = c;
      });

      // 3) 依 x 由左到右輸出
      // 標籤本體夾在畫面內（否則邊緣的名稱會被切掉或被迫換行），
      // 但引線仍畫在真正的方位上，指的還是同一座山。
      const html = placed.slice().sort((a, b) => a.x - b.x).map((c) => {
        const cls = `arlbl arlbl-${c.kind}${c.selected ? ' arlbl-sel' : ''}${c.status ? ' arlbl-' + c.status : ''}` +
          `${c.custom ? ' arlbl-custom' : ''}${c.behind ? ' arlbl-behind' : ''}`;
        const xl = c.xl;
        // 引線拉到該方位的稜線上（沒有輪廓資料時退回地平線）。手機歪著時
        // 「正下方」在畫面上是斜的，所以引線要有角度，不能只給高度。
        let len = 8, ang = -this.roll;
        if (c.foot) {
          const fx = c.foot.x - c.x, fy = c.foot.y - c.y, L = Math.hypot(fx, fy);
          const down = fx * Math.sin(this.roll * Math.PI / 180) + fy * Math.cos(this.roll * Math.PI / 180);
          if (down > 8) { len = Math.min(L, 2 * (W + H)); ang = Math.atan2(-fx, fy) * 180 / Math.PI; }
        }
        const dx = (c.x - xl).toFixed(1);
        // 被山擋住的目標：標籤就放在它真正的方向上（落在山體裡、半透明），
        // 不畫引線 —— 引線是「從稜線往上指到目標」，對它不成立。
        const stick = c.stick && !c.behind
          ? `<i class="arlbl-stick" style="height:${len.toFixed(1)}px;top:calc(100% + ${c.y - c.b}px);` +
            `left:calc(50% + ${dx}px);transform:rotate(${ang.toFixed(2)}deg);background:${c.gcolor || 'rgba(255,255,255,.55)'}"></i>`
          : '';
        // 群組色點：站臺的「通/繞/擋」用名稱顏色表示，群組則用這個色點區分
        const dot = c.gcolor ? `<i class="arlbl-dot" style="background:${c.gcolor}"></i>` : '';
        return `<div class="${cls}" style="left:${xl}px;top:${c.b}px" data-id="${esc(c.id)}">` +
          `<span class="arlbl-name">${dot}${esc(c.name)}</span><span class="arlbl-sub">${esc(c.sub)}</span>${stick}</div>`;
      });

      this.$labels.innerHTML = html.join('');
      this._placed = placed; // 供點擊判定用（見 _tap）

      this._paintAim(aim, W, H);
    }

    /** 選取中的天體或衛星，{ name, az, alt }；該圖層沒開、或還沒有資料就回傳 null */
    skyTarget(id) {
      const st = this.state;
      if (!st || !id) return null;
      return (st.satellites || []).find((o) => o.id === id) ||
        (st.settings.showSky && global.Sky && this._skyData(st, st.me).objs.find((o) => o.id === id)) || null;
    }

    /**
     * 目前要對準的東西，地面目標和天體整理成同一種格式：
     * { id, name, az, el, dist, pending }。el = null 代表海拔還不知道（原因寫在 pending）
     */
    _aimOf(st, me) {
      const id = st.selectedId;
      const t = id && [...st.stations, ...st.peaks, ...(st.markers || [])].find((x) => x.id === id);
      if (!t) {
        const o = this.skyTarget(id);
        return o ? { id, name: o.name, az: o.az, el: o.alt, dist: null, sky: true } : null;
      }
      const dist = Geo.distance(me, t);
      // 任一方海拔還不知道：仰角算不出來，只引導方位，也不能說「已對準」
      const known = Geo.altKnown(t) && Geo.altKnown(me);
      return {
        id, name: t.name, az: Geo.bearing(me, t), dist,
        el: known ? Geo.elevationAngle(me.alt + (me.antenna || 0), Geo.targetTopAlt(t, st.settings.tgtAntenna),
          dist, st.settings.withCurvature, K_DISPLAY) : null,
        pending: known ? '' : this._altPending(Geo.altKnown(t) ? me : t),
      };
    }

    // 對準 HUD：把手機當成天線對準器，即時比對「目前朝向」與「目標仰角/方位」
    _paintAimHud(aim, proj) {
      const W = this.root.clientWidth, H = this.root.clientHeight;
      const here = !!aim && aim.dist != null && aim.dist < Geo.SAME_PLACE_M;
      const note = this.state.placeNote, lost = here && !!note && note.doubt;   // 沒有確認過人真的在那裡：多半是「我的位置」不對
      this.$fix.style.display = lost ? '' : 'none';
      const status = this._sensorNote(!!aim, here), on = this.usingSensor;
      const layout = [W, H, on, this.camOn, this.isFullscreen, status];     // 會影響版面大小的條件
      if (!aim && !status) {
        this.$aimhud.style.display = 'none'; this.$dir.style.display = 'none';
        this._blocks.push(this._arrowBand(H, [...layout, 'none'].join('|')).ctl);
        return;
      }
      const show = (html, key) => {
        this.$aimhud.style.display = 'block';
        this.$hudText.innerHTML = html + status;
        const b = this._arrowBand(H, [...layout, ...key].join('|'));
        this._blocks.push(b.hud, b.ctl);
        return b;
      };
      if (!aim) { this.$dir.style.display = 'none'; show('', ['note']); return; }
      const name = esc(aim.name);
      // 目標就在我的位置上：沒有「哪個方向」可言。硬算會變成方位 0°、仰角 90°，
      // 叫人對著天頂轉，看起來就像羅盤壞掉。
      // 也要說出為什麼、怎麼辦：以前只寫「請點選其他站臺」，使用者問「為何小雪山沒有指標」。
      if (here) {
        this.$dir.style.display = 'none';
        show(`<div class="hud-name">📍 ${lost ? `「我的位置」也設在「${name}」` : `你就在「${name}」`}</div>` +
          (on ? `<div class="hud-row">手機朝向 <b>${Math.round(this.heading) % 360}° ${Geo.compass8(this.heading)}</b>` +
            `　仰角 <b>${deg1(this.pitch)}°</b></div>` : '') +
          `<div class="hud-note">${lost ? '兩個是同一點，所以沒有方向指標' : '沒有方向可以對準，請點選其他站臺或山峰'}</div>`,
        [aim.id, aim.name, 'here', lost]);
        return;
      }
      const known = aim.el != null, el = known ? aim.el : this.pitch;
      const dAz = ((aim.az - this.heading + 540) % 360) - 180; // 正=目標在右
      const dEl = el - this.pitch;                             // 正=需抬高
      // 沒開羅盤時，畫面朝向是模擬的，跟手機真正指的方向無關，絕不可以說「對準」
      const azOK = on && Math.abs(dAz) <= 3, elOK = on && known && Math.abs(dEl) <= 1;
      const locked = azOK && elOK;
      // 目標在螢幕上的方向向量（右、下為正），用來畫指向箭頭
      const pt = proj ? proj(aim.az, el) : { front: false };
      let vx, vy;
      if (pt.front) { vx = pt.x - W / 2; vy = pt.y - H / 2; }
      else {
        // 在背後：投影沒有意義，改用角度差決定箭頭方向，並確保判定為畫面外
        vx = (dAz / (this.hfov / 2)) * (W / 2);
        vy = (-dEl / (this.vfov / 2)) * (H / 2);
        const m = Math.max(Math.abs(vx) / (W / 2), Math.abs(vy) / (H / 2), 1e-6);
        if (m < 1.2) { vx *= 1.2 / m; vy *= 1.2 / m; }
      }
      if (!pt.front) {                                        // 角度差是以水平為準的，手機歪著要轉回畫面座標
        const rr = this.roll * Math.PI / 180, x0 = vx, y0 = vy;
        vx = x0 * Math.cos(rr) + y0 * Math.sin(rr);
        vy = y0 * Math.cos(rr) - x0 * Math.sin(rr);
      }
      const theta = Math.atan2(vy, vx) * 180 / Math.PI;      // 0°=右、90°=下
      const offscreen = Math.abs(vx) > W / 2 - 24 || Math.abs(vy) > H / 2 - 24;
      const to = `${Math.round(aim.az) % 360}° ${Geo.compass8(aim.az)}`;
      const far = aim.dist != null ? ` · ${Geo.fmtDistance(aim.dist)}` : '';
      const low = aim.sky && el < 0 ? '<div class="hud-note">現在在地平線下，看不到</div>' : '';
      let html;
      if (!on) {
        html = `<div class="hud-name">🎯 ${name}${far}</div>` +
          `<div class="hud-row">方位 <b>${to}</b>　仰角 <b>${known ? deg1(el) + '°' : aim.pending}</b></div>`;
      } else {
        const elMsg = !known ? aim.pending
          : elOK ? '✅ 對準' : (dEl > 0 ? '抬高 ▲ ' : '壓低 ▼ ') + Math.abs(dEl).toFixed(1) + '°';
        const azMsg = azOK ? '✅ 對準' : (dAz > 0 ? '右轉 ▶ ' : '左轉 ◀ ') + Math.abs(Math.round(dAz)) + '°';
        const arrow = locked ? '<span class="hud-arrow ok">●</span>'       // 箭頭圖預設朝上，所以 +90
          : `<svg class="hud-arrow" viewBox="-12 -12 24 24" style="transform:rotate(${(theta + 90).toFixed(1)}deg)">` +
            `<path d="M0 -10 L7 4 L2 2 L2 10 L-2 10 L-2 2 L-7 4 Z" fill="#ffd36b" stroke="#1a1200" stroke-width="1"/></svg>`;
        html = `<div class="hud-name">${arrow}🎯 ${name}${far}</div>` +
          `<div class="hud-row ${elOK ? 'hud-ok' : ''}"><span class="hud-k">仰角</span>` +
          `目前 <b>${deg1(this.pitch)}°</b> → 目標 <b>${known ? deg1(el) + '°' : '—'}</b>` +
          `<span class="hud-d">${elMsg}</span></div>` +
          `<div class="hud-row ${azOK ? 'hud-ok' : ''}"><span class="hud-k">方位</span>` +
          `目前 <b>${Math.round(this.heading) % 360}°</b> → 目標 <b>${to}</b>` +
          `<span class="hud-d">${azMsg}</span></div>` +
          (locked ? '<div class="hud-locked">🔒 已對準目標！</div>' : '');
      }
      const band = show(html + low, [aim.id, aim.name, known, locked, !!low]);
      // 相機開著、羅盤沒開：畫面是實景、朝向卻是模擬的，箭頭指的方向沒有意義
      this._paintDirArrow(aim, offscreen && !locked && (on || !this.camOn), theta, W, H, dAz, known ? dEl : 0, band);
    }

    /** 還不知道海拔時的字樣（state.altFail 由 app.js 的補查流程維護） */
    _altPending(t) {
      const f = this.state && this.state.altFail;
      return (t.type === 'me' ? '你的' : '') + (f && f.has(t.id) ? '海拔未知' : '海拔查詢中');
    }

    /** HUD 底部的一行說明：目前的方位可不可以相信。hasAim：有沒有選目標；here：目標就在我的位置上 */
    _sensorNote(hasAim, here) {
      const note = this.state.placeNote, place = here && note && note.warn ? null : note;   // 就在原地時 HUD 已經寫明白了
      let t = '', warn = true;
      if (!this.usingSensor) {
        if (this.camOn) t = '⚠ 羅盤還沒開，標籤不會對到實景，請按 🧭 羅盤';
        else if (here) { t = place ? place.t : ''; warn = false; }
        else if (hasAim && this.touch) { t = '按 🧭 羅盤，就會帶你轉過去'; warn = false; }
      } else if (!this._gotOrient) t = '等待感測器資料…';
      else if (this._relative) t = '⚠ 此裝置沒有電子羅盤，方位僅供參考';
      else if (!this.tracker.calibrated) t = '🧭 尋找北方中…請把手機放平一下再舉起';
      else if (this.tracker.poor) {
        const acc = this.tracker.accuracy;
        t = `⚠ 羅盤受干擾${acc != null ? `（誤差約 ±${Math.round(acc)}°）` : ''}：遠離金屬、畫 8 字`;
      } else if (place) { t = place.t; warn = !!place.warn; }      // 方向是從「我的位置」算的，它不對就全部不對
      return t ? `<div class="hud-note${warn ? ' hud-warn' : ''}">${t}</div>` : '';
    }

    /**
     * 方向箭頭可以放的上下範圍：HUD 下緣到控制列上緣之間。以前箭頭會直接蓋在
     * HUD 的方位讀數上。量尺寸會強迫瀏覽器排版，所以內容版面沒變就沿用上次的。
     */
    _arrowBand(H, key) {
      if (!this._band || this._band.key !== key) {
        const hud = this.$aimhud, ctl = this.$controls;
        const hl = (this.root.clientWidth - hud.offsetWidth) / 2, ht = hud.offsetTop;   // HUD 以 translateX 置中
        this._band = {
          key, top: ht + hud.offsetHeight + 6, bottom: (ctl.offsetTop || H) - 6,
          hud: { l: hl, r: hl + hud.offsetWidth, t: ht, b: ht + hud.offsetHeight },
          ctl: { l: ctl.offsetLeft, r: ctl.offsetLeft + ctl.offsetWidth, t: ctl.offsetTop, b: H },
        };
      }
      return this._band;
    }

    /**
     * 目標不在畫面內時，在畫面邊緣畫一個大箭頭指向它（像導航 App 那樣），
     * 箭頭旁寫「右轉 127°」之類的提示。目標進到畫面內就收起來，改由瞄準圈標示。
     */
    _paintDirArrow(target, show, theta, W, H, dAz, dEl, band) {
      if (!show) { this.$dir.style.display = 'none'; return; }
      const rad = theta * Math.PI / 180;
      // 沿橢圓放在邊緣附近，但不蓋住上方 HUD 與下方按鈕（整組約 96px 高）
      const top = band.top + 48, bottom = Math.max(top, band.bottom - 48);
      const rx = W / 2 - 46, ry = (bottom - top) / 2;
      const cx = W / 2 + rx * Math.cos(rad), cy = (top + bottom) / 2 + ry * Math.sin(rad);
      const turn = Math.abs(dAz) >= 3
        ? (dAz > 0 ? `右轉 ${Math.round(Math.abs(dAz))}°` : `左轉 ${Math.round(Math.abs(dAz))}°`) : '';
      const tilt = Math.abs(dEl) >= 1 ? (dEl > 0 ? `抬高 ${Math.abs(dEl).toFixed(0)}°` : `壓低 ${Math.abs(dEl).toFixed(0)}°`) : '';
      const hint = [turn, tilt].filter(Boolean).join('・');
      // 說明文字比箭頭寬，箭頭貼在左右邊緣時會被切掉：把文字往畫面內推
      const tw = Math.max(textWidth(target.name, 12), textWidth(hint, 12)) + 18;
      const shift = Math.max(6 - (cx - tw / 2), Math.min(0, W - 6 - (cx + tw / 2)));
      this.$dir.style.display = 'flex';     // 不能用 block：會蓋掉置中排版，箭頭偏左被切掉
      this._blocks.push({ l: cx - 30, r: cx + 30, t: cy - 48, b: cy + 12 },
        { l: cx + shift - tw / 2, r: cx + shift + tw / 2, t: cy + 10, b: cy + 48 });
      this.$dir.style.left = cx.toFixed(1) + 'px';
      this.$dir.style.top = cy.toFixed(1) + 'px';
      this.$dir.innerHTML =
        `<svg class="ar-dir-arrow" viewBox="-30 -30 60 60" style="transform:rotate(${(theta + 90).toFixed(1)}deg)">` +
        `<circle r="27" fill="rgba(8,12,20,.6)" stroke="#ffd36b" stroke-width="2"/>` +
        `<path d="M0 -20 L13 2 L4 0 L4 18 L-4 18 L-4 0 L-13 2 Z" fill="#ffd36b"/></svg>` +
        `<div class="ar-dir-txt" style="transform:translateX(${shift.toFixed(1)}px)">${esc(target.name)}<br>${hint}</div>`;
    }

    _paintCompass(proj, W, H) {
      const ticks = [];
      for (let b = 0; b < 360; b += 15) {
        const p = proj(b, 0);
        if (!p.front || p.x < -10 || p.x > W + 10 || p.y < -20 || p.y > H + 20) continue;
        const major = b % 45 === 0;
        const label = major ? Geo.compass8(b) : '';
        ticks.push(
          `<div class="ar-tick${major ? ' major' : ''}" style="left:${p.x.toFixed(1)}px;top:${p.y.toFixed(1)}px">` +
          `<i></i>${label ? `<b>${label}</b>` : ''}</div>`
        );
      }
      this.$compass.innerHTML = ticks.join('');
    }

    _paintAim(aim, W, H) {
      if (!aim) { this.$aim.innerHTML = ''; this.$readout.innerHTML = ''; return; }
      const color = aim.color || '#2f6fff';
      // 從畫面底部中央拉一條瞄準線到目標（照片中的藍線）
      this.$aim.setAttribute('viewBox', `0 0 ${W} ${H}`);
      this.$aim.innerHTML =
        `<line x1="${W / 2}" y1="${H}" x2="${aim.x}" y2="${aim.y}" stroke="${color}" stroke-width="3"/>` +
        `<circle cx="${aim.x}" cy="${aim.y}" r="8" fill="none" stroke="${color}" stroke-width="3"/>`;
      this.$readout.innerHTML = aim.readout();
    }

    _geoReadout(t, dist, brg, elev, blocked, behind) {
      const analyzed = this.state && this.state.analysisById[t.id];
      const los = analyzed
        ? (blocked ? '<div class="ro-line"><span class="ro-blocked">⛰️ 視線被地形遮蔽</span></div>'
                   : '<div class="ro-line"><span class="ro-clear">✓ 視線淨空</span></div>')
        : (behind ? '<div class="ro-line"><span class="ro-blocked">⛰️ 被前方山稜擋住，肉眼看不到</span></div>' : '');
      const top = Geo.targetTopAlt(t, (this.state && this.state.settings.tgtAntenna) || 0);
      const known = Geo.altKnown(t);
      const altTxt = !known ? this._altPending(t) : Geo.usesTrueAlt(t)
        ? `真實高度：${Math.round(top).toLocaleString()} m`
        : `海拔：${Math.round(top).toLocaleString()} m`;
      const grp = global.Groups ? esc(Groups.nameOf(t)) : '';
      const meta = (grp ? `<div class="ro-line ro-meta">群組：${grp}` +
        (t.type === 'marker' && t.note ? `　${esc(t.note)}` : '') + '</div>' : '');
      // 畫面矮（手機直拿、下方有面板）時，名稱、距離、方位、仰角上方 HUD 都有了，
      // 再寫一次只會疊在畫面中央的標籤與刻度上；只留 HUD 沒有的資訊
      if (this.root.clientHeight < 480) return los + `<div class="ro-line">${altTxt}${grp ? '　群組：' + grp : ''}</div>`;
      return `<div class="ro-name">${esc((t.type === 'marker' && t.icon ? t.icon + ' ' : '') + t.name)}</div>` +
        `<div class="ro-line">${altTxt}　距離：${Geo.fmtDistance(dist)}</div>` +
        `<div class="ro-line">方位：${Math.round(brg)}° ${Geo.compass8(brg)}　仰角：${known ? elev.toFixed(1) + '°' : '—'}</div>` +
        los + meta;
    }

    _skyReadout(o) {
      const typeName = { sun: '太陽', moon: '月亮', planet: '行星', star: '恆星', sat: '衛星' }[o.type] || '';
      const extra = (o.type === 'moon' && o.illum != null) ? `　照明 ${Math.round(o.illum * 100)}%`
        : (o.type === 'sat' && o.rangeKm != null) ? `　距離 ${Math.round(o.rangeKm)} km`
        : (o.mag != null ? `　星等 ${o.mag}` : '');
      const kind = `<div class="ro-line">天體：${typeName}${extra}</div>`;
      if (this.root.clientHeight < 480) return kind;       // 名稱、方位、仰角 HUD 都有了
      return `<div class="ro-name">${esc(o.name)}</div>` +
        `<div class="ro-line">方位：${Math.round(o.az)}° ${Geo.compass8(o.az)}　仰角：${o.alt.toFixed(1)}°</div>` +
        kind;
    }

    /**
     * 山體輪廓：沿著天際線（每個方位的稜線仰角）畫出山形，並填滿下方山體。
     * 稜線本身依「該稜線離我多遠」上色 —— 近的暖、遠的冷 —— 所以一眼看得出
     * 哪一道稜線在前、哪一道在後。
     */
    _paintSkyline(skyline, angDiff, proj, W, H) {
      const pts = skyline && skyline.points;
      if (!pts || !pts.length) { this.$skyline.innerHTML = ''; return; }

      // 取視野內（含左右緩衝）的點，依「相對視線的方位差」由左到右排好。
      // 抬頭或低頭時，畫面角落涵蓋的方位比水平視野寬（經線往天頂收攏），
      // 手機歪著時則是對角線最寬，所以用半對角線視角再除以 cos(仰角)。
      const halfDiag = Math.atan(Math.hypot(W, H) / 2 / proj.f) * 180 / Math.PI;
      const lim = Math.min(95, halfDiag / Math.max(0.3, Math.cos(this.pitch * Math.PI / 180)) + 8);
      const vis = [];
      pts.forEach((p) => {
        if (p.elev == null) return;
        const d = angDiff(p.az);
        if (Math.abs(d) > lim) return;
        const q = proj(p.az, p.elev);
        if (q.front) vis.push({ d, x: q.x, y: q.y, dist: p.dist });
      });
      vis.sort((a, b) => a.d - b.d);
      if (vis.length < 2) { this.$skyline.innerHTML = ''; return; }
      const xy = (p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`;

      // 山體：稜線 → 沿「畫面上的正下方」往外延伸到畫面外，形成填滿的山塊
      const rr = this.roll * Math.PI / 180, far = 2 * (W + H);
      const below = (p) => xy({ x: p.x + Math.sin(rr) * far, y: p.y + Math.cos(rr) * far });
      const fill = `${vis.map(xy).join(' ')} ${below(vis[vis.length - 1])} ${below(vis[0])}`;

      // 稜線依距離上色（近 15km 暖色 → 遠 80km 冷色）。顏色分階，
      // 同色的相鄰線段併成一條折線 —— 720 個方位逐段畫的話每幀上百個元素。
      const runs = [];
      let cur = null;
      for (let i = 1; i < vis.length; i++) {
        const a = vis[i - 1], b = vis[i];
        const col = ridgeColor(((a.dist || 0) + (b.dist || 0)) / 2);
        if (!cur || cur.col !== col) { cur = { col, pts: [xy(a)] }; runs.push(cur); }
        cur.pts.push(xy(b));
      }

      this.$skyline.setAttribute('viewBox', `0 0 ${W} ${H}`);
      this.$skyline.innerHTML =
        `<defs><linearGradient id="sl-fill" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0%" stop-color="#2b3546" stop-opacity="0.92"/>` +
        `<stop offset="100%" stop-color="#141a24" stop-opacity="0.98"/>` +
        `</linearGradient></defs>` +
        `<polygon points="${fill}" fill="url(#sl-fill)"/>` +
        runs.map((r) => `<polyline points="${r.pts.join(' ')}" fill="none" stroke="${r.col}" ` +
          `stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`).join('');
    }

    /** 星座連線：把每組星座的線段畫出來，並在星點上加圈標示 */
    _paintConstellations(cons, proj, W, H) {
      if (!cons || !cons.length) { this.$constel.innerHTML = ''; return; }
      const near = (p, m) => p.front && p.x > -m && p.x < W + m && p.y > -m && p.y < H + m;
      const parts = [];
      cons.forEach((c) => {
        const dash = c.dashed ? ' stroke-dasharray="5 5"' : '';
        const stroke = c.dashed ? '#7fa8d8' : '#9ad0ff';
        c.segments.forEach((s) => {
          // 兩端都在地平線上、都在前方，且至少一端在畫面附近，才畫這一段
          if (s.a.alt < -1 || s.b.alt < -1) return;
          const a = proj(s.a.az, s.a.alt), b = proj(s.b.az, s.b.alt);
          if (!a.front || !b.front || (!near(a, W) && !near(b, W))) return;
          parts.push(`<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" ` +
            `x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" ` +
            `stroke="${stroke}" stroke-width="2" opacity="0.85"${dash}/>`);
        });
        c.stars.forEach((s) => {
          if (s.alt < -1) return;
          const p = proj(s.az, s.alt);
          if (!near(p, 10)) return;
          const r = Math.max(2.2, 4.8 - (s.mag || 2) * 0.7);
          parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" ` +
            `r="${r.toFixed(1)}" fill="#eaf4ff" opacity="0.95"/>`);
        });
      });
      this.$constel.setAttribute('viewBox', `0 0 ${W} ${H}`);
      this.$constel.innerHTML = parts.join('');
    }

    /**
     * 黃道線，地平線以上才畫（以前會穿過整片山體）；山稜後面的由山體蓋住。ridge(方位) = 稜線仰角。
     * 回傳看得到的線上離畫面中央最近的一點，用來標名稱：沒有名稱的虛線看不懂是什麼。
     */
    _paintEcliptic(pts, proj, W, H, ridge) {
      let d = '', drawn = -1, best = null, bd = Infinity;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (a.alt < 0 || b.alt < 0) continue;
        const p = proj(a.az, a.alt), q = proj(b.az, b.alt);
        if (!p.front || !q.front || Math.max(p.x, q.x) < 0 || Math.min(p.x, q.x) > W ||
          Math.max(p.y, q.y) < 0 || Math.min(p.y, q.y) > H) continue;
        // 相連的接成同一條，虛線的間隔才會連續
        d += (drawn === i - 1 ? '' : `M${p.x.toFixed(1)} ${p.y.toFixed(1)}`) + `L${q.x.toFixed(1)} ${q.y.toFixed(1)}`;
        drawn = i;
        if (a.alt < ridge(a.az) || b.alt < ridge(b.az)) continue;
        const vx = q.x - p.x, vy = q.y - p.y;
        const k = Math.max(0, Math.min(1, ((W / 2 - p.x) * vx + (H / 2 - p.y) * vy) / (vx * vx + vy * vy || 1)));
        const x = p.x + vx * k, y = p.y + vy * k, far = Math.hypot(x - W / 2, y - H / 2);
        if (far < bd && x > 0 && x < W && y > 44 && y < H) { bd = far; best = { x, y }; }     // 上面要留名稱的位置
      }
      this.$ecliptic.setAttribute('viewBox', `0 0 ${W} ${H}`);
      this.$ecliptic.innerHTML = d ? `<path d="${d}" fill="none" stroke="#e0a94a" stroke-width="2" stroke-dasharray="2 4" opacity="0.8"/>` : '';
      return best;
    }
  }

  // 純函式另外掛出來，方便單元測試
  ARView.makeProjection = makeProjection;
  ARView.camDisplayHfov = camDisplayHfov;
  ARView.camLongFov = camLongFov;
  ARView.CAM_FOV_DEFAULT = CAM_FOV_DEFAULT;
  global.ARView = ARView;
})(typeof window !== 'undefined' ? window : globalThis);
