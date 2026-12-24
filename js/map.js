/*
 * map.js — 地圖視角 (Leaflet)
 * ------------------------------------------------------------------
 * 顯示我的位置、無線電站臺、參考山峰；
 * 支援點選目標、點地圖看該處資訊並新增站臺／標註，
 * 並把「我 → 目標」的路徑畫出來，被地形擋住的路段染成紅色。
 *
 * 方向跟隨（像 Google 地圖）：用羅盤方位把整張地圖旋轉成「手機朝向朝上」。
 * Leaflet 本身不支援旋轉；現成外掛 leaflet-rotate 是 GPL-3.0，會讓整個 App
 * 受 GPL 約束，所以這裡自己做：把地圖容器放大到對角線長度、置中，再以
 * CSS 旋轉。旋轉時停用單指拖曳（地圖固定以我為中心，像導航模式），
 * 點擊換算經緯度時把旋轉轉回來；標籤反向旋轉以維持正立可讀。
 */
(function (global) {
  'use strict';

  const Geo = global.Geo;

  const ICONS = {
    me: '📍', station: '📡', peak: '⛰️', marker: '📌',
  };

  // 「我的位置」：藍點 + 手機朝向扇形（像 Google 地圖）。扇形角度由
  // setHeading 直接改 DOM，不重建 icon。
  function meIconHtml() {
    return `<div class="me-loc"><svg class="me-cone" viewBox="-40 -40 80 80" style="display:none">` +
      `<defs><radialGradient id="meConeG" cx="0" cy="0" r="40" gradientUnits="userSpaceOnUse">` +
      `<stop offset="0" stop-color="#2f6fff" stop-opacity=".55"/><stop offset="1" stop-color="#2f6fff" stop-opacity="0"/>` +
      `</radialGradient></defs><path d="M0 0 L-17 -36 A40 40 0 0 1 17 -36 Z" fill="url(#meConeG)"/></svg>` +
      `<i class="me-dot"></i></div>`;
  }

  /** 名稱、圖示可能是別人檔案裡的，寫進 HTML 前一律跳脫 */
  const esc = (s) => (global.UI && UI.esc ? UI.esc(s) : String(s == null ? '' : s));

  function iconHtml(entity, selected) {
    const cls = `mk mk-${entity.type}${selected ? ' mk-sel' : ''}${entity.custom ? ' mk-custom' : ''}`;
    // 自訂標註可自選圖示；其餘依 type 用固定圖示
    const ico = (entity.type === 'marker' && entity.icon) ? entity.icon : (ICONS[entity.type] || '•');
    // 群組色以標籤左側色條呈現
    const style = global.Groups ? ` style="--gc:${Groups.colorOf(entity)}"` : '';
    return `<div class="${cls}"${style}><span class="mk-ico">${esc(ico)}</span>` +
      `<span class="mk-lbl">${esc(entity.name)}</span></div>`;
  }

  // 定位點是圖示的正中央（見 css 的 .mk），名稱往右延伸
  const divIcon = (L, html) => L.divIcon({ className: 'mk-wrap', html, iconSize: null, iconAnchor: [0, 0] });

  /** 標籤擠在一起時誰優先：選取的 > 自己新增的 > 站臺 > 標註 > 山峰 */
  const rankOf = (ent, selected) => (selected ? 5 : ent.type === 'station' ? (ent.custom ? 4 : 3) : ent.type === 'marker' ? 2 : 1);

  /** 標籤寬度估計（px，11px 字）：不實際量測，免得每次重排都要瀏覽器重算版面 */
  const lblWidth = (name) => [...String(name)].reduce((w, c) => w + (c.codePointAt(0) > 0x2e7f ? 11 : 6.5), 12);

  class MapView {
    constructor(elId, handlers = {}, opts = {}) {
      this.h = handlers;
      this.markers = new Map();
      this.pathLayer = null;
      this.coverageLayer = null;
      this.viewshedLayer = null;
      // 地圖是在分頁隱藏（尺寸 0）時建立的，此時任何 fitBounds 都算不準。
      // 等第一次真的顯示出來，再定位到我的位置。
      this._needsInitialView = true;
      this._pendingFit = null;
      this.initialZoom = opts.zoom != null ? opts.zoom : 11;

      const L = global.L;
      this.L = L;
      const c = opts.center || { lat: 23.5, lng: 121.0 };
      // 內建的縮放鈕與版權列放在地圖容器裡，旋轉時會跟著轉歪；
      // 改用 #view-map 上的疊加控制（不旋轉），版權聲明也一併移出去。
      this.map = L.map(elId, { zoomControl: false, attributionControl: false })
        .setView([c.lat, c.lng], this.initialZoom);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(this.map);

      this.$el = document.getElementById(elId);
      this.$view = this.$el.parentElement;            // #view-map（不旋轉的外框）
      this.heading = null;                            // 最近一次羅盤方位（真北）
      this.follow = false;                            // 方向跟隨中
      this._me = null;
      this._hdPending = false;
      this._buildOverlay();
      this._patchClickForRotation();

      // 連點兩下是放大地圖，不是要新增：等一下確認沒有第二下再處理
      let tapTimer = null;
      this.map.on('click', (e) => {
        const p = e.latlng.wrap();
        clearTimeout(tapTimer);
        tapTimer = setTimeout(() => { if (this.h.onMapTap) this.h.onMapTap(p.lat, p.lng); }, 260);
      });
      this.map.on('dblclick', () => clearTimeout(tapTimer));
      this.map.on('zoomend', () => this._declutter());
      window.addEventListener('resize', () => { if (this.follow) this._layoutRotated(); });
    }

    // ---- 疊加控制（不隨地圖旋轉）--------------------------------------------
    _buildOverlay() {
      const ov = document.createElement('div');
      ov.className = 'map-ov';
      ov.innerHTML =
        `<button class="map-btn map-compass" title="方向跟隨：地圖隨手機朝向旋轉">` +
        `<svg viewBox="-20 -20 40 40"><g class="needle">` +
        `<path d="M0 -15 L5 0 L-5 0 Z" fill="#ff4d4d"/><path d="M0 15 L5 0 L-5 0 Z" fill="#e8ecf1"/></g>` +
        `<text y="-12" text-anchor="middle" font-size="7" fill="#fff" class="nlab"></text></svg></button>` +
        `<button class="map-btn map-me" title="回到我的位置">◎</button>` +
        `<button class="map-btn map-zin" title="放大">＋</button>` +
        `<button class="map-btn map-zout" title="縮小">－</button>`;
      this.$view.appendChild(ov);
      const at = document.createElement('div');
      at.className = 'map-attrib';
      at.innerHTML = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
      this.$view.appendChild(at);
      const hint = document.createElement('div');
      hint.className = 'map-follow-hint';
      hint.textContent = '方向跟隨中・拖動地圖可離開';
      this.$view.appendChild(hint);
      const pickHint = document.createElement('div');
      pickHint.className = 'map-pick-hint';
      pickHint.textContent = '👆 點一下地圖上的位置';
      this.$view.appendChild(pickHint);
      const pick = document.createElement('div');
      pick.className = 'map-pick';
      pick.innerHTML = `<button class="mp-x" title="關閉">✕</button><div class="mp-info"></div>` +
        `<div class="mp-btns"><button data-k="station">📡 新增站臺</button>` +
        `<button data-k="marker">📌 新增標註</button></div>`;
      this.$view.appendChild(pick);
      this.$pick = pick;
      this.$pickInfo = pick.querySelector('.mp-info');
      const cov = document.createElement('button');
      cov.className = 'map-cov';
      this.$view.appendChild(cov);
      this.$cov = cov;

      this.$compass = ov.querySelector('.map-compass');
      this.$needle = ov.querySelector('.needle');
      const tap = (el, fn) => (global.UI && UI.bindTap ? UI.bindTap(el, fn) : (el.onclick = fn));
      tap(this.$compass, () => { if (this.h.onCompassTap) this.h.onCompassTap(); });
      tap(ov.querySelector('.map-me'), () => { if (this._me) this.map.setView([this._me.lat, this._me.lng], Math.max(this.map.getZoom(), 13)); });
      tap(ov.querySelector('.map-zin'), () => this.map.zoomIn());
      tap(ov.querySelector('.map-zout'), () => this.map.zoomOut());
      tap(pick.querySelector('.mp-x'), () => this.hidePick());
      tap(cov, () => { if (this.h.onViewshedClear) this.h.onViewshedClear(); });
      pick.querySelectorAll('[data-k]').forEach((b) => tap(b, () => {
        const p = this._pick;
        if (!p) return;
        this.hidePick();
        if (this.h.onPickAdd) this.h.onPickAdd(b.dataset.k, p.lat, p.lng);
      }));

      // 方向跟隨時單指拖動 = 想自己看別處 → 離開跟隨、回到北朝上
      let sx = 0, sy = 0, tracking = false;
      const start = (x, y) => { if (this.follow) { sx = x; sy = y; tracking = true; } };
      const move = (x, y) => {
        if (!tracking || !this.follow) return;
        if (Math.hypot(x - sx, y - sy) > 18) {
          tracking = false;
          this.setFollow(false);
          if (this.h.onFollowExit) this.h.onFollowExit();
        }
      };
      this.$el.addEventListener('touchstart', (e) => { if (e.touches.length === 1) start(e.touches[0].clientX, e.touches[0].clientY); else tracking = false; }, { passive: true });
      this.$el.addEventListener('touchmove', (e) => { if (e.touches.length === 1) move(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
      this.$el.addEventListener('touchend', () => { tracking = false; }, { passive: true });
      this.$el.addEventListener('mousedown', (e) => start(e.clientX, e.clientY));
      window.addEventListener('mousemove', (e) => move(e.clientX, e.clientY));
      window.addEventListener('mouseup', () => { tracking = false; });
    }

    /**
     * 旋轉中點擊地圖時，Leaflet 會用「旋轉後的外接矩形」換算座標而算錯。
     * 這裡把點擊位置相對外框中心反向旋轉回地圖容器座標。
     */
    _patchClickForRotation() {
      const map = this.map, L = this.L;
      const orig = map.mouseEventToContainerPoint.bind(map);
      map.mouseEventToContainerPoint = (e) => {
        if (!this.follow || this.heading == null) return orig(e);
        const r = this.$view.getBoundingClientRect();
        const sx = e.clientX - (r.left + r.width / 2), sy = e.clientY - (r.top + r.height / 2);
        const th = this.heading * Math.PI / 180;
        const x = sx * Math.cos(th) - sy * Math.sin(th);
        const y = sx * Math.sin(th) + sy * Math.cos(th);
        const size = map.getSize();
        return L.point(size.x / 2 + x, size.y / 2 + y);
      };
    }

    /** 方向跟隨的版面：容器放大到對角線長度並置中，旋轉後四角才不會露白 */
    _layoutRotated() {
      const W = this.$view.clientWidth, H = this.$view.clientHeight;
      if (!W || !H) return;
      const D = Math.ceil(Math.hypot(W, H)) + 4;
      const st = this.$el.style;
      st.position = 'absolute';
      st.width = D + 'px'; st.height = D + 'px';
      st.left = ((W - D) / 2) + 'px'; st.top = ((H - D) / 2) + 'px';
      this.map.invalidateSize({ pan: false });
      if (this._me) this.map.setView([this._me.lat, this._me.lng], this.map.getZoom(), { animate: false });
      this._applyHeading();
    }

    /** 開關方向跟隨 */
    setFollow(on) {
      on = !!on;
      if (on === this.follow) return;
      this.follow = on;
      const map = this.map;
      this.$view.classList.toggle('map-rotated', on);
      if (on) {
        map.dragging.disable();
        // 縮放一律以中心（我的位置）為基準，地圖始終以我為中心
        map.options.touchZoom = 'center';
        map.options.scrollWheelZoom = 'center';
        map.options.doubleClickZoom = 'center';
        this._layoutRotated();
      } else {
        const st = this.$el.style;
        st.position = ''; st.width = ''; st.height = ''; st.left = ''; st.top = '';
        st.transform = '';
        this.$el.style.removeProperty('--mk-rot');
        map.options.touchZoom = true;
        map.options.scrollWheelZoom = true;
        map.options.doubleClickZoom = true;
        map.dragging.enable();
        map.invalidateSize({ pan: false });
        if (this._me) map.setView([this._me.lat, this._me.lng], map.getZoom(), { animate: false });
      }
      this._applyHeading();
    }

    /** 收到羅盤方位（真北，度）。同一幀內只套用一次。 */
    setHeading(deg) {
      if (deg == null || !isFinite(deg)) return;
      this.heading = ((deg % 360) + 360) % 360;
      if (this._hdPending) return;
      this._hdPending = true;
      const run = () => { this._hdPending = false; this._applyHeading(); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else setTimeout(run, 16);
    }

    _applyHeading() {
      const h = this.heading;
      // 地圖旋轉：手機朝向 h 轉到畫面正上方 → 整張圖逆時針轉 h
      if (this.follow && h != null) {
        this.$el.style.transform = `rotate(${-h}deg)`;
        this.$el.style.setProperty('--mk-rot', `${h}deg`);   // 標籤反轉回正立
      }
      // 標籤保持正立、圖示跟著地圖轉，彼此的相對位置會變：轉了一段才重排，不必每一幀都算
      const rot = this.follow && h != null ? h : 0;
      if (Math.abs(((rot - (this._lblRot || 0) + 540) % 360) - 180) > 10) this._declutter();
      // 指北針：指向畫面上的「北」
      if (this.$needle) {
        const r = this.follow && h != null ? -h : 0;
        this.$needle.setAttribute('transform', `rotate(${r})`);
      }
      if (this.$compass) this.$compass.classList.toggle('on', this.follow);
      // 我的位置扇形：指向手機朝向（地圖座標下）
      const meM = this.markers.get('me');
      const cone = meM && meM.getElement() && meM.getElement().querySelector('.me-cone');
      if (cone) {
        if (h == null) { cone.style.display = 'none'; }
        else { cone.style.display = 'block'; cone.style.transform = `translate(-50%,-50%) rotate(${h}deg)`; }
      }
    }

    // ---- 點地圖 → 暫時標記＋資訊卡，按了按鈕才真的新增 ----------------------
    get picking() { return !!this._pick || this.$view.classList.contains('map-picking'); }

    /** 提示「點一下地圖上的位置」（從面板的「在地圖上點選」過來時） */
    setPickHint(on) { this.$view.classList.toggle('map-picking', !!on); }

    /** 橘色的暫時標記：開著資訊卡的地點優先，其次是表單正在填的那個地點 */
    _pin() {
      const L = this.L, p = this._pick || this._draft;
      if (!p) {
        if (this._pickMk) this.map.removeLayer(this._pickMk);
        this._pickMk = null;
      } else if (this._pickMk) this._pickMk.setLatLng([p.lat, p.lng]);
      else {
        this._pickMk = L.marker([p.lat, p.lng], {
          interactive: false, zIndexOffset: 2000,
          icon: L.divIcon({ className: 'mk-wrap', html: '<i class="mk-pick"></i>', iconSize: null, iconAnchor: [0, 0] }),
        }).addTo(this.map);
      }
    }

    /** 表單正在填的地點（null = 沒有）。look：地圖開著又看不到那裡時，移過去 */
    setDraft(p, look) {
      this._draft = p;
      this._pin();
      if (p && look && !this.follow && this.$view.classList.contains('on') &&
        !this.map.getBounds().contains([p.lat, p.lng])) this.map.panTo([p.lat, p.lng]);
    }

    showPick(p, html) {
      this.setPickHint(false);
      this._pick = p;
      this._pin();
      this.$pickInfo.innerHTML = html;
      this.$pick.classList.add('on');
      // 別讓卡片蓋住剛點的位置：一般把地圖往上移；方向跟隨時地圖固定以我為中心，改把卡片放上面
      this.$pick.classList.remove('up');
      const dot = this._pickMk.getElement().getBoundingClientRect().top - this.$view.getBoundingClientRect().top;
      const top = this.$pick.offsetTop;
      if (dot > top - 24) {
        if (this.follow) this.$pick.classList.add('up');
        else this.map.panBy([0, dot - Math.max(18, top - 40)]);
      }
    }

    /** 更新資訊卡（海拔查到了）；使用者已點別處或關掉就忽略 */
    setPickInfo(p, html) { if (this._pick === p) this.$pickInfo.innerHTML = html; }

    hidePick() {
      this._pick = null;
      this.$pick.classList.remove('on');
      this._pin();
    }

    /** 選取目標時立刻畫一條「我 → 目標」的方向虛線（地形剖面算好前就有方向感） */
    setTargetLine(me, target) {
      if (this.targetLine) { this.map.removeLayer(this.targetLine); this.targetLine = null; }
      if (!me || !target) return;
      const L = this.L;
      const pts = Geo.samplePath(me, target, 32).map((p) => [p.lat, p.lng]);
      const line = L.polyline(pts, { color: '#ffd36b', weight: 3, opacity: 0.95, dashArray: '8 7', interactive: false });
      const ring = L.circleMarker([target.lat, target.lng], {
        radius: 13, color: '#ffd36b', weight: 3, fill: false, interactive: false,
      });
      this.targetLine = L.layerGroup([line, ring]).addTo(this.map);
    }

    /**
     * 標籤互相蓋住時只留重要的（見 rankOf），其餘先收起來、只留圖示；放大就會出現。
     * 山峰和站臺常擠在一起，全部畫出來誰都看不清楚。
     */
    _declutter() {
      const rot = this.follow && this.heading != null ? this.heading : 0;
      this._lblRot = rot;
      const c = Math.cos(-rot * Math.PI / 180), s = Math.sin(-rot * Math.PI / 180);
      const hit = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
      const boxes = (m) => {
        const p = this.map.latLngToLayerPoint(m.getLatLng());
        const x = p.x * c - p.y * s, y = p.x * s + p.y * c;
        return { m, ico: { l: x - 11, r: x + 11, t: y - 11, b: y + 11 }, lbl: { l: x + 13, r: x + 15 + (m._w || 0), t: y - 10, b: y + 10 } };
      };
      const all = [...this.markers.values()].filter((m) => m._rank).sort((a, b) => b._rank - a._rank).map(boxes);
      const me = this.markers.get('me'), dot = me && boxes(me).ico;     // 我的藍點永遠在最上層
      const shown = [];
      all.forEach((o) => {
        // 重要的疊在上面，所以只會被同級以上的圖示壓到
        const show = o.m._rank === 5 || (!(dot && hit(dot, o.lbl)) && !shown.some((q) => hit(q, o.lbl)) &&
          !all.some((q) => q !== o && q.m._rank >= o.m._rank && hit(q.ico, o.lbl)));
        if (show) shown.push(o.lbl);
        const el = o.m.getElement();
        if (el && el.firstChild) el.firstChild.classList.toggle('mk-nolbl', !show);
      });
    }

    /**
     * 圖示的可點範圍比圖示大（手指才點得到），擠在一起時會互相重疊，
     * 所以點到圖示時選離手指最近的那一個；直接點名稱就是那一個。
     */
    _tapped(id, e) {
      const oe = e.originalEvent, t = oe && oe.target;
      if (!t || !t.closest || t.closest('.mk-lbl') || oe.clientX == null) return id;
      const at = this.map.mouseEventToContainerPoint(oe);      // e.containerPoint 是圖示自己的位置，不是手指的
      let best = id, bd = Infinity;
      for (const [k, m] of this.markers) {
        const d = m._rank ? this.map.latLngToContainerPoint(m.getLatLng()).distanceTo(at) : Infinity;
        if (d < bd) { bd = d; best = k; }
      }
      return best;
    }

    render(state) {
      const L = this.L;
      const hidden = (state.settings && state.settings.hiddenGroups) || [];
      const pins = [...state.stations, ...state.peaks, ...(state.markers || [])];
      const all = [state.me, ...(global.Groups ? Groups.visible(pins, hidden) : pins)];
      const seen = new Set();

      this._me = state.me;
      let moved = false;
      all.forEach((ent) => {
        seen.add(ent.id);
        const isMe = ent.type === 'me', selected = ent.id === state.selectedId;
        const html = isMe ? meIconHtml() : iconHtml(ent, selected), at = [ent.lat, ent.lng];
        let m = this.markers.get(ent.id);
        if (!m) {
          // 不可拖曳：避免在地圖上滑動時誤拖站臺。移動位置請用定位/貼上座標/編輯移動。
          m = L.marker(at, { icon: divIcon(L, html), draggable: false, zIndexOffset: isMe ? 1000 : 0 }).addTo(this.map);
          if (!isMe) {
            m.on('click', (e) => {
              L.DomEvent.stopPropagation(e);
              if (this.h.onSelect) this.h.onSelect(this._tapped(ent.id, e));
            });
          }
          this.markers.set(ent.id, m);
          if (isMe) this._applyHeading();
          moved = true;
        } else {
          if (!m.getLatLng().equals(at)) { m.setLatLng(at); moved = true; }
          // 內容沒變就不換 icon：換 icon 會重建元素，手指按著時點擊會失效
          if (m._html !== html) { m.setIcon(divIcon(L, html)); moved = true; }
        }
        m._html = html;
        if (!isMe) {
          m._w = lblWidth(ent.name);
          m._rank = rankOf(ent, selected);
          m.setZIndexOffset(m._rank * 150);     // 重要的疊在上面，名稱才不會被別的圖示蓋住
        }
      });
      if (this.follow && this._me) {
        const c = this.map.getCenter();
        if (Math.abs(c.lat - this._me.lat) > 1e-6 || Math.abs(c.lng - this._me.lng) > 1e-6) {
          this.map.setView([this._me.lat, this._me.lng], this.map.getZoom(), { animate: false });
        }
      }

      // 移除已不存在的 marker
      for (const [id, m] of this.markers) {
        if (!seen.has(id)) { this.map.removeLayer(m); this.markers.delete(id); moved = true; }
      }
      if (moved) this._declutter();
    }

    /**
     * 畫出「我 → 目標」路徑；analysis 為 Elevation.analyzePath() 結果。
     * fit=false 時不動視野（只是資料更新，或使用者剛在地圖上點選）。
     */
    drawPath(me, target, profile, analysis, fit = true) {
      this.clearPath();
      const L = this.L;
      const latlngs = profile.map((p) => [p.lat, p.lng]);

      // 底線（整段）
      const base = L.polyline(latlngs, { color: '#2f6fff', weight: 3, opacity: 0.9 });
      const layers = [base];

      // 被地形擋住的路段染紅（判定在 Elevation.analyzePath，這裡不另外算）
      let run = [];
      analysis.samples.forEach((s, i) => {
        if (s.blocked) {
          run.push([profile[i].lat, profile[i].lng]);
        } else if (run.length) {
          layers.push(L.polyline(run, { color: '#e23b3b', weight: 6, opacity: 0.95 }));
          run = [];
        }
      });
      if (run.length) layers.push(L.polyline(run, { color: '#e23b3b', weight: 6, opacity: 0.95 }));

      this.pathLayer = L.layerGroup(layers).addTo(this.map);
      if (fit) this._fitOrDefer(L.latLngBounds(latlngs).pad(0.3));
    }

    /** 地圖還沒有實際尺寸時（分頁隱藏中）先記下來，顯示後再套用。 */
    _fitOrDefer(bounds) {
      if (!(this.map.getSize().x > 0)) { this._pendingFit = bounds; return; }
      const me = this._me;
      if (!this.follow || !me) { this.map.fitBounds(bounds); return; }
      // 方向跟隨時地圖固定以我為中心，只調整縮放：不管轉到哪個方向，目標都要在看得到的範圍內
      const L = this.L, b = L.latLngBounds([[me.lat, me.lng]]);
      [bounds.getNorthEast(), bounds.getSouthWest()].forEach((p) => {
        b.extend(p); b.extend([2 * me.lat - p.lat, 2 * me.lng - p.lng]);
      });
      const pad = this.map.getSize().x - Math.min(this.$view.clientWidth, this.$view.clientHeight);
      this.map.setView([me.lat, me.lng], this.map.getBoundsZoom(b, false, L.point(pad, pad)), { animate: false });
    }

    /**
     * 分頁切到地圖時呼叫：重算尺寸。切過來之前使用者選了目標就看那條路徑，
     * 否則「第一次顯示」定位到我的位置；之後再進來沿用目前的視野，不會把他拉走。
     */
    onShown(me) {
      this.map.invalidateSize();
      const first = this._needsInitialView, fit = this._pendingFit;
      this._needsInitialView = false; this._pendingFit = null;
      if (fit) this._fitOrDefer(fit);
      else if (first && me) this.map.setView([me.lat, me.lng], this.initialZoom);
      this._declutter();
    }

    /** 記著「打開地圖要看那條路徑」的約定作廢（換了目標、或我的位置變了） */
    cancelFit() { this._pendingFit = null; }

    clearPath() {
      if (this.pathLayer) { this.map.removeLayer(this.pathLayer); this.pathLayer = null; }
    }

    /**
     * 顯示涵蓋範圍圈。circles = [{lat, lng, radiusM, color}]；傳空陣列即清除。
     */
    setCoverage(circles) {
      if (this.coverageLayer) { this.map.removeLayer(this.coverageLayer); this.coverageLayer = null; }
      if (!circles || !circles.length) return;
      const L = this.L;
      const layers = circles.map((c) =>
        L.circle([c.lat, c.lng], {
          radius: c.radiusM,
          color: c.color || '#35d07f',
          weight: 1,
          fillColor: c.color || '#35d07f',
          fillOpacity: 0.08,
        })
      );
      this.coverageLayer = L.layerGroup(layers).addTo(this.map);
    }

    /**
     * 顯示多顆衛星當前地表位置（星下點）。傳空陣列或 null 即清除。
     * sats = [{id, name, lat, lng, alt(仰角deg)}]
     */
    setSatellites(sats) {
      if (!this.satMarkers) this.satMarkers = new Map();
      const want = new Set((sats || []).map((s) => s.id));
      for (const [id, m] of this.satMarkers) {
        if (!want.has(id)) { this.map.removeLayer(m); this.satMarkers.delete(id); }
      }
      const L = this.L;
      (sats || []).forEach((s) => {
        const html = `<div class="mk mk-sat"><span class="mk-ico">🛰</span>` +
          `<span class="mk-lbl">${esc(s.name)}${s.alt >= 0 ? '（地平線上）' : ''}</span></div>`;
        let m = this.satMarkers.get(s.id);
        if (!m) {
          m = L.marker([s.lat, s.lng], { icon: divIcon(L, html), interactive: false }).addTo(this.map);
          this.satMarkers.set(s.id, m);
        } else {
          m.setLatLng([s.lat, s.lng]);
          if (m._html !== html) m.setIcon(divIcon(L, html));   // 每秒都會來一次，沒變就不重建
        }
        m._html = html;
      });
    }

    /**
     * 顯示地形感知涵蓋多邊形。latlngs = [[lat,lng],...]；傳 null 即清除。
     * name：哪個站臺的，寫在左下角的清除鈕上（按了呼叫 onViewshedClear）。
     */
    setViewshed(latlngs, name = '') {
      const color = '#f5b942';
      if (this.viewshedLayer) { this.map.removeLayer(this.viewshedLayer); this.viewshedLayer = null; }
      this.$cov.classList.toggle('on', !!latlngs && latlngs.length >= 3);
      if (!latlngs || latlngs.length < 3) return;
      this.$cov.textContent = `✕ 清除「${name}」的地形涵蓋（粗估）`;
      const L = this.L;
      this.viewshedLayer = L.polygon(latlngs, {
        color, weight: 2, fillColor: color, fillOpacity: 0.18, dashArray: '4 3',
      }).addTo(this.map);
      this._fitOrDefer(this.viewshedLayer.getBounds().pad(0.2));
    }

    focus(ent) {
      this.cancelFit();
      this.map.panTo([ent.lat, ent.lng]);
    }
  }

  global.MapView = MapView;
})(typeof window !== 'undefined' ? window : globalThis);
