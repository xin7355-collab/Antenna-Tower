/*
 * app.js — 主控制器
 * ------------------------------------------------------------------
 * 管理狀態、串接地圖與 AR 視角、計算直線距離/方位/遮蔽，
 * 並繪製地形剖面圖。
 */
(function (global) {
  'use strict';

  const Geo = global.Geo;
  const Elevation = global.Elevation;
  const S = global.SampleData;
  const esc = UI.esc;        // 名稱、備註可能是別人檔案裡的，寫進 HTML 前一律跳脫

  /** 設定的預設值。載入、匯入只收這裡有的欄位而且型別要對，見 Parse.cleanSettings */
  const defaults = () => ({
    freqMHz: 145.7, obsAntenna: 3, tgtAntenna: 6, k: Geo.K_DEFAULT, withCurvature: true,
    eirpDbm: 37,      // 等效全向輻射功率（約 5 W）
    rxGainDbi: 3,     // 接收天線增益
    rxSensDbm: -110,  // 接收機靈敏度
    showCoverage: false, // 各站臺的無線電視距圈
    showSky: false,   // 天文疊加層
    skyTime: null,    // null=現在；否則 ISO 字串（只在這次使用有效，重開就回到現在）
    starMag: 2.2,     // 顯示星等上限
    showSat: false,   // 衛星（ISS）
    showConstellations: true, // 星座連線（北斗七星等）
    hiddenGroups: [], // 被隱藏的群組 id
    declination: -4.5, // 磁偏角（°，東偏為正）；羅盤讀到的是磁北，台灣約 -4.5
    sats: ['iss'],    // 追蹤中的衛星（js/sats.js 目錄 id 或 norad-XXXXX）
    hfov: 70,         // AR 水平視野角（°，沒開相機時）
    camFov: 68,       // 相機鏡頭「長邊」視角（°）；開相機時畫面視角由它推算，雙指縮放校正的就是它
  });

  const state = {
    me: { ...S.me },
    stations: S.stations.map((s) => ({ ...s })),
    peaks: S.peaks.map((p) => ({ ...p })),
    markers: (S.markers || []).map((m) => ({ ...m })),   // 自訂位置標註
    selectedId: null,
    targetId: null,            // 使用者自己選的地面目標：會存檔，下次開 App 接著用
    satellites: [],            // 即時衛星（ISS）方位仰角
    analysisById: {},          // id -> analyzePath 結果（不含整條剖面的取樣點）
    skyline: null,             // 天際線輪廓 { at, obsAlt, points }
    altFail: new Set(),        // 海拔查過但查不到的 id（不存檔；AR 也用它決定顯示「查詢中」或「未知」）
    settings: defaults(),
  };

  let mapView, arView;
  const LS_KEY = 'vrmap.state.v1';
  // 山體輪廓單獨存：720 個方位 + 遮擋斷點約 100–200 KB，不該在每次存設定時一起重寫
  const SKY_KEY = 'vrmap.skyline.v2';

  /** 所有可選取的地面實體（不含「我的位置」） */
  function allTargets() {
    return [...state.stations, ...state.peaks, ...state.markers];
  }

  function findEntity(id) {
    return [state.me, ...allTargets()].find((e) => e.id === id) || null;
  }

  /** 讓 groups.js 認得資料裡出現的所有群組（含匯入進來的新群組） */
  function learnGroups() {
    if (global.Groups) Groups.learn(allTargets());
  }

  /**
   * 設定我的位置：立即更新畫面，高程與遮蔽在背景補上（不卡 UI）。
   * @param p         { lat, lng, alt }，alt 是 GPS 給的海拔（可省）
   * @param opts.gps  GPS 剛給的，不是自己輸入的　　opts.stay 只差一點點，地圖不要跳過去
   */
  function setMyLocation(p, opts = {}) {
    const me = state.me, stuck = aimHere();
    placeAt(me, p.lat, p.lng);
    // 山上沒有網路就查不到地形高度，仰角會整個算不出來：先用 GPS 的（差個幾十公尺），連上線再換掉
    if (me.alt == null && p.alt != null) { me.alt = Math.round(p.alt); me.altSrc = 'gps'; }
    me.at = Date.now();                     // 哪時候的位置：放久了要提醒
    me.gps = !!opts.gps;                    // 跟著 GPS 走的，人移動了就直接換；自己輸入的要先問
    me.seen = opts.gps ? me.at : null;      // GPS 上次說「人就在這裡」是什麼時候
    keptAt = '';
    reanalyze();
    dropOldSkyline();
    saveState();
    // 地圖對著我；原本和目標同一點、看不出方向的，就把我和目標都放進畫面
    if (!opts.stay) { if (stuck && !autoSel) fitFor = state.selectedId; else mapView.focus(me); }
    if (autoSel) autoPick(); else refreshSelected(true);      // 立刻反應
    fillAltitudes(true);
  }

  /** 山體輪廓只適用算的那個地點：移動超過 300 m 就重畫（以前只是默默消失），只是重新定位一次則留著 */
  function dropOldSkyline() {
    if (!state.skyline || Geo.distance(state.skyline.at, state.me) < 300) return;
    clearSkyline();
    computeSkyline(true);
  }

  // ---- 海拔補查 ----------------------------------------------------------
  // alt = null 代表「還不知道」。以前新項目先填 0 再背景查，查不到就永遠是 0：
  // 看起來像真的在海平面，仰角也跟著算錯，HUD 還會說「已對準」。現在不知道就顯示
  // 「查詢中／未知」，並自動重試（隔一段時間、恢復連線、回到 App），也能手動重查。
  // altSrc 記來源：'dem' 查到的、'user' 自己填的（填 0 也算數，不會被改掉）、'gps' 手機給的（暫用，只有我的位置）。
  const ALT_RETRY_MS = [15000, 60000, 180000];
  const altJobs = new Map();   // id -> 正在查的位置；查到一半被移走，舊結果就作廢
  let altTimer = null, altTry = 0;

  const posKey = (t) => `${t.lat},${t.lng}`;
  // 我的位置沒有欄位可以自己改海拔，沒有來源的就是舊版留下的，可能還是上一個地點的，重查一次
  const wantsAlt = (t) => t.alt == null || (t.type === 'me' && (!t.altSrc || t.altSrc === 'gps'));

  /** 把一個項目放到新位置：舊地點的海拔不能沿用（自己填的，微調座標時保留） */
  function placeAt(t, lat, lng) {
    const tweak = t.altSrc === 'user' && Geo.distance(t, { lat, lng }) < 300;
    t.lat = lat; t.lng = lng;
    if (tweak) return;
    t.alt = null;
    delete t.altSrc;
  }

  /** 匯入或舊版存下的資料：空白、或來源不明的 0（舊版查不到就留 0），都當成還不知道 */
  function adoptAlt(t) {
    const v = t.alt == null || t.alt === '' ? NaN : Number(t.alt);
    t.alt = isFinite(v) && (v !== 0 || t.altSrc) ? v : null;
    return t;
  }

  /**
   * 查海拔，查不到的填 null（不丟例外、最多等 20 秒）。固定用 z13：拿 24 座山的官方高度比對，
   * 平均差 z11 37 m、z12 25 m、z13 20 m，再放大也不會更準，圖磚反而大一倍。
   */
  function lookupAlts(points) {
    const none = points.map(() => null);
    const job = Elevation.fetchElevations(points, { zMin: 13, zMax: 13, maxRetry: 1, tolerateFailures: true })
      .then((r) => r.map((v) => (v != null && isFinite(v) ? Math.round(v) : null)), () => none);
    return Promise.race([job, new Promise((ok) => setTimeout(() => ok(none), 20000))]);
  }

  /** 把所有還不知道海拔的項目補齊。fresh=true：使用者剛做了什麼，重試次數重新算 */
  async function fillAltitudes(fresh) {
    if (fresh) altTry = 0;
    clearTimeout(altTimer);
    const todo = [state.me, ...allTargets()].filter((t) => wantsAlt(t) && altJobs.get(t.id) !== posKey(t));
    if (todo.length) {
      todo.forEach((t) => { altJobs.set(t.id, posKey(t)); state.altFail.delete(t.id); });
      render();
      for (let i = 0; i < todo.length; i += 20) {
        const part = todo.slice(i, i + 20).map((t) => ({ t, key: posKey(t), lat: t.lat, lng: t.lng }));
        const got = await lookupAlts(part);
        let selected = false, found = false;
        part.forEach(({ t, key }, j) => {
          if (altJobs.get(t.id) === key) altJobs.delete(t.id);
          if (!wantsAlt(t) || posKey(t) !== key) return;     // 查的途中自己填了，或又移走了
          if (got[j] != null) { t.alt = got[j]; t.altSrc = 'dem'; found = true; }
          else if (t.alt == null) state.altFail.add(t.id);
          if (got[j] != null && (t.id === state.selectedId || t.type === 'me')) selected = true;
        });
        saveState();
        if (found) reanalyze();
        if (selected) refreshSelected(); else render();
      }
    }
    const left = [state.me, ...allTargets()].some((t) => wantsAlt(t) && !altJobs.has(t.id));
    clearTimeout(altTimer);
    if (left && altTry < ALT_RETRY_MS.length) altTimer = setTimeout(fillAltitudes, ALT_RETRY_MS[altTry++]);
  }

  /**
   * 內容沒變就不重建：手指按著的時候元素被換新，觸控事件會落在已脫離畫面的元素上，點了沒反應。
   */
  function setHtml(el, html) {
    if (el && el._html !== html) { el.innerHTML = html; el._html = html; }
  }

  /** 還不知道海拔時要顯示的字 */
  const altPending = (t) => (state.altFail.has(t.id) ? '海拔未知' : '海拔查詢中…');

  // ---- 本機儲存 ----------------------------------------------------------
  /** 使用者自己建立（或匯入）的群組；內建的不必存 */
  function ownGroups() {
    const used = new Set(allTargets().map(Groups.groupIdOf));
    return Groups.all().filter((g) => !g.builtin && used.has(g.id)).map(({ id, name, color }) => ({ id, name, color }));
  }

  function saveState() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        me: state.me, stations: state.stations, markers: state.markers, settings: state.settings,
        groups: ownGroups(), target: state.targetId,
      }));
    } catch (_) { /* localStorage 可能被停用，忽略 */ }
  }

  /** 群組定義（顏色、名稱）要在資料之前註冊，才會用對顏色 */
  function adoptGroups(list) {
    if (Array.isArray(list)) list.forEach((g) => g && g.id && Groups.register(g.id, g.name, g.color));
  }

  /**
   * 輪廓存起來：重開 App 不必再抓一次圖磚。數值先四捨五入
   * （仰角到 0.001°、距離到 10 m），體積少一半以上，精度遠高於畫面所需。
   */
  function saveSkyline() {
    try {
      const sl = state.skyline;
      if (!sl) { localStorage.removeItem(SKY_KEY); return; }
      const r = (v, k) => (v == null ? null : Math.round(v * k) / k);
      localStorage.setItem(SKY_KEY, JSON.stringify({
        at: sl.at, obsAlt: r(sl.obsAlt, 10), ground: r(sl.ground, 10), step: sl.step,
        rangeKm: sl.rangeKm, coverage: sl.coverage, source: sl.source,
        points: sl.points.map((p) => ({ az: r(p.az, 100), elev: r(p.elev, 1000), dist: r(p.dist, 0.1), ground: r(p.ground, 1) })),
        bp: sl.bp || null,
      }));
    } catch (_) { /* 空間不足或被停用：這次就不存，下次重算 */ }
  }

  /** 不可以跟站臺、標註重複的代號 */
  const reservedIds = () => ['me', ...state.peaks.map((p) => p.id)];

  /** 座標可用？（順便把文字轉成數字；isFinite(null) 是 true，所以要先 parseFloat） */
  const hasPos = (t) => !!t && isFinite(t.lat = parseFloat(t.lat)) && isFinite(t.lng = parseFloat(t.lng)) &&
    Math.abs(t.lat) <= 90 && Math.abs(t.lng) <= 180;

  /**
   * 存檔裡的清單。舊版匯入別人的檔案不檢查，存下來的可能座標壞掉、沒有代號或代號重複；
   * 這裡不擋的話，一筆壞資料就會讓整個 App 打不開，而且每次開都一樣。
   */
  function usable(list, type, others) {
    const ok = list.filter(hasPos).map((t) => ({ ...t, type, name: String(t.name == null ? '' : t.name) || '未命名' }));
    return Parse.mergePlaces([], ok, [...reservedIds(), ...others.map((t) => t.id)]).list;
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (hasPos(d.me)) Object.assign(state.me, d.me);
      if (Array.isArray(d.stations)) {
        state.stations = usable(d.stations, 'station', []);
        // 群組功能加入前存下的站臺沒有 group 欄位，會全部掉進「自訂站臺」。
        // 內建範例站臺（id 對得上）補回原本的地區群組。
        const sample = new Map(S.stations.map((x) => [x.id, x]));
        state.stations.forEach((st) => {
          const src = sample.get(st.id);
          if (src && (st.group == null || st.group === '')) st.group = src.group;
        });
      }
      if (Array.isArray(d.markers)) state.markers = usable(d.markers, 'marker', state.stations);
      adoptGroups(d.groups);
      if (typeof d.target === 'string') state.targetId = d.target;
      S.upgrade([...state.stations, ...state.markers]);      // 舊版範例座標有些差了好幾公里，沒動過的換成正確的
      [state.me, ...state.stations, ...state.markers].forEach(adoptAlt);
      Object.assign(state.settings, Parse.cleanSettings(d.settings, defaults()));
      // 輪廓：新版存在獨立的 key；舊版夾在主狀態裡（96 個方位、沒有遮擋斷點）
      let sl = null;
      try { sl = JSON.parse(localStorage.getItem(SKY_KEY) || 'null'); } catch (_) { sl = null; }
      const legacy = !sl && !!d.skyline;
      if (legacy) sl = d.skyline;
      // 只有在「還站在同一個地方」時才沿用舊輪廓；移動超過 300m 就作廢
      if (sl && sl.at && Array.isArray(sl.points) && Geo.distance(sl.at, state.me) < 300) {
        state.skyline = sl;
        if (legacy) saveSkyline();   // 搬到新 key，主狀態下次存檔就不再夾帶它
      }
    } catch (_) { /* 資料毀損則忽略 */ }
  }

  function render() {
    learnGroups();
    checkViewshed();
    state.placeNote = placeNote();
    mapView.render(state);
    arView.render(state);
    renderPanel();
    renderEditor();
    if (draft.open) renderDraft();
    renderGroupFilter();
    updateCoverage();
  }

  // ---- 站臺編輯器 --------------------------------------------------------
  /** 群組下拉選單的 <option>；最後一項可即時建立新群組 */
  function groupOptionsHtml(selectedId) {
    return Groups.all().map((g) =>
      `<option value="${esc(g.id)}"${g.id === selectedId ? ' selected' : ''}>${esc(g.name)}</option>`
    ).join('') + '<option value="__new__">＋ 新增群組…</option>';
  }

  /** 群組欄位變更：選到「新增群組」就問名稱並即時註冊 */
  async function applyGroupChange(t, sel) {
    if (sel.value === '__new__') {
      const name = await UI.ask('新增群組', '', '例如：南橫線、私人中繼');
      if (!name || !name.trim()) { sel.value = Groups.groupIdOf(t) || ''; return false; }
      Groups.register(name.trim(), name.trim());
      t.group = name.trim();
      sel.innerHTML = groupOptionsHtml(Groups.groupIdOf(t));      // 不重建的話，欄位會停在「＋ 新增群組…」
    } else {
      t.group = sel.value;
    }
    return true;
  }

  /** 把面板捲到某個區塊。scrollIntoView 會連外層一起捲，iOS 上整個畫面會被頂上去 */
  function scrollPanelTo(el) {
    const panel = el && el.closest('.panel');
    if (panel) panel.scrollTop += el.getBoundingClientRect().top - panel.getBoundingClientRect().top - 8;
  }

  /** 看不到全部的時候才捲過去 */
  function reveal(el) {
    const r = el.getBoundingClientRect(), p = el.closest('.panel').getBoundingClientRect();
    if (r.top < p.top || r.bottom > p.bottom) scrollPanelTo(el);
  }

  /**
   * 把編輯器帶到眼前。桌機順便把游標放進名稱欄；手機不要 —— 鍵盤會蓋住內容，
   * 而且 iOS 不會自己離開輸入框，會讓 App 一直以為你在打字。
   */
  function revealEditor() {
    setTimeout(() => {
      const el = document.getElementById('editor');
      scrollPanelTo(el);
      const inp = el.querySelector('input[data-f="name"], input[data-mf="name"]');
      if (inp && !global.matchMedia('(pointer: coarse)').matches) { inp.focus(); inp.select(); }
    }, 60);
  }

  /** 目標的天線離地高（沒填就是預設值；山峰、標註沒有塔）。規則只在 Geo.targetTopAlt 一處 */
  const antOf = (t) => Geo.targetTopAlt({ type: t.type, antenna: t.antenna, alt: 0 }, state.settings.tgtAntenna);

  /** 「採用的高度」說明（海拔已知時） */
  function heightText(t) {
    const top = Math.round(Geo.targetTopAlt(t, state.settings.tgtAntenna));
    return t.type === 'marker' ? `海拔 <b>${top} m</b>`
      : `目前採用高度：<b>${top} m</b>（${Geo.usesTrueAlt(t) ? '真實高度優先' : `海拔 ${t.alt} + 天線 ${antOf(t)}`}）`;
  }

  const listOf = (type) => (type === 'marker' ? state.markers : state.stations);
  const kindOf = (type) => (type === 'marker' ? '標註' : '站臺');
  const apart = (d) => (d < 1 ? '同一點' : `相距 ${Geo.fmtDistance(d)}`);

  /** 編輯器裡的「高度＋離我多遠」說明；海拔不知道時講清楚並給重查 */
  function editorInfo(t) {
    const d = Geo.distance(state.me, t), b = Geo.bearing(state.me, t);
    const where = d < Geo.SAME_PLACE_M ? '就在「我的位置」'
      : `距我 ${Geo.fmtDistance(d)}　·　${Math.round(b)}° ${Geo.compass8(b)}`;
    const same = Parse.lookAlikes(listOf(t.type), t).near, twin = same.find((x) => !x.freqDiffers) || same[0];
    const dup = !twin ? '' : twin.freqDiffers ? `<br>同一個地方還有「${esc(twin.t.name)}」（${twin.t.freqMHz} MHz）`   // 頻率不同是正常的
      : `<br><span class="warn">⚠ 和「${esc(twin.t.name)}」在同一個地方（${apart(twin.d)}），如果是重複的，可以刪掉其中一個</span>`;
    let alt;
    if (Geo.altKnown(t)) alt = heightText(t);
    else if (state.altFail.has(t.id)) {
      alt = '<span class="warn">⚠ 查不到海拔（沒有網路，或地形服務沒回應）。可以自己填，或</span>' +
        '<button data-act="realt" class="mini2">重查海拔</button>';
    } else alt = '⏳ 海拔查詢中…';
    return `${alt}<br>${where}${dup}`;
  }

  /** 就地更新編輯器裡會變的部分；內容沒變就不動，免得按到一半的按鈕被換掉 */
  function updateEditorInfo(el, t) {
    setHtml(el.querySelector('.ed-eff'), editorInfo(t));
    const alt = el.querySelector('[data-f="alt"], [data-mf="alt"]');
    if (alt) alt.placeholder = state.altFail.has(t.id) ? '查不到，可自己填' : '查詢中…';
    const vs = el.querySelector('#ed-viewshed');
    if (vs) vs.textContent = viewshed && viewshed.id === t.id ? '✕ 清除地形涵蓋' : '🗺️ 地形涵蓋（粗估）';
  }

  /** 使用者改了編輯器的欄位：名稱等直接寫入，位置與海拔有連帶動作。共用於站臺與標註 */
  function applyField(t, f, value) {
    const raw = String(value).trim();
    if (f === 'lat' || f === 'lng') {
      // 只有「明確是一整對」時才兩欄一起設：含逗號，或同時有 N/S 與 E/W
      const isPair = /,/.test(raw) || (/[ns]/i.test(raw) && /[ew]/i.test(raw));
      const pair = isPair ? Parse.parseLatLng(raw) : null;
      // 單一數值：有度分秒符號/字母才用 DMS，否則當純小數
      const v = pair ? null : /[°'"nsewNSEW]/.test(raw) ? Parse.parseCoordComponent(raw) : parseFloat(raw);
      if (pair) placeAt(t, pair.lat, pair.lng);
      else if (v != null && isFinite(v) && Math.abs(v) <= (f === 'lat' ? 90 : 180)) {
        placeAt(t, f === 'lat' ? v : t.lat, f === 'lng' ? v : t.lng);
      }
    } else if (f === 'alt') {
      const v = parseFloat(raw);
      if (isFinite(v)) { t.alt = v; t.altSrc = 'user'; state.altFail.delete(t.id); }
      else { t.alt = null; delete t.altSrc; }          // 清空 = 請 App 重查
    } else if (f === 'trueAlt') {
      // 留空＝取消覆蓋，回到「海拔 + 天線」
      if (raw === '') delete t.trueAlt;
      else { const v = parseFloat(raw); if (isFinite(v)) t.trueAlt = v; }
    } else if (f === 'antenna' || f === 'freqMHz') {
      const v = parseFloat(raw);
      if (isFinite(v)) t[f] = v; else delete t[f];     // 清空 = 用預設值
    } else {
      t[f] = f === 'name' ? raw || t.name : value;     // 名稱不可清空，否則清單上只剩一塊空白
    }
    reanalyze();
    saveState();
    refreshSelected();
    fillAltitudes(true);
  }

  /** 貼座標把既有項目移到別處 */
  function bindMove(t, inpId, btnId) {
    const inp = document.getElementById(inpId);
    const go = () => {
      const ll = Parse.parseLatLng(inp.value);
      if (!ll) { UI.alert('沒有移動', Parse.coordProblem(inp.value) || '請先在左邊的欄位貼上新座標。'); return; }
      inp.value = '';
      placeAt(t, ll.lat, ll.lng);
      reanalyze();
      saveState();
      mapView.focus(t);
      select(t.id);
      fillAltitudes(true);
      UI.toast(`已移動「${t.name}」`, 'ok');
    };
    onTap(btnId, go);
    inp.onkeydown = (e) => { if (UI.isEnter(e)) { inp.blur(); go(); } };
  }

  /**
   * 綁面板上的按鈕：手機用 touchend 直接觸發（iOS 獨立模式的合成 click 不可靠）。
   * 先離開輸入框 —— 收起鍵盤，也讓打到一半的欄位存檔，否則換一個項目編輯就遺失了。
   */
  function onTap(el, fn, when) {
    if (typeof el === 'string') el = document.getElementById(el);
    if (!el) return;
    UI.bindTap(el, (e) => {
      const a = document.activeElement;
      if (a && a !== document.body && a.blur) a.blur();
      fn(e);
    }, when);
  }

  function renderEditor() {
    const el = document.getElementById('editor');
    const t = findEntity(state.selectedId);
    if (t && t.type === 'marker') return renderMarkerEditor(el, t);
    if (!t || t.type !== 'station') { el.innerHTML = ''; el.dataset.eid = ''; return; }

    // 同一站臺且編輯器已存在：就地更新欄位值，且「不碰使用者正在編輯的欄位」，
    // 避免背景重繪（衛星/天空每幾秒更新）把你正在輸入的座標沖掉。
    if (el.dataset.eid === t.id && el.querySelector('input[data-f]')) {
      el.querySelectorAll('input[data-f]').forEach((inp) => {
        if (inp === document.activeElement) return; // 正在打字的欄位保持不動
        const f = inp.dataset.f;
        const val = f === 'name' ? t.name
          : (f === 'lat' || f === 'lng') ? Number(t[f]).toFixed(5)
          : (t[f] != null ? t[f] : '');
        if (String(inp.value) !== String(val)) inp.value = val;
      });
      updateEditorInfo(el, t);
      return;
    }

    el.dataset.eid = t.id;
    el.innerHTML =
      `<div class="ed-title">✏️ 編輯站臺</div>` +
      `<div class="ed-grid">` +
      `<label>名稱<input data-f="name" type="text" value="${esc(t.name)}"></label>` +
      `<label>海拔(m)<input data-f="alt" type="number" value="${t.alt != null ? t.alt : ''}"></label>` +
      `<label>天線(m)<input data-f="antenna" type="number" placeholder="預設 ${state.settings.tgtAntenna}" value="${t.antenna != null ? t.antenna : ''}"></label>` +
      `<label>頻率(MHz)<input data-f="freqMHz" type="number" step="0.001" placeholder="預設 ${state.settings.freqMHz}" value="${t.freqMHz || ''}"></label>` +
      `<label>緯度<input data-f="lat" type="number" step="0.0001" value="${t.lat.toFixed(5)}"></label>` +
      `<label>經度<input data-f="lng" type="number" step="0.0001" value="${t.lng.toFixed(5)}"></label>` +
      `<label class="ed-wide">群組<select id="ed-group">${groupOptionsHtml(Groups.groupIdOf(t))}</select></label>` +
      `<label class="ed-wide">目標真實高度(m)　<small>填了就以此為準（覆蓋 海拔+天線）；留空則用 海拔+天線</small>` +
      `<input data-f="trueAlt" type="number" step="1" placeholder="留空＝不使用" value="${t.trueAlt != null && t.trueAlt !== '' ? t.trueAlt : ''}"></label>` +
      `</div>` +
      `<div class="ed-eff"></div>` +
      `<div class="ed-move">` +
      `<input id="ed-movecoord" type="text" placeholder="貼座標把此站臺移過去（如 24.28,121.03）" />` +
      `<button id="ed-movebtn">移動</button></div>` +
      `<div class="ed-btns">` +
      `<button id="ed-viewshed"></button>` +
      `<button id="ed-del" class="danger">刪除此站臺</button></div>` +
      `<div id="ed-vs-status" class="ed-vs-status"></div>`;

    updateEditorInfo(el, t);
    el.querySelectorAll('input[data-f]').forEach((inp) => {
      inp.onchange = () => applyField(t, inp.dataset.f, inp.value);
    });
    const grpSel = document.getElementById('ed-group');
    if (grpSel) grpSel.onchange = async () => {
      if (!await applyGroupChange(t, grpSel)) return;
      showGroupsOf([t]);        // 換到隱藏中的群組就把它打開，否則正在編輯的東西會從畫面上消失
      saveState(); refreshSelected();
    };
    bindMove(t, 'ed-movecoord', 'ed-movebtn');

    onTap('ed-viewshed', () => {
      if (viewshed && viewshed.id === t.id) clearViewshed(); else computeViewshed(t);
    });
    onTap('ed-del', async () => {
      if (!await UI.confirm('刪除站臺', `確定刪除「${t.name}」？此動作無法復原。`, '刪除', true)) return;
      state.stations = state.stations.filter((s) => s.id !== t.id);
      afterDelete(t);
    });
  }

  // ---- 自訂位置標註編輯器 ------------------------------------------------
  // 常用圖示；也可自行輸入任意 emoji。
  const MARKER_ICONS = ['📌', '🚩', '⭐', '🏠', '⛺', '🚗', '🅿️', '🥾', '💧', '⚠️', '📷', '🎯'];

  function renderMarkerEditor(el, t) {
    // 同一標註且已渲染：就地更新，別把正在輸入的欄位沖掉
    if (el.dataset.eid === t.id && el.querySelector('[data-mf]')) {
      el.querySelectorAll('[data-mf]').forEach((inp) => {
        if (inp === document.activeElement) return;
        const f = inp.dataset.mf;
        const val = (f === 'lat' || f === 'lng') ? Number(t[f]).toFixed(5) : (t[f] != null ? t[f] : '');
        if (String(inp.value) !== String(val)) inp.value = val;
      });
      updateEditorInfo(el, t);
      // 目前選用的圖示也要跟著換高亮，否則按了圖示卻看不出哪個被選中
      el.querySelectorAll('.ed-ico').forEach((b) => {
        b.classList.toggle('on', b.dataset.ico === (t.icon || '📌'));
      });
      return;
    }
    el.dataset.eid = t.id;
    el.innerHTML =
      `<div class="ed-title">📌 編輯標註</div>` +
      `<div class="ed-grid">` +
      `<label>名稱<input data-mf="name" type="text" value="${esc(t.name)}"></label>` +
      `<label>圖示<input data-mf="icon" type="text" maxlength="4" value="${esc(t.icon || '📌')}"></label>` +
      `<label>緯度<input data-mf="lat" type="number" step="0.0001" value="${t.lat.toFixed(5)}"></label>` +
      `<label>經度<input data-mf="lng" type="number" step="0.0001" value="${t.lng.toFixed(5)}"></label>` +
      `<label>海拔(m)<input data-mf="alt" type="number" value="${t.alt != null ? t.alt : ''}"></label>` +
      `<label>群組<select id="ed-mgroup">${groupOptionsHtml(Groups.groupIdOf(t))}</select></label>` +
      `<label class="ed-wide">備註<input data-mf="note" type="text" placeholder="例如：空曠、南向無遮蔽" value="${esc(t.note)}"></label>` +
      `</div>` +
      `<div class="ed-icons">${MARKER_ICONS.map((i) =>
        `<button class="ed-ico${i === (t.icon || '📌') ? ' on' : ''}" data-ico="${i}">${i}</button>`).join('')}</div>` +
      `<div class="ed-eff"></div>` +
      `<div class="ed-move">` +
      `<input id="ed-mmovecoord" type="text" placeholder="貼座標把此標註移過去" />` +
      `<button id="ed-mmovebtn">移動</button></div>` +
      `<div class="ed-btns">` +
      `<button id="ed-mdel" class="danger">刪除此標註</button></div>`;

    updateEditorInfo(el, t);
    el.querySelectorAll('[data-mf]').forEach((inp) => {
      inp.onchange = () => applyField(t, inp.dataset.mf, inp.value);
    });
    el.querySelectorAll('.ed-ico').forEach((b) => onTap(b, () => applyField(t, 'icon', b.dataset.ico)));
    const mg = document.getElementById('ed-mgroup');
    if (mg) mg.onchange = async () => {
      if (!await applyGroupChange(t, mg)) return;
      showGroupsOf([t]);
      saveState(); refreshSelected();
    };
    bindMove(t, 'ed-mmovecoord', 'ed-mmovebtn');
    onTap('ed-mdel', async () => {
      if (!await UI.confirm('刪除標註', `確定刪除「${t.name}」？此動作無法復原。`, '刪除', true)) return;
      state.markers = state.markers.filter((m) => m.id !== t.id);
      afterDelete(t);
    });
  }

  function afterDelete(t) {
    delete state.analysisById[t.id];
    state.altFail.delete(t.id);
    saveState();
    select(null);                 // 連同方向線、對準提示、路徑分析一起清掉
    UI.toast(`已刪除「${t.name}」`, 'ok');
  }

  // ---- 群組過濾器 --------------------------------------------------------
  function renderGroupFilter() {
    const el = document.getElementById('group-filter');
    if (!el || !global.Groups) return;
    const counts = new Map();
    allTargets().forEach((t) => {
      const id = Groups.groupIdOf(t);
      counts.set(id, (counts.get(id) || 0) + 1);
    });
    const hidden = state.settings.hiddenGroups || [], n = [...counts.keys()].filter((id) => hidden.includes(id)).length;
    setHtml(document.getElementById('grp-off'), n ? `已隱藏 ${n} 組` : '');
    document.getElementById('btn-showall').hidden = !n;
    const rows = Groups.all()
      .filter((g) => counts.has(g.id))
      .map((g) => {
        const off = hidden.indexOf(g.id) >= 0;
        return `<button class="gf${off ? ' gf-off' : ''}" data-g="${esc(g.id)}" ` +
          `title="${off ? '點一下顯示' : '點一下隱藏'}「${esc(g.name)}」">` +
          `<i style="background:${g.color}"></i>${esc(g.name)}<b>${counts.get(g.id)}</b></button>`;
      });
    setHtml(el, rows.join('') || '<span class="gf-empty">尚無資料</span>');     // 點擊由外層處理，見 bindControls
  }

  function showAllGroups() {
    state.settings.hiddenGroups = [];
    saveState();
    refreshSelected();
    UI.toast('已全部顯示', 'ok');
  }

  function toggleGroup(id) {
    const h = state.settings.hiddenGroups || (state.settings.hiddenGroups = []);
    const i = h.indexOf(id);
    if (i >= 0) h.splice(i, 1); else h.push(id);
    // 選取中的目標若被藏起來，一併取消選取，免得面板還停在看不見的東西上
    const sel = findEntity(state.selectedId);
    saveState();
    if (sel && Groups.isHidden(sel, h)) select(null); else render();
  }

  // 依無線電視距畫各站臺涵蓋圈（假設對方天線高 RX_H 公尺）
  const RX_H = 10;
  function updateCoverage() {
    if (!state.settings.showCoverage) { mapView.setCoverage([]); return; }
    // 海拔還不知道的先不畫：用 0 算出來的圈小得離譜
    const circles = state.stations.filter(Geo.altKnown).map((st) => ({
      lat: st.lat, lng: st.lng,
      radiusM: (Geo.radioHorizonKm(Geo.targetTopAlt(st, state.settings.tgtAntenna)) + Geo.radioHorizonKm(RX_H)) * 1000,
      color: st.id === state.selectedId ? '#2f6fff' : '#35d07f',
    }));
    mapView.setCoverage(circles);
  }

  // ---- 路徑分析 ----------------------------------------------------------
  // 分析過的地形剖面（id → { key, D, ground }）。只記高程，幾百個站臺也不佔什麼記憶體
  const profiles = new Map();
  const pathKey = (t) => `${posKey(state.me)}>${posKey(t)}`;

  /** 路徑分析的條件。兩端的海拔知道就用已知的：地形資料在山頂會偏低，會誤判成被擋 */
  function pathOpts(t) {
    const me = state.me, ant = me.antenna != null ? me.antenna : state.settings.obsAntenna;
    return {
      obsAntenna: ant, tgtAntenna: antOf(t),
      obsTopAlt: Geo.altKnown(me) ? me.alt + ant : null,
      tgtTopAlt: Geo.altKnown(t) ? Geo.targetTopAlt(t, state.settings.tgtAntenna) : null,
      freqMHz: t.freqMHz || state.settings.freqMHz, k: state.settings.k,
    };
  }

  /** 記住結果。整條剖面有上千個取樣點，只有正在畫的那一條需要，其餘只留判定與損耗 */
  function keepAnalysis(t, profile, analysis) {
    const { samples, obstructions, ...rest } = analysis;
    state.analysisById[t.id] = rest;
    profiles.set(t.id, { key: pathKey(t), D: analysis.D,
      ground: Float32Array.from(profile, (p) => (p.ground == null ? NaN : p.ground)) });
  }

  /** 同一條路徑抓過的地形；兩端任何一邊移動過就不能用，回傳 null */
  function keptProfile(t) {
    const p = profiles.get(t.id);
    if (!p || p.key !== pathKey(t)) return null;
    return Geo.samplePath(state.me, t, p.ground.length - 1).map((q, i) => ({
      lat: q.lat, lng: q.lng, dist: q.frac * p.D, ground: isNaN(p.ground[i]) ? null : p.ground[i],
    }));
  }

  /**
   * 海拔、天線、頻率改了：地形不變，分析過的就地重算，不必重抓；移動過的作廢。
   * 以前是全部清掉，改個站臺名稱，整份清單的「通／擋」就都不見了。
   */
  function reanalyze() {
    Object.keys(state.analysisById).forEach((id) => {
      const t = findEntity(id), prof = t && keptProfile(t);
      if (prof) keepAnalysis(t, prof, Elevation.analyzePath(prof, pathOpts(t)));
      else { delete state.analysisById[id]; profiles.delete(id); }
    });
  }

  // ---- 選取目標並計算 ----------------------------------------------------
  let selSeq = 0, fitFor = null;   // fitFor：還沒畫完、畫完要把地圖縮放到看得見整條路徑的目標 id
  let autoSel = false;             // 目前的目標是 App 自己挑的（最近的站臺），不是使用者選的
  let aimed = null;                // 上次把 AR 轉到哪裡
  const SKY_ID = /^(sun$|moon$|pl-|star-|sat-)/;     // 天體與衛星的代號（js/sky.js 與下面的 satTick）

  /** 資料有變（改欄位、海拔查到了）：更新目前選取的目標，但不要把地圖拉走。moved：我移動了 */
  function refreshSelected(moved) {
    if (state.selectedId) select(state.selectedId, { fit: false, refresh: true, moved }); else render();
  }

  /** 接著用上次選的目標；沒有（或已經刪除、被隱藏）就先挑最近的站臺，打開 App 就有東西可看 */
  function autoPick() {
    const seen = Groups.visible(allTargets(), state.settings.hiddenGroups);
    const mine = seen.find((t) => t.id === state.targetId);
    const near = seen.filter((t) => t.type === 'station' && Geo.distance(state.me, t) >= Geo.SAME_PLACE_M)
      .sort((a, b) => Geo.distance(state.me, a) - Geo.distance(state.me, b))[0];
    const t = mine || near;
    select(t ? t.id : null, { auto: !mine, fit: false });
  }

  /** 選取中的天體或衛星不見了（關掉天空、取消勾選）：回到原本的地面目標 */
  function checkSkyTarget() {
    const id = state.selectedId;
    if (id && !findEntity(id) && !arView.skyTarget(id)) autoPick();
  }

  /** 對準用的仰角；任一方的海拔還不知道就回傳 null（算出來的會是錯的） */
  function aimElev(target) {
    if (!Geo.altKnown(target) || !Geo.altKnown(state.me)) return null;
    // 顯示/對準用光學等效地球半徑，跟 AR 標籤與山稜線一致（分析仍用 4/3）
    return Geo.elevationAngle(state.me.alt + (state.me.antenna || 0),
      Geo.targetTopAlt(target, state.settings.tgtAntenna), Geo.distance(state.me, target),
      state.settings.withCurvature, Elevation.K_OPTICAL);
  }

  /** AR 轉向目標（沒開羅盤時）。只是資料更新、而使用者已經自己轉去看別處，就不要拉回來 */
  function turnTo(az, el, force) {
    const now = () => `${arView.heading.toFixed(1)}/${arView.pitch.toFixed(1)}`;
    if (!force && aimed && aimed !== now()) return;
    arView.lookAt(az, Math.max(0, el || 0));
    aimed = now();
  }

  /** 面板上「往哪裡看」那一行 */
  function renderAim() {
    const id = state.selectedId, t = findEntity(id), sky = id && !t ? arView.skyTarget(id) : null;
    const look = (az, el) => `<b>方位 ${Math.round(az) % 360}° ${Geo.compass8(az)}</b>　` +
      (el == null ? '仰角要等海拔查到' : `<b>仰角 ${el.toFixed(1)}°</b>`);
    let html = '';
    if (t && t.type !== 'me') {
      const d = Geo.distance(state.me, t);
      html = d < Geo.SAME_PLACE_M ? (seenHere() ? '📍 你就在這裡，沒有方向可以對準。請選別的目標'
        : '📍 「我的位置」也設在這裡，兩個是同一點，所以沒有方向指標<button data-act="relocate" class="mini2">我不在這裡，用 GPS 定位</button>')
        : `${look(Geo.bearing(state.me, t), aimElev(t))}　距離 ${Geo.fmtDistance(d)}`;
    } else if (sky) html = look(sky.az, sky.alt) + (sky.alt < 0 ? '　現在在地平線下，看不到' : '');
    setHtml(document.getElementById('aim-hint'), html);
    document.getElementById('btn-edit').hidden = !t || (t.type !== 'station' && t.type !== 'marker');
  }

  /** 目標選單下面那一行路徑結果；空字串 = 不顯示 */
  function setBrief(html) {
    setHtml(document.getElementById('aim-path'), html);
    document.getElementById('btn-path').hidden = !html;
  }

  /**
   * @param opts.fit     false = 不要調整地圖視野
   * @param opts.refresh 只是資料更新，不是使用者重新選取；opts.moved = 而且是因為我移動了
   * @param opts.auto    App 自己挑的，不記成使用者的選擇
   */
  async function select(id, opts = {}) {
    const seq = ++selSeq;
    const target = findEntity(id), sky = !target && SKY_ID.test(id || '');
    const real = !!target && target.type !== 'me';
    // 剛選取就遇到資料更新（海拔常比路徑先查到）：沿用還沒完成的那次「調整視野」
    fitFor = opts.fit !== false || fitFor === id ? id : null;
    state.selectedId = target || sky ? id : null;
    if (!opts.refresh) {
      const pick = document.getElementById('target-pick');       // 選單看過沒選，再去點地圖或 AR：要跟著換
      if (document.activeElement === pick) pick.blur();
      autoSel = !!opts.auto;
      if (!opts.auto && !sky) { state.targetId = real ? id : null; saveState(); }
      mapView.clearPath();        // 上一個目標的路徑別留在畫面上，新的要等地形
      mapView.cancelFit();
      clearProfile();
    }
    const here = real && Geo.distance(state.me, target) < Geo.SAME_PLACE_M;   // 就在腳下，沒有方向可對準
    const star = sky ? arView.skyTarget(id) : null;
    if (real && !here) turnTo(Geo.bearing(state.me, target), aimElev(target), !opts.refresh || opts.moved);
    else if (star) turnTo(star.az, star.alt, !opts.refresh || opts.moved);
    mapView.setTargetLine(real ? state.me : null, target);
    render();
    // 選它就是想知道往哪個方向，偏偏和「我的位置」同一點：多半是位置不對，馬上核對，不必等他開羅盤
    if (here && !opts.refresh) checkPlace();

    const info = document.getElementById('los-status');
    if (!real || here) {
      mapView.clearPath();
      clearProfile();
      setBrief('');
      if (here) info.innerHTML = `<span class="warn">「${esc(target.name)}」和「我的位置」是同一點，距離 0、沒有方向，無法分析路徑。` +
        (seenHere() ? '</span>' : '<br>如果你人不在那裡，是「我的位置」還停在這：</span><br><button data-act="relocate" class="mini2">📍 GPS 重新定位</button>');
      else info.textContent = sky ? '選的是天體或衛星，沒有地面路徑可以分析。' : '選一個站臺開始…';
      return;
    }
    const kept = opts.refresh ? keptProfile(target) : null;       // 地形沒變就直接重算，不要閃一下「取得中」
    if (!kept) { info.textContent = '⏳ 取得地形剖面中…'; setBrief('⏳ 路徑分析中…'); }
    try {
      const profile = kept || await Elevation.buildProfile(state.me, target, 96, { maxRetry: 2 });   // 人在等，別重試太久
      if (seq !== selSeq) return;          // 等資料時又選了別的，舊結果不要蓋上去
      const analysis = Elevation.analyzePath(profile, pathOpts(target));
      keepAnalysis(target, profile, analysis);
      mapView.drawPath(state.me, target, profile, analysis, fitFor === id);
      fitFor = null;
      drawProfile({ analysis, name: target.name });
      arView.render(state);
      renderPanel();
      renderLosStatus(analysis);
    } catch (err) {
      if (seq !== selSeq) return;
      clearProfile();
      setBrief('<span class="marg">⚠ 沒有地形資料，看不出有沒有被山擋住</span>');
      info.innerHTML = `<span class="warn">⚠️ 無法取得地形資料：${esc(err.message)}<br>` +
        '距離和方位仍然可以用，但看不出中間有沒有山擋住。</span>';
      // 仍畫出直線（無遮蔽判斷）
      mapView.drawPath(state.me, target, Geo.samplePath(state.me, target, 64), { samples: [] }, fitFor === id);
      fitFor = null;
    }
  }

  // 連結餘裕 (dB)：接收功率 − 靈敏度
  function linkMargin(a) {
    if (!a) return null;
    const rxPower = state.settings.eirpDbm + state.settings.rxGainDbi - a.totalLoss;
    return rxPower - state.settings.rxSensDbm;
  }

  // 排序權重：可通且餘裕大者優先；未分析者排在對應區塊之後。
  function rankScore(t) {
    const a = state.analysisById[t.id];
    if (!a) return -1e9 + -Geo.distance(state.me, t) / 1000; // 未分析：以距離近者略優
    const m = linkMargin(a);
    const base = a.clear ? 3e6 : a.losClear ? 2e6 : 1e6;
    return base + m * 1000;
  }

  function renderLosStatus(a) {
    const info = document.getElementById('los-status');
    const horizon = Geo.radioHorizonKm(a.h1, state.settings.k) + Geo.radioHorizonKm(a.h2, state.settings.k);
    const worst = a.worst;
    const rows = [];
    if (a.clear) {
      rows.push(`<div class="ok">✓ 路徑淨空良好（第一菲涅耳區淨空 ≥ 60%）</div>`);
    } else if (a.losClear) {
      rows.push(`<div class="marg">△ 視線可通，但菲涅耳區未完全淨空（會有繞射損耗）</div>`);
    } else {
      rows.push(`<div class="bad">✗ 中間有山擋住！視線被地形遮蔽</div>`);
    }
    if (worst) {
      rows.push(`<div class="sub">最緊要處：距我 ${Geo.fmtDistance(worst.dist)}，` +
        `地面 ${Math.round(worst.ground)} m，淨空 ${worst.clearance >= 0 ? '+' : ''}${Math.round(worst.clearance)} m` +
        `（菲涅耳比 ${isFinite(worst.ratio) ? worst.ratio.toFixed(2) : '—'}）</div>`);
    }
    // 連結預算
    const sens = state.settings.rxSensDbm;
    const rxPower = state.settings.eirpDbm + state.settings.rxGainDbi - a.totalLoss;
    const margin = linkMargin(a);                   // 連結餘裕 (dB)
    const marginCls = margin >= 10 ? 'ok' : margin >= 0 ? 'marg' : 'bad';
    setBrief((a.clear ? '<span class="ok">✓ 路徑淨空</span>'
      : a.losClear ? '<span class="marg">△ 看得到，但淨空不太夠</span>'
      : `<span class="bad">✗ 被山擋住</span>（${Geo.fmtDistance(worst.dist)} 處高出 ${Math.max(1, Math.round(-worst.clearance))} m）`) +
      `　餘裕 <span class="${marginCls}">${margin >= 0 ? '+' : ''}${margin.toFixed(0)} dB</span>`);
    rows.push(`<div class="sub">路徑損耗：${a.totalLoss.toFixed(1)} dB` +
      `（自由空間 ${a.fspl.toFixed(1)} + 繞射 ${a.diffractionLoss.toFixed(1)}）</div>`);
    if (a.diffractionMulti != null) {
      rows.push(`<div class="sub">繞射：單刃 ${a.diffractionSingle.toFixed(1)} dB / ` +
        `Deygout多刃 ${a.diffractionMulti.toFixed(1)} dB</div>`);
    }
    rows.push(`<div class="sub ${marginCls}">連結餘裕：${margin >= 0 ? '+' : ''}${margin.toFixed(1)} dB` +
      `（接收約 ${rxPower.toFixed(0)} dBm / 靈敏度 ${sens} dBm）</div>`);
    rows.push(`<div class="sub">理論無線電視距上限：約 ${horizon.toFixed(0)} km</div>`);
    info.innerHTML = rows.join('');
  }

  // ---- 地形涵蓋（粗估）---------------------------------------------------
  // 畫好之後，那個站臺要是移走、改了高度、刪掉或隱藏，圖就不對了，要跟著清掉（以前會一直留在地圖上）
  let viewshed = null, computingVs = false;        // viewshed：{ id, key }
  const vsKey = (s) => [s.lat, s.lng, s.alt, s.antenna, s.trueAlt].join('|');

  function clearViewshed() {
    viewshed = null;
    mapView.setViewshed(null);
    renderEditor();
  }

  function checkViewshed() {
    const s = viewshed && state.stations.find((x) => x.id === viewshed.id);
    if (viewshed && (!s || vsKey(s) !== viewshed.key || Groups.isHidden(s, state.settings.hiddenGroups))) clearViewshed();
  }

  async function computeViewshed(station) {
    if (computingVs) return;
    const status = (html) => {
      const el = document.getElementById('ed-vs-status');
      if (el && state.selectedId === station.id) el.innerHTML = html;       // 編輯器可能已經換成別的站臺
    };
    if (!Geo.altKnown(station)) { status('<span class="warn">還不知道這個站臺的海拔，查到或自己填好之後再算。</span>'); return; }
    computingVs = true;
    status('⏳ 計算地形遮蔽中…');
    const key = vsKey(station);
    try {
      const poly = await Elevation.computeCoveragePolygon(station, {
        topAlt: Geo.targetTopAlt(station, state.settings.tgtAntenna),
        rxHeight: RX_H,
        freqMHz: station.freqMHz || state.settings.freqMHz,
        k: state.settings.k,
      });
      if (state.stations.includes(station) && vsKey(station) === key) {
        viewshed = { id: station.id, key };
        mapView.setViewshed(poly, station.name);
        status('<span class="ok">✓ 已畫在地圖上（黃色虛線）。這是沿 24 個方向粗略估計的，要確定通不通請看「路徑分析」。</span>');
        renderEditor();
        showTab('view-map');
      } else status('');
    } catch (err) {
      status(`<span class="warn">⚠️ 沒有算出來：${esc(err.message)}</span>`);
    }
    computingVs = false;
  }

  // ---- 山體輪廓（天際線） ------------------------------------------------
  // 沿著我的位置四周取地形，算出每個方位的稜線仰角，AR 就能把山形畫出來。
  let computingSky = false, dropSky = false;   // dropSky：算到一半按了「清除」，結果不要了
  /** auto：不是使用者按的（我移動了，原本的作廢），算好直接換上，不要把分頁切走 */
  async function computeSkyline(auto) {
    if (computingSky) return;                  // 算到一半移動了，下面會接著重算
    computingSky = true; dropSky = false;
    const from = { lat: state.me.lat, lng: state.me.lng }, moved = () => Geo.distance(from, state.me) >= 300;
    const btn = document.getElementById('btn-skyline');
    const el = document.getElementById('skyline-status');
    if (btn) btn.disabled = true;
    if (el) el.textContent = auto ? '⏳ 位置變了，重畫山形中…' : '⏳ 取地形中…';
    try {
      let retrying = '';
      const sl = await Elevation.computeSkyline({ ...state.me }, {
        eyeHeight: state.me.antenna || 2,
        onProgress: (done, total) => {
          if (dropSky) return;
          const pct = Math.round((done / total) * 100);
          if (el) el.textContent = pct < 90 || retrying
            ? `⏳ 取地形中… ${pct}%${retrying}`
            : `⏳ 計算稜線中… ${pct}%`;
        },
        onRetry: (n, waitMs, status) => {
          retrying = status === 429
            ? `（服務忙碌，${Math.round(waitMs / 1000)} 秒後自動重試 ${n}）`
            : `（連線不順，重試 ${n}）`;
          if (el && !dropSky) el.textContent = `⏳ 取地形中…${retrying}`;
        },
      });
      if (!moved() && !dropSky) {
        adoptSkyline(sl, el);
        if (!auto) showTab('view-ar');
      }
    } catch (err) {
      if (el && !dropSky) el.innerHTML = `<span class="warn">⚠️ 山體輪廓沒有算出來：${esc(err.message)}</span>`;
    }
    if (btn) btn.disabled = false;
    computingSky = false;
    if (moved() && !dropSky) computeSkyline(auto);
  }

  function adoptSkyline(sl, el) {
    state.skyline = sl;
    saveSkyline();        // 存起來，下次開 App 不必再抓一次
    const peaks = Elevation.skylinePeaks(sl.points);
    const range = sl.rangeKm ? `、看到 ${sl.rangeKm} km` : '';
    if (el) el.innerHTML = sl.coverage < 0.999
      ? `<span class="warn">◐ 已畫出部分輪廓（${Math.round(sl.coverage * 100)}% 方位資料完整、` +
        `${peaks.length} 座山頭）。稍後再按一次可補齊剩下的。</span>`
      : `<span class="ok">✓ 已畫出山體輪廓（${sl.points.length} 個方位${range}、` +
        `找到 ${peaks.length} 座山頭）</span>`;
    arView.render(state);
  }

  function clearSkyline() {
    state.skyline = null;
    saveSkyline();
    const el = document.getElementById('skyline-status');
    if (el) el.textContent = '';
    arView.render(state);
  }

  // ---- 一鍵分析全部站臺 --------------------------------------------------
  let analyzing = false;
  async function analyzeAll() {
    if (analyzing) return;
    const prog = document.getElementById('analyze-progress');
    const list = Groups.visible(state.stations, state.settings.hiddenGroups)
      .filter((s) => Geo.distance(state.me, s) >= Geo.SAME_PLACE_M)
      .sort((a, b) => Geo.distance(state.me, a) - Geo.distance(state.me, b));
    if (!list.length) { prog.textContent = '沒有可以分析的站臺'; return; }
    analyzing = true;
    const from = posKey(state.me);
    let done = 0, failed = 0, row = 0, stop = '';
    for (const st of list) {
      prog.textContent = `分析中… ${done + failed + 1}/${list.length}（${st.name}）`;
      const key = pathKey(st);
      try {
        const profile = await Elevation.buildProfile(state.me, st, 96, { maxRetry: 1 });
        row = 0;
        if (posKey(state.me) !== from) { stop = '「我的位置」變了，請再按一次'; break; }
        if (pathKey(st) !== key || !state.stations.includes(st)) continue;      // 途中被移走或刪除
        keepAnalysis(st, profile, Elevation.analyzePath(profile, pathOpts(st)));
        done++;
        renderPanel();
      } catch (err) {
        failed++;
        // 連續兩個都抓不到就是沒網路了；一個一個試完要等好幾分鐘
        if (++row >= 2) { stop = err.message; break; }
      }
    }
    prog.textContent = stop ? `⚠ 分析到一半停下（完成 ${done}/${list.length}）：${stop}`
      : failed ? `完成 ${done} 個，另外 ${failed} 個拿不到地形資料，稍後可以再按一次`
      : `✓ 已分析 ${done} 個站臺，依路徑品質排序`;
    analyzing = false;
  }

  // ---- 資訊面板 ----------------------------------------------------------
  function renderPanel() {
    const listEl = document.getElementById('target-list');
    const visible = Groups.visible(allTargets(), state.settings.hiddenGroups);

    // 找出最佳可通站臺（可通且餘裕最大）
    let best = null, bestM = -Infinity;
    visible.filter((t) => t.type === 'station').forEach((t) => {
      const a = state.analysisById[t.id];
      if (a && a.losClear) { const m = linkMargin(a); if (m > bestM) { bestM = m; best = t.id; } }
    });

    const twins = new Set([...Parse.twinIds(state.stations), ...Parse.twinIds(state.markers)]);

    // 群組內：站臺依路徑品質排序（已分析者），山峰/標註依距離
    const sortInGroup = (a, b) => {
      if (a.type === 'station' && b.type === 'station') return rankScore(b) - rankScore(a);
      if (a.type === 'station') return -1;
      if (b.type === 'station') return 1;
      return Geo.distance(state.me, a) - Geo.distance(state.me, b);
    };

    const rowHtml = (t) => {
      const dist = Geo.distance(state.me, t);
      const brg = Geo.bearing(state.me, t);
      const a = state.analysisById[t.id];
      const badge = a ? (a.clear ? '<b class="b-ok">通</b>' : a.losClear ? '<b class="b-marg">繞</b>' : '<b class="b-bad">擋</b>') : '';
      const star = t.id === best ? '<span class="star" title="最佳可通站臺">⭐</span>' : '';
      const m = a ? linkMargin(a) : null;
      const marginTxt = m != null ? ` · 餘裕 ${m >= 0 ? '+' : ''}${m.toFixed(0)}dB` : '';
      const sel = t.id === state.selectedId ? ' sel' : '';
      const ico = t.type === 'station' ? '📡' : t.type === 'marker' ? (t.icon || '📌') : '⛰️';
      const customCls = t.custom ? ' tgt-custom' : '';
      const customBadge = (t.custom ? '<b class="b-custom">自訂</b>' : '') +
        (twins.has(t.id) ? '<b class="b-marg" title="同一個地方還有另一個">重複？</b>' : '');
      // 「0 m · 0° 北」看起來像壞掉，同一點就直接說；海拔不知道也不要寫成 0
      const where = dist < Geo.SAME_PLACE_M ? '就在「我的位置」'
        : `${Geo.fmtDistance(dist)} · ${Math.round(brg)}° ${Geo.compass8(brg)}`;
      const sub = t.type === 'marker' ? where + (t.note ? ' · ' + t.note : '')
        : `${where} · ` + (Geo.altKnown(t)
          ? `${Math.round(Geo.targetTopAlt(t, state.settings.tgtAntenna))}m${Geo.usesTrueAlt(t) ? '✎' : ''}`
          : altPending(t)) + marginTxt;
      return `<li class="tgt${sel}${customCls}" data-id="${esc(t.id)}">` +
        `<span class="t-ico">${esc(ico)}</span>` +
        `<span class="t-main"><span class="t-name"><b>${esc(t.name)}</b>${badge}${star}${customBadge}</span>` +
        `<small>${esc(sub)}</small></span></li>`;
    };

    const listHtml = Groups.partition(visible).map(({ group, items }) =>
      `<li class="tgt-group"><i style="background:${group.color}"></i>${esc(group.name)}` +
      `<b>${items.length}</b></li>` +
      items.slice().sort(sortInGroup).map(rowHtml).join('')
    ).join('');
    setHtml(listEl, listHtml);
    renderPicker(visible);
    renderAim();

    const me = state.me, doubt = meDoubt();
    document.getElementById('me-coord').textContent = `${me.lat.toFixed(4)}, ${me.lng.toFixed(4)} · ` +
      `${me.alt != null ? `海拔${me.altSrc === 'gps' ? '約' : ''} ${me.alt}m` : altPending(me)} · 天線 ${me.antenna}m` +
      (me.seen ? ` · GPS ${clock(me.seen)}` : me.gps === false ? ' · 自己輸入的' : '');
    document.getElementById('me-warn').textContent = doubt ? doubt[0] : '';
  }

  /** AR 畫面上也要講：開著羅盤的人看的是上面，不會捲下來看「我的位置」那一格 */
  function placeNote() {
    const doubt = meDoubt();
    if (checking) return { t: '📍 正在用 GPS 核對你的位置…', doubt: !!doubt };
    return doubt && { t: doubt[1], warn: true, doubt: true };
  }

  /** 時刻；不是今天的話加上日期 */
  function clock(ms) {
    const d = new Date(ms), hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  // ---- 「我的位置」對不對 --------------------------------------------------
  // 距離、方位、仰角全部從它算起，它錯了就全部都錯，而畫面上看起來只是「怪怪的」。
  const FRESH_H = 12;
  let keptAt = '';                           // 使用者說「就是要從這裡算」的那個位置；重開 App 會再問一次
  let checking = false, noGps = false;       // 核對中、沒有定位權限（這次開著就不再自動問）

  /** GPS 確認過人就在這裡（而且還沒過太久） */
  const seenHere = () => Date.now() - (state.me.seen || 0) < FRESH_H * 3600e3;

  /** 「我的位置」可能不對：[面板上的說明, AR 畫面上的短句]；沒有疑問就回傳 null */
  function meDoubt() {
    const me = state.me, tell = '請按「GPS 定位」更新。', unsure = '⚠ 「我的位置」可能不對，方向會跟著錯';
    if (keptAt === posKey(me)) {
      return ['⚠ 你人不在這裡，方向和距離是從這個位置算的。要換成你站的地方，請按「GPS 定位」。', '⚠ 方向從「我的位置」算，你人不在那裡'];
    }
    if (seenHere()) return null;
    // 自己加的地點、或現在選的目標跟我重疊：多半是「我的位置」被設成了那個地點
    const twin = allTargets().find((t) => (t.custom || t.id === state.selectedId) && Geo.distance(me, t) < Geo.SAME_PLACE_M);
    if (twin) return [`⚠ 和「${twin.name}」是同一點。如果你人不在那裡，${tell}`, unsure];
    if (!me.at && Geo.distance(me, S.me) < 1) return [`⚠ 現在用的是範例位置（臺東），${tell}`, unsure];
    const h = me.at ? (Date.now() - (me.seen || me.at)) / 3600e3 : 0;
    return h < FRESH_H ? null
      : [`⚠ 這是 ${h < 48 ? `${Math.round(h)} 小時` : `${Math.round(h / 24)} 天`}前的位置，如果你已經移動，${tell}`, unsure];
  }

  /** 選的目標就在「我的位置」上：同一點沒有方向，也就沒有指標 */
  function aimHere() {
    const t = findEntity(state.selectedId);
    return !!t && t.type !== 'me' && Geo.distance(state.me, t) < Geo.SAME_PLACE_M;
  }

  /** 核對的結果有變：面板和 AR 上的說明一起換 */
  function showPlace() {
    state.placeNote = placeNote();
    renderPanel();
    arView.render(state);
  }

  /** 對話框開著、正在打字、或表單填到一半：這時候不要跳別的東西出來，也不要重新載入 */
  const engaged = () => !!document.querySelector('.ui-modal') || mapView.picking || draft.open || !!$('paste-coord').value ||
    /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');

  /**
   * 開羅盤就是要對準實景，方向一定要從人站的地方算起，所以順便用 GPS 核對一次；選的目標就在「我的位置」上時
   * 也一樣（select），不然永遠沒有指標。以前只用一行字提醒，結果我的位置一直停在別的站臺：選那個站臺說
   * 「就在你的位置」，選別的方向也不對。
   * 沒有權限或等不到訊號就算了，不要吵人，面板和 AR 上本來就有提醒。
   */
  async function checkPlace() {
    const key = posKey(state.me);
    if (checking || noGps || Date.now() - (state.me.seen || 0) < 10 * 60e3) return;
    checking = true;
    showPlace();
    const p = await gpsFix(120000).catch(() => null);
    checking = false;
    showPlace();
    if (p && posKey(state.me) === key) settlePlace(p, true);
  }

  /**
   * GPS 說的和「我的位置」一不一樣。一樣就記下來、不再提醒；不一樣的話，範例位置和本來就跟著 GPS 的
   * 直接換掉，自己輸入的先問（可能是在家裡研究從某座山看出去的方向）。wait：等他手上的事做完再問
   */
  async function settlePlace(p, wait) {
    const me = state.me, key = posKey(me), d = Geo.distance(me, p), since = Date.now(), fit = Geo.comparePlace(me, p);
    const stuck = aimHere();
    if (fit === 'vague') return;
    // 差一點點：本來就跟著 GPS 的安靜更新；要對準的正是這一點時也是（定位夠準才算數），人站在旁邊就有方向可以指
    const nudge = d > Math.max(30, p.acc) && (me.gps || (stuck && p.acc <= 50));
    if (fit === 'same' && !nudge) {
      me.seen = since;
      keptAt = '';
      saveState();
      refreshSelected();
      return;
    }
    const auto = me.gps || fit === 'same' || (!me.at && Geo.distance(me, S.me) < 1);
    if (!auto && keptAt === key) return;           // 這次開著已經說過不改了，不要再問
    if (!auto) {
      while (wait && engaged()) {
        await new Promise((ok) => setTimeout(ok, 800));
        if (posKey(state.me) !== key || Date.now() - since > 5 * 60e3) return;     // 自己改好了，或拖太久
      }
      const by = stuck ? findEntity(state.selectedId)
        : allTargets().filter((t) => Geo.distance(me, t) < 200).sort((a, b) => Geo.distance(me, a) - Geo.distance(me, b))[0];
      const at = by ? `「${by.name}」` : '';
      const use = await UI.modal({
        title: `你人不在${at || '「我的位置」'}`, stack: true, cancelValue: false,
        body: `「我的位置」現在設在${at || ` ${me.lat.toFixed(4)}, ${me.lng.toFixed(4)}`}${stuck ? '，和你選的目標是同一點，所以沒有方向指標' : ''}。` +
          `GPS 顯示你在離那裡 ${Geo.fmtDistance(d)} 的地方${p.acc > 200 ? `（誤差約 ±${Geo.fmtDistance(p.acc)}）` : ''}。` +
          (stuck ? '改用現在的位置，指標就會出現。' : '方向和距離都從「我的位置」算起，不改的話，畫面會跟你眼前的對不起來。'),
        buttons: [{ label: '改用我現在的位置', value: true, kind: 'primary' },
          { label: at ? `不改，我要看從${at}出發的方向` : '不改，繼續用設定的位置', value: false }],
      });
      if (posKey(state.me) !== key) return;
      if (!use) { keptAt = key; showPlace(); return; }
    }
    setMyLocation(p, { gps: true, stay: fit === 'same' });
    if (fit === 'away') UI.toast(`已換成你現在的位置，誤差約 ±${Geo.fmtDistance(p.acc)}`, p.acc > 200 ? 'warn' : 'ok', 4500);
  }

  /**
   * 最上面的目標選單。清單在面板很下面，在現場換目標要捲很遠；用系統原生的選單，字大又好按。
   * 正開著選的時候不可以動它，iOS 會直接把選單關掉。
   */
  const SHOW_ALL = '*show-all';
  function renderPicker(visible) {
    const el = document.getElementById('target-pick'), id = state.selectedId;
    if (document.activeElement === el) return;
    const sky = id && !findEntity(id) ? arView.skyTarget(id) : null;
    const opt = (t) => {
      const d = Geo.distance(state.me, t);
      return `<option value="${esc(t.id)}">${esc(t.name)}　${d < Geo.SAME_PLACE_M ? '就在這裡'
        : `${Geo.fmtDistance(d)} ${Geo.compass8(Geo.bearing(state.me, t))}`}</option>`;
    };
    const near = (a, b) => Geo.distance(state.me, a) - Geo.distance(state.me, b);
    const off = allTargets().length - visible.length;
    setHtml(el, '<option value="">— 請選擇 —</option>' + (sky ? `<option value="${esc(id)}">${esc(sky.name)}</option>` : '') +
      Groups.partition(visible).map(({ group, items }) =>
        `<optgroup label="${esc(group.name)}">${items.slice().sort(near).map(opt).join('')}</optgroup>`).join('') +
      (off ? `<option value="${SHOW_ALL}">另外 ${off} 個被隱藏了，選這裡全部顯示</option>` : ''));
    el.value = id || '';
  }

  // ---- 地形剖面圖 (canvas) ----------------------------------------------
  let drawn = null;       // 目前畫的是哪一條 { analysis, name }；面板寬度變了（轉橫、分割畫面）要重畫
  function clearProfile() { drawProfile(null); }

  function drawProfile(d) {
    drawn = d;
    const cv = document.getElementById('profile'), ctx = cv.getContext('2d');
    const r = global.devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
    cv.width = Math.round(W * r); cv.height = Math.round(H * r);       // 設定尺寸會順便清空
    if (!d || !W) return;
    ctx.scale(r, r);                                                    // 以下都用 CSS 像素
    const { analysis: a } = d, s = a.samples, SIDE = 12, TOP = 24, FOOT = 10;
    // 上緣要容得下地形（含曲率鼓起）與菲涅耳區，高山才不會被切掉
    const maxH = s.reduce((m, p) => Math.max(m, (p.ground || 0) + p.bulge, p.los + (isFinite(p.fresnel) ? p.fresnel : 0)), 50);
    const x = (dist) => SIDE + (dist / a.D) * (W - 2 * SIDE);
    const y = (h) => H - FOOT - (h / maxH) * (H - TOP - FOOT);
    const area = (style, pts) => {
      ctx.beginPath();
      pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
      ctx.closePath();
      ctx.fillStyle = style;
      ctx.fill();
    };
    ctx.save();
    ctx.beginPath(); ctx.rect(SIDE, 0, W - 2 * SIDE, H - FOOT); ctx.clip();     // 菲涅耳區別畫到海平面以下
    area('#7a5b3a', [[x(0), y(0)], ...s.map((p) => [x(p.dist), y((p.ground || 0) + p.bulge)]), [x(a.D), y(0)]]);
    area('rgba(47,111,255,0.15)', [...s.map((p) => [x(p.dist), y(p.los + p.fresnel)]),
      ...s.slice().reverse().map((p) => [x(p.dist), y(p.los - p.fresnel)])]);
    ctx.restore();

    ctx.strokeStyle = a.losClear ? '#2f6fff' : '#e23b3b';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x(0), y(a.h1)); ctx.lineTo(x(a.D), y(a.h2)); ctx.stroke();

    // 端點標示：目標名稱靠右對齊，太長就截短，不會跑出圖外
    ctx.fillStyle = '#fff';
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText('我', x(0), y(a.h1) - 6);
    let name = [...d.name];
    const room = W - 2 * SIDE - 30, fits = (n) => ctx.measureText(n).width <= room;
    if (!fits(d.name)) { while (name.length > 1 && !fits(name.join('') + '…')) name.pop(); name.push('…'); }
    ctx.textAlign = 'right';
    ctx.fillText(name.join(''), x(a.D), y(a.h2) - 6);
  }

  /** ISO 時間 → datetime-local 欄位要的「當地時間」寫法；null = 現在 = 空白 */
  function localInput(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return new Date(d - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
  }

  // 讓表單欄位反映目前 state（載入/匯入/還原後呼叫）
  function syncControls() {
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const chk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v; };
    const fq = document.getElementById('opt-freq'), mhz = state.settings.freqMHz;
    // 匯入的設定可能是選單裡沒有的頻率：補一個選項，不然會顯示成空白
    if (![...fq.options].some((o) => Number(o.value) === mhz)) fq.add(new Option(`${mhz} MHz`, mhz));
    set('opt-freq', mhz);
    set('opt-ant', state.me.antenna);
    set('opt-eirp', state.settings.eirpDbm);
    set('opt-rxg', state.settings.rxGainDbi);
    set('opt-sens', state.settings.rxSensDbm);
    set('opt-starmag', state.settings.starMag);
    chk('opt-curv', state.settings.withCurvature);
    chk('opt-cov', !!state.settings.showCoverage);
    chk('opt-sky', !!state.settings.showSky);
    chk('opt-sat', !!state.settings.showSat);
    chk('opt-constel', !!state.settings.showConstellations);
    set('opt-decl', state.settings.declination != null ? state.settings.declination : -4.5);
    set('opt-hfov', state.settings.hfov || 70);
    set('opt-camfov', Math.round(state.settings.camFov || 68));
    set('opt-skytime', localInput(state.settings.skyTime));
    arView.setBaseFov(state.settings.hfov);
    arView.refreshCamFov();
    skyTicker();
    satTicker();
  }

  // 天空顯示「現在」時，每 20 秒自動更新一次天體位置
  let skyTimer = null;
  function skyTicker() {
    const live = state.settings.showSky && !state.settings.skyTime;
    if (live && !skyTimer) skyTimer = setInterval(() => { arView.render(state); renderAim(); }, 20000);
    if (!live && skyTimer) { clearInterval(skyTimer); skyTimer = null; }
  }

  // 衛星追蹤：TLE + SGP4 本地傳播（js/sats.js + vendor/satellite）。
  // 勾選的衛星在啟用時抓一次 TLE（快取 12 小時），之後每 5 秒在本地算
  // 方位/仰角 —— 不管勾幾顆都不需要對每顆衛星輪詢網路。
  // ISS 的 TLE 抓不到時退回 wheretheiss 即時 API（僅此一顆有此備援）。
  let satTimer = null, satJustOn = false;
  let satWasUp = {};          // id -> 上一刻是否在地平線上（升起偵測）
  let satPassCache = {};      // id -> { at, me:{lat,lng}, pass }
  let satPrev = null, satPred = null, satFallbackBusy = false;   // ISS 備援用
  let issLive = null;         // ISS 備援最近一次的位置 { at, entry }

  function selectedSatIds() {
    const ids = (state.settings.sats && state.settings.sats.length) ? state.settings.sats : ['iss'];
    return global.Sats ? ids.filter((id) => Sats.entryOf(id)) : ['iss'];
  }

  const passHHMM = (t) => new Date(t).toTimeString().slice(0, 5);
  function passRel(start, now) {
    const mins = Math.round((start - now) / 60000);
    return mins <= 1 ? '即將升起' : mins < 90 ? `約 ${mins} 分鐘後` : `約 ${(mins / 60).toFixed(1)} 小時後`;
  }

  /** 勾選衛星中最快的下一次過境（每顆快取 30 分鐘） */
  function soonestPass(ids, now) {
    let best = null;
    for (const id of ids) {
      const c = satPassCache[id];
      const fresh = c && (now - c.at) < 30 * 60000 && c.pass && c.pass.end > now &&
        Geo.distance(c.me, state.me) < 50000;
      if (!fresh) {
        satPassCache[id] = {
          at: now, me: { lat: state.me.lat, lng: state.me.lng },
          pass: Sats.nextPass(id, state.me, { hours: 24, minEl: 10, from: now }),
        };
      }
      const p = satPassCache[id].pass;
      if (p && p.start > now && (!best || p.start < best.pass.start)) {
        best = { id, name: (Sats.entryOf(id) || {}).name || id, pass: p };
      }
    }
    return best;
  }

  function satTick() {
    if (!state.settings.showSat) return;
    const ids = selectedSatIds();
    const withTle = global.Sats ? ids.filter((id) => Sats.hasTle(id)) : [];
    const now = Date.now();

    const pos = global.Sats ? Sats.positions(withTle, state.me, new Date(now)) : [];
    state.satellites = pos.map((p) => ({
      id: 'sat-' + p.id, satId: p.id, name: '🛰 ' + p.short, fullName: p.name, type: 'sat',
      az: p.az, alt: p.alt, rangeKm: p.rangeKm, subLat: p.subLat, subLng: p.subLng,
      orbit: p.orbit, sunlit: p.sunlit, nakedEye: p.nakedEye,
    }));

    // ISS 備援：有勾但 TLE 真的抓不到（還在抓的時候先等）。新位置要等網路，回來之前先留著上一筆，
    // 不然每一拍都會消失一下，正在對準的人會看到提示閃掉
    if (ids.indexOf('iss') >= 0 && withTle.indexOf('iss') < 0 &&
        (!global.Sats || !Sats.available || Sats.getStatus('iss').state === 'error')) {
      if (issLive && now - issLive.at < 20000) state.satellites.push(issLive.entry);
      fetchISSFallback();
    }

    // 升起偵測（每顆獨立）
    state.satellites.forEach((sx) => {
      if (sx.orbit !== 'GEO' && sx.alt >= 0 && satWasUp[sx.satId] === false && global.UI) {
        UI.toast(`🛰 ${sx.fullName} 升起了！`, 'ok', 5000);
      }
      satWasUp[sx.satId] = sx.alt >= 0;
    });

    const geo = state.satellites.filter((sx) => sx.orbit === 'GEO');
    const leoUp = state.satellites.filter((sx) => sx.orbit !== 'GEO' && sx.alt >= 0)
      .sort((a, b) => b.alt - a.alt);
    const geoUp = geo.filter((sx) => sx.alt >= 0);
    const leoIds = withTle.filter((id) => !state.satellites.some((sx) => sx.satId === id && sx.orbit === 'GEO'));
    const parts = [];
    if (leoUp.length) {
      parts.push('🛰 低軌在地平線上：' + leoUp.map((sx) =>
        `${sx.fullName} 仰角${Math.round(sx.alt)}° ${Geo.compass8(sx.az)}` +
        (sx.nakedEye ? '（✨肉眼可見）' : sx.sunlit === false ? '（地影中，肉眼看不到）' : '')).join('、'));
    } else if (leoIds.length) {
      const nx = soonestPass(leoIds, now);
      parts.push(nx
        ? `🛰 低軌 ${leoIds.length} 顆都在地平線下；最快過境：${nx.name} 約 ${passHHMM(nx.pass.start)}` +
          `（${passRel(nx.pass.start, now)}，最高仰角 ${Math.round(nx.pass.maxEl)}°、方位 ${Math.round(nx.pass.maxAz)}° ${Geo.compass8(nx.pass.maxAz)}` +
          (nx.pass.visible ? '，✨肉眼可見' : nx.pass.sunlit === false ? '，屆時在地影中、肉眼看不到' : nx.pass.dark === false ? '，屆時天還亮、肉眼看不到' : '') + '）'
        : `🛰 低軌 ${leoIds.length} 顆 24 小時內無仰角 10° 以上的過境`);
    }
    if (geoUp.length) {
      parts.push('📡 同步衛星（固定不動）：' + geoUp.map((sx) =>
        `${sx.fullName} 方位${Math.round(sx.az)}° ${Geo.compass8(sx.az)}、仰角${Math.round(sx.alt)}°`).join('、'));
    }
    if (parts.length) setSkyHint(parts.join('　'));
    const best = leoUp[0] || geoUp[0];
    if (satJustOn && state.satellites.length) {       // 軌道資料還沒到就先留著，等有位置再帶他看
      if (best) { showTab('view-ar'); arView.lookAt(best.az, Math.max(0, best.alt)); }
      satJustOn = false;
    }

    if (mapView.setSatellites) {
      mapView.setSatellites(state.satellites.map((sx) => ({
        id: sx.satId, name: (sx.fullName || sx.name).replace('🛰 ', ''), lat: sx.subLat, lng: sx.subLng, alt: sx.alt,
      })));
    }
    arView.render(state);
    renderAim();
  }

  // ---- ISS 備援（wheretheiss 即時 API + 圓軌道近似過境預測）--------------
  function nextPassText(now) {
    if (!satPred) return '';
    const upcoming = satPred.passes.filter((x) => x.end > now);
    const p = upcoming.find((x) => x.maxEl >= 10) || upcoming[0];
    if (!p) return '；未來 12 小時內無過境';
    return `；下次過境約 ${passHHMM(p.start)}（${passRel(p.start, now)}，最高仰角 ${Math.round(p.maxEl)}°、方位 ${Math.round(p.maxAz)}° ${Geo.compass8(p.maxAz)}）`;
  }

  async function fetchISSFallback() {
    if (satFallbackBusy) return;
    satFallbackBusy = true;
    try {
      const j = await Elevation.fetchWithin(10000, 'https://api.wheretheiss.at/v1/satellites/25544', (r) => {
        if (!r.ok) throw new Error('ISS API ' + r.status);
        return r.json();
      });
      if (!state.settings.showSat || selectedSatIds().indexOf('iss') < 0) return;      // 等的時候關掉了
      const la = Sky.lookAngles(state.me, { lat: j.latitude, lng: j.longitude, altKm: j.altitude });
      const entry = {
        id: 'sat-iss', satId: 'iss', name: '🛰 ISS', fullName: 'ISS 國際太空站', type: 'sat',
        az: la.az, alt: la.el, rangeKm: la.rangeKm, subLat: j.latitude, subLng: j.longitude,
      };
      issLive = { at: Date.now(), entry };
      state.satellites = state.satellites.filter((sx) => sx.satId !== 'iss').concat([entry]);

      const cur = { lat: j.latitude, lng: j.longitude, altKm: j.altitude,
        t: j.timestamp ? j.timestamp * 1000 : Date.now() };
      const now = Date.now();
      const stale = !satPred || (now - satPred.at) > 30 * 60000 ||
        Geo.distance(satPred.me, state.me) > 50000 ||
        !satPred.passes.some((p) => p.end > now);
      if (satPrev && satPrev.t < cur.t && stale) {
        satPred = { at: now, me: { lat: state.me.lat, lng: state.me.lng },
          passes: Sky.predictPasses(satPrev, cur, state.me, { hours: 12 }) };
      }
      satPrev = cur;

      // 只有在沒有任何 TLE 衛星接手提示時，才由備援路徑寫提示
      const othersWithTle = global.Sats ? selectedSatIds().filter((id) => id !== 'iss' && Sats.hasTle(id)) : [];
      if (state.settings.showSat && !othersWithTle.length) {
        if (la.el >= 0) {
          setSkyHint(`🛰 ISS 在地平線上！往 方位 ${Math.round(la.az)}° ${Geo.compass8(la.az)}、仰角 ${la.el.toFixed(0)}° 看（距離 ${Math.round(la.rangeKm)} km）`);
          if (satJustOn) { showTab('view-ar'); arView.lookAt(la.az, Math.max(0, la.el)); }
          // 只是升起來了就通知一聲，不要把使用者正在看的地圖或目標換掉
          else if (satWasUp.iss === false) UI.toast('🛰 ISS 國際太空站 升起了！', 'ok', 5000);
          satJustOn = false;
        } else {
          setSkyHint(`🛰 ISS 目前在地平線下（方位 ${Math.round(la.az)}° ${Geo.compass8(la.az)}、仰角 ${la.el.toFixed(0)}°）${nextPassText(now)}`);
          satJustOn = false;
        }
      }
      satWasUp.iss = la.el >= 0;
      if (mapView.setSatellites) {
        mapView.setSatellites(state.satellites.map((sx) => ({
          id: sx.satId, name: (sx.fullName || sx.name).replace('🛰 ', ''), lat: sx.subLat, lng: sx.subLng, alt: sx.alt,
        })));
      }
    } catch (_) {
      if (state.settings.showSat && !state.satellites.length) {
        setSkyHint('🛰 無法取得衛星軌道資料（網路或服務暫時擋住），稍後會自動再試');
      }
    } finally { satFallbackBusy = false; }
    arView.render(state);
    renderAim();
  }

  /** userOn：使用者剛打開（要帶他看），開 App 時沿用上次的設定則不搶畫面 */
  async function satStart(userOn) {
    satJustOn = !!userOn;
    // 位置是本地算的，5 秒一拍很便宜；ISS 備援自己有 in-flight 防護。計時器要先開：
    // 等軌道資料的期間又關掉或再開一次，才不會多出一個停不下來的
    satTimer = setInterval(() => { if (!document.hidden) satTick(); }, 5000);
    setSkyHint('🛰 取得衛星軌道資料中…');
    if (global.Sats && Sats.available) {
      await Sats.ensureTles(selectedSatIds(), { onStatus: () => renderSatList() });
      renderSatList();
    }
    satTick();
  }

  function satTicker(userOn) {
    if (state.settings.showSat && !satTimer) satStart(userOn);
    if (!state.settings.showSat && satTimer) {
      clearInterval(satTimer); satTimer = null; state.satellites = [];
      mapView.setSatellites([]);
      arView.render(state);
    }
  }

  /** 勾選清單變更（衛星開著時重新抓缺的 TLE 並立即重算） */
  function satSelectionChanged() {
    saveState();
    renderSatList();
    satPassCache = {};
    if (!state.settings.showSat || !global.Sats || !Sats.available) return Promise.resolve();
    satTick(); checkSkyTarget();          // 拿掉的馬上消失，不必等別顆的軌道資料
    return Sats.ensureTles(selectedSatIds(), { onStatus: () => renderSatList() })
      .then(() => { renderSatList(); satTick(); });
  }

  // ---- 衛星清單 UI -------------------------------------------------------
  function renderSatList() {
    const el = document.getElementById('sat-list');
    if (!el || !global.Sats) return;
    const sel = new Set(selectedSatIds());
    const customs = [...sel].filter((id) => /^norad-/.test(id));
    const rows = Sats.CATALOG.concat(customs.map((id) => Sats.entryOf(id))).map((e) => {
      const st = Sats.getStatus(e.id);
      const tle = Sats.getTle(e.id);
      const badge = st.state === 'loading' ? '<i class="sat-st">⏳</i>'
        : st.state === 'error' ? '<i class="sat-st warn" title="抓不到軌道資料">✗</i>'
        : tle ? `<i class="sat-st ok" title="軌道資料 ${Math.round((Date.now() - tle.at) / 3600000)} 小時前">✓</i>` : '';
      return `<label class="sat-row"><input type="checkbox" data-sat="${esc(e.id)}"${sel.has(e.id) ? ' checked' : ''}>` +
        `<span class="sat-name">${esc(e.name)}</span><b class="sat-grp">${esc(e.group)}</b>${badge}</label>`;
    });
    setHtml(el, rows.join(''));
    el.onchange = (e) => {
      const id = e.target.dataset.sat, ids = selectedSatIds().filter((x) => x !== id);
      if (e.target.checked) ids.push(id);
      state.settings.sats = ids;
      el._html = null;            // 勾選狀態已經被手動改過，一定要重畫（全部取消時會自動留下 ISS）
      satSelectionChanged();
    };
  }

  // ---- 設定與工具列 ------------------------------------------------------
  function bindControls() {
    document.getElementById('opt-curv').onchange = (e) => { state.settings.withCurvature = e.target.checked; saveState(); refreshSelected(); };
    document.getElementById('opt-cov').onchange = (e) => { state.settings.showCoverage = e.target.checked; saveState(); updateCoverage(); };

    // 目標選單
    const pick = document.getElementById('target-pick');
    pick.onchange = () => { const id = pick.value; pick.blur(); if (id === SHOW_ALL) showAllGroups(); else select(id || null); };
    pick.onblur = () => renderPanel();              // 開著選單時跳過的更新，現在補上
    onTap('btn-path', () => scrollPanelTo(document.querySelector('.los-box')));
    onTap('btn-edit', revealEditor);
    onTap('btn-showall', showAllGroups);
    onTap('group-filter', (e) => toggleGroup(e.target.closest('.gf').dataset.g), (e) => !!e.target.closest('.gf'));

    // 天文層
    document.getElementById('opt-sky').onchange = (e) => {
      state.settings.showSky = e.target.checked;
      saveState(); skyTicker(); render();
      if (e.target.checked) { showTab('view-ar'); faceBestSky(); }
      else { setSkyHint(''); checkSkyTarget(); }
    };
    document.getElementById('opt-skytime').onchange = (e) => {
      state.settings.skyTime = e.target.value ? new Date(e.target.value).toISOString() : null;
      skyTicker(); render();
    };
    onTap('btn-skynow', () => {
      state.settings.skyTime = null;
      document.getElementById('opt-skytime').value = '';
      skyTicker(); render();
    });
    document.getElementById('opt-starmag').onchange = (e) => {
      state.settings.starMag = parseFloat(e.target.value);
      saveState(); render(); checkSkyTarget();
    };
    document.getElementById('opt-constel').onchange = (e) => {
      state.settings.showConstellations = e.target.checked;
      saveState();
      if (e.target.checked && !state.settings.showSky) {
        // 星座畫在天文層上，天空沒開就看不到 —— 直接幫他開起來
        state.settings.showSky = true;
        const sky = document.getElementById('opt-sky');
        if (sky) sky.checked = true;
        skyTicker();
        showTab('view-ar');
        faceBestSky();
      }
      render(); checkSkyTarget();
    };

    // AR 校正：磁偏角 / 視野
    document.getElementById('opt-decl').onchange = (e) => {
      const v = parseFloat(e.target.value);
      state.settings.declination = isFinite(v) ? v : -4.5;
      saveState();
    };
    document.getElementById('opt-hfov').onchange = (e) => {
      const v = parseFloat(e.target.value);
      if (isFinite(v)) { arView.setBaseFov(v); state.settings.hfov = Math.round(arView.baseHfov); e.target.value = state.settings.hfov; saveState(); }
    };
    document.getElementById('opt-camfov').onchange = (e) => {
      const v = parseFloat(e.target.value);
      state.settings.camFov = isFinite(v) ? Math.max(30, Math.min(120, v)) : 68;
      e.target.value = Math.round(state.settings.camFov);
      saveState();
      arView.refreshCamFov();
    };

    // 山體輪廓
    onTap('btn-skyline', () => computeSkyline());
    onTap('btn-skyline-clear', () => { dropSky = true; clearSkyline(); });
    document.getElementById('opt-sat').onchange = (e) => {
      state.settings.showSat = e.target.checked;
      saveState(); satTicker(true); render();
      if (e.target.checked) showTab('view-ar');
      else { setSkyHint(''); checkSkyTarget(); }
    };
    // 衛星清單
    onTap('btn-sat-tw', () => {
      state.settings.sats = ['iss', ...Sats.TAIWAN_IDS];
      satSelectionChanged();
      UI.toast(`已加入台灣在軌衛星 ${Sats.TAIWAN_IDS.length} 顆（AR 只會顯示當下在地平線上的）`, 'ok', 4500);
    });
    onTap('btn-sat-geo', () => {
      const ids = selectedSatIds();
      Sats.GEO_IDS.forEach((id) => { if (ids.indexOf(id) < 0) ids.push(id); });
      state.settings.sats = ids;
      satSelectionChanged();
      UI.toast('已加入同步衛星（ST-2、向日葵9號、Inmarsat）：固定在天空同一位置，24 小時都看得到方向', 'ok', 5000);
    });
    onTap('btn-sat-iss', () => {
      state.settings.sats = ['iss'];
      satSelectionChanged();
    });
    const satInp = document.getElementById('opt-sat-norad');
    const satAdd = async () => {
      const n = parseInt(satInp.value.trim(), 10);
      if (!/^\d{1,9}$/.test(satInp.value.trim()) || !n) {
        UI.alert('還沒加入', '請輸入衛星的 NORAD 編號，只有數字，例如 25544 是國際太空站。');
        return;
      }
      const id = 'norad-' + n, ids = selectedSatIds();
      if (ids.indexOf(id) < 0) ids.push(id);
      state.settings.sats = ids;
      satInp.value = '';
      await satSelectionChanged();
      if (Sats.getStatus(id).state === 'error') {
        UI.alert('抓不到這顆衛星', `查不到 NORAD ${n} 的軌道資料。可能編號打錯、衛星已經不在軌道上，或目前連不上軌道資料服務。`);
      }
    };
    onTap('btn-sat-add', satAdd);
    satInp.onkeydown = (e) => { if (UI.isEnter(e)) { e.preventDefault(); satInp.blur(); satAdd(); } };
    const reselect = () => { reanalyze(); saveState(); refreshSelected(); };
    document.getElementById('opt-freq').onchange = (e) => {
      state.settings.freqMHz = parseFloat(e.target.value) || 145.7;
      reselect();
    };
    document.getElementById('opt-ant').onchange = (e) => {
      state.me.antenna = parseFloat(e.target.value) || 0;
      reselect();
    };
    document.getElementById('opt-eirp').onchange = (e) => { state.settings.eirpDbm = parseFloat(e.target.value) || 0; reselect(); };
    document.getElementById('opt-rxg').onchange = (e) => { state.settings.rxGainDbi = parseFloat(e.target.value) || 0; reselect(); };
    document.getElementById('opt-sens').onchange = (e) => { state.settings.rxSensDbm = parseFloat(e.target.value) || 0; reselect(); };

    // 匯出 / 匯入 / 還原
    onTap('btn-export', exportFile);
    const fileInput = document.getElementById('file-import');
    onTap('btn-import', () => fileInput.click());
    fileInput.onchange = () => {
      const file = fileInput.files[0];
      fileInput.value = '';                  // 同一個檔案改過再選一次也要有反應
      if (file) importFile(file);
    };
    onTap('btn-reset', resetAll);
    onTap('btn-analyze-all', () => analyzeAll());

    // 清單點選：委派到外層、用 touchend 直接觸發（iOS 獨立模式的合成 click 不可靠）
    const tgtOf = (e) => (e.target && e.target.closest ? e.target.closest('.tgt') : null);
    UI.bindTap(document.getElementById('target-list'), (e) => {
      const li = tgtOf(e);
      if (li && li.dataset.id) select(li.dataset.id);
    }, (e) => !!tgtOf(e));

    // 我的位置：GPS，或明確指定座標（跟「新增」分開，以前共用一個輸入框，
    // 按鍵盤的「換行」就會把我的位置搬走，再新增就變成距離 0）
    onTap('btn-locate', locateMe);
    onTap('btn-mecoord', async () => {
      // 這顆按鈕在最上面，想加站臺的人也會按到。貼完才發現不對的話，直接轉去新增，不用重貼
      const v = await UI.modal({
        title: '設定我的位置', input: '', placeholder: '例如 22.755, 121.145', stack: true, cancelValue: null,
        body: '貼上「你人在哪裡」的座標，之後所有距離、方位、仰角都從這裡算起。如果這是站臺的座標，請按「新增成站臺」。',
        check: (x) => (Parse.parseLatLng(x) ? '' : Parse.coordProblem(x) || '請先貼上座標'),
        buttons: [{ label: '設為我的位置', kind: 'primary' }, { label: '新增成站臺', map: (x) => ({ add: x }) }, { label: '取消', value: null }],
      });
      if (v && v.add) { startWith(v.add, 'station'); return; }
      const ll = v && Parse.parseLatLng(v);
      if (!ll) return;
      setMyLocation(ll);
      UI.toast('已更新我的位置', 'ok');
    });
    ['los-status', 'aim-hint'].forEach((id) => onTap(id, locateMe, (e) => !!e.target.closest('[data-act="relocate"]')));
    onTap('editor', () => fillAltitudes(true), (e) => !!e.target.closest('[data-act="realt"]'));

    bindAddForm();

    syncControls();

    document.querySelectorAll('.tab').forEach((b) => onTap(b, () => showTab(b.dataset.view)));
    global.addEventListener('resize', () => drawProfile(drawn));
  }

  /** 切換 AR／地圖分頁 */
  function showTab(id) {
    lowerPanel();
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x.dataset.view === id));
    document.querySelectorAll('.view').forEach((x) => x.classList.toggle('on', x.id === id));
    if (id === 'view-map') setTimeout(() => mapView.onShown(state.me), 60);
    else {
      mapView.hidePick(); mapView.setPickHint(false);      // 離開地圖＝不選了；留著會一直被當成「使用中」
      setTimeout(() => arView.repaint(), 60);
    }
  }

  // ---- 匯出 / 匯入 / 還原 ------------------------------------------------
  async function exportFile() {
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const name = `塔臺對準儀備份_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`;
    const text = JSON.stringify({
      me: state.me, stations: state.stations, markers: state.markers, groups: ownGroups(), settings: state.settings,
    }, null, 2);
    const type = 'application/json';
    // 手機走系統的分享面板：可以存到「檔案」、傳 LINE 或 Email。加入主畫面的 App 沒有下載列，
    // 直接下載會不知道檔案跑到哪裡
    if (arView.touch && navigator.canShare) {
      try {
        const files = [new File([text], name, { type })];
        if (navigator.canShare({ files })) { await navigator.share({ files }); return; }
      } catch (e) {
        if (e && e.name === 'AbortError') return;          // 使用者自己取消
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);   // 馬上收回的話，有些瀏覽器會存到空檔案
  }

  async function importFile(file) {
    let d;
    try {
      // 檔案選單沒有限制類型（見 index.html），照片、影片也選得到；大影片整個讀進來會當掉
      if (/^(image|video|audio)\/|\/pdf$/.test(file.type) || file.size > 20e6) {
        throw new Error('這不是站臺清單。請選「匯出」存下來的備份檔，或 CSV、GPX 檔。');
      }
      d = Parse.parseStations(Parse.decodeText(await file.arrayBuffer()), file.name);
      if (!d.stations.length && !d.markers.length) throw new Error('檔案裡找不到可以用的站臺或標註，或是座標都讀不出來。');
    } catch (err) { UI.alert('匯入失敗', err.message); return; }

    let replace = false;
    if (d.mode === 'replace') {
      // 以前一律整個換掉，匯入別人給的幾個站臺，自己的就全部不見了
      const how = await UI.modal({
        title: '要怎麼匯入？', stack: true, cancelValue: null,
        body: `檔案裡有 ${d.stations.length} 個站臺、${d.markers.length} 個標註。「全部換掉」會刪除你現在的站臺與標註` +
          `${d.me || d.settings ? '，我的位置和設定也會換成檔案裡的' : ''}。`,
        buttons: [{ label: '加到現有資料', value: 'add', kind: 'primary' },
          { label: '全部換掉（還原備份）', value: 'replace', kind: 'danger' }, { label: '取消', value: null }],
      });
      if (!how) return;
      replace = how === 'replace';
    }
    S.upgrade([...d.stations, ...d.markers]);           // 舊備份裡的範例座標也換成正確的，才比得出重複
    adoptGroups(d.groups);
    if (replace) {
      if (d.me) { ['altSrc', 'at', 'gps', 'seen'].forEach((k) => delete state.me[k]); Object.assign(state.me, d.me); }
      if (d.settings) Object.assign(state.settings, Parse.cleanSettings(d.settings, defaults()));
    }
    const idsOf = (list) => list.map((x) => x.id), hadMk = replace ? [] : state.markers, hadSt = replace ? [] : state.stations;
    const st = Parse.mergePlaces(hadSt, d.stations, [...reservedIds(), ...idsOf(hadMk)]);
    const mk = Parse.mergePlaces(hadMk, d.markers, [...reservedIds(), ...idsOf(st.list)]);
    state.stations = st.list; state.markers = mk.list;
    [state.me, ...state.stations, ...state.markers].forEach(adoptAlt);
    // 整份備份自己有記哪些群組要隱藏；其他情況，匯進來的一定要看得到
    if (!replace || !(d.settings && Array.isArray(d.settings.hiddenGroups))) showGroupsOf([...d.stations, ...d.markers]);
    reanalyze();
    state.altFail.clear();
    dropOldSkyline();
    saveState();
    renderSatList();
    syncControls();
    if (replace) { state.targetId = null; autoPick(); mapView.focus(state.me); } else refreshSelected();
    fillAltitudes(true);      // 檔案裡沒寫海拔的，自動補查
    const n = st.added + mk.added, dup = st.dup + mk.dup;
    // 名稱寫法不同、座標差一點點的不會自動略過，但要講，不然清單上同一個站臺會有兩筆
    const twins = [[hadSt, st], [hadMk, mk]].flatMap(([had, now]) => now.list.slice(had.length).filter((t) =>
      Parse.lookAlikes(had.filter((x) => Math.abs(x.lat - t.lat) < 0.002), t).near.some((x) => !x.freqDiffers))).map((t) => `「${t.name}」`);
    const notes = (dup ? `${dup} 筆本來就有，略過。` : '') + (d.skipped ? `${d.skipped} 筆沒有可用的座標，沒有匯入。` : '') +
      (twins.length ? `有 ${twins.length} 筆和原本的在同一個地方，可能重複：${twins.slice(0, 8).join('')}${twins.length > 8 ? '等' : ''}。` : '');
    const done = `${replace ? '已換成檔案裡的' : '已加入'} ${st.added} 個站臺${mk.added ? `、${mk.added} 個標註` : ''}`;
    if (notes || !n) UI.alert(n ? '匯入完成' : '沒有加入任何資料', (n ? done + '。' : '') + notes);
    else UI.toast(done, 'ok');
  }

  /** 這些項目的群組若正被隱藏就打開；不然加了也看不到，等於沒反應 */
  function showGroupsOf(list) {
    const ids = new Set(list.map(Groups.groupIdOf));
    state.settings.hiddenGroups = state.settings.hiddenGroups.filter((x) => !ids.has(x));
  }

  async function resetAll() {
    if (!await UI.confirm('還原為預設資料', '會清除你的站臺、標註、我的位置與所有設定，此動作無法復原。要留底請先按「匯出」。', '還原', true)) return;
    try { localStorage.removeItem(LS_KEY); } catch (_) { /* 被停用就沒有東西可刪 */ }
    state.me = { ...S.me };
    state.stations = S.stations.map((s) => ({ ...s }));
    state.peaks = S.peaks.map((p) => ({ ...p }));
    state.markers = S.markers.map((m) => ({ ...m }));
    state.settings = defaults();
    state.targetId = null;
    reanalyze();
    state.altFail.clear();
    satPassCache = {};
    clearSkyline();
    clearViewshed();
    setSkyHint('');
    renderSatList();
    syncControls();
    autoPick();
    fillAltitudes(true);
  }

  // ---- 天空輔助：切到 AR、自動轉向可見天體、提示方向 --------------------
  function setSkyHint(txt) {
    const el = document.getElementById('sky-hint');
    if (el) el.textContent = txt || '';
  }
  function faceBestSky() {
    if (!state.settings.showSky || !global.Sky || !arView) return;
    const date = state.settings.skyTime ? new Date(state.settings.skyTime) : new Date();
    const objs = Sky.skyObjects(date, state.me.lat, state.me.lng,
      { maxMag: state.settings.starMag != null ? state.settings.starMag : 2.2 });
    const up = objs.filter((o) => o.alt > 3);
    if (!up.length) { setSkyHint('目前沒有明顯天體在地平線以上——試著在「天空」進階裡改「時間」到夜晚。'); return; }
    // 優先：太陽 > 月亮 > 最亮者
    const pick = up.find((o) => o.type === 'sun') || up.find((o) => o.type === 'moon')
      || up.slice().sort((a, b) => (a.mag == null ? 9 : a.mag) - (b.mag == null ? 9 : b.mag))[0];
    arView.lookAt(pick.az, Math.max(0, pick.alt)); // 桌機轉向；手機感測器模式不干預
    setSkyHint(`👉 ${pick.name}：往 方位 ${Math.round(pick.az)}° ${Geo.compass8(pick.az)}、仰角 ${Math.round(pick.alt)}° 看（共 ${up.length} 個天體在地平線上）`);
  }

  // ---- 新增站臺／標註 ----------------------------------------------------
  // 座標一有，名稱、高度等欄位就出現在同一個框裡，填好按「新增」才加進清單，重複的也在這時候提醒。
  // 以前是先新增、再捲到下面另一個框改名稱和高度，使用者反映怪怪的。
  const $ = (id) => document.getElementById(id);
  const ADD_FIELDS = ['paste-coord', 'add-name', 'add-alt', 'add-antenna', 'add-true', 'add-freq', 'add-note'];
  const newDraft = () => ({
    type: 'station', open: false,
    at: null,                 // 看得懂的座標 { lat, lng }
    alt: undefined,           // 地形圖查到的海拔：undefined = 查詢中、null = 查不到
    altMine: false,           // 海拔欄是使用者自己填的
    group: null, icon: MARKER_ICONS[0],
    fit: true,                // 加進去之後地圖要移過去看（在地圖上點的不用）
  });
  let draft = newDraft();     // 正在填、還沒加進清單的項目
  let addTimer = null, formTimer = null;
  let mayRaise = false;       // 離開輸入框之後要不要拉高面板（接著去看地圖就不要）

  /** 接著目前最大的編號往下取；用總數會跳號（第一個就叫「站臺 12」），刪除後還會重複 */
  function nextName(prefix, list) {
    const re = new RegExp(`^${prefix} (\\d+)$`);
    return `${prefix} ${1 + list.reduce((n, x) => Math.max(n, +(re.exec(x.name) || [0, 0])[1]), 0)}`;
  }

  /** 旁邊已知的地點：300 公尺內的山峰，或 100 公尺內的另一種項目（加站臺時看標註，加標註時看站臺） */
  function landmark(p, type) {
    const near = (list, max) => list.map((t) => ({ t, d: Geo.distance(p, t) })).filter((x) => x.d <= max);
    const hit = [...near(state.peaks, 300), ...near(listOf(type === 'marker' ? 'station' : 'marker'), 100)].sort((a, b) => a.d - b.d)[0];
    return hit ? hit.t : null;
  }

  /** 名稱沒填時用什麼：跟座標一起貼上的名稱 > 旁邊已知地點的名稱 > 接著編號 */
  function defaultName() {
    const list = listOf(draft.type), by = draft.at && landmark(draft.at, draft.type);
    return Parse.nameIn($('paste-coord').value) ||
      (by && !list.some((t) => t.name === by.name) ? by.name : nextName(kindOf(draft.type), list));
  }

  /** 一個地點的白話說明：座標、海拔、離我多遠、在誰旁邊（by），以及會讓結果看起來很怪的情況 */
  function placeInfo(p, altTxt, by) {
    const d = Geo.distance(state.me, p), b = Geo.bearing(state.me, p), here = d < Geo.SAME_PLACE_M;
    const warn = here ? (seenHere() ? '你就在這裡，加進去距離會是 0、沒有方向可以對準'
      : '「我的位置」也設在這裡，所以距離會是 0。如果你人不在這裡，請按最上面的「GPS 定位」')
      : d > 1000e3 ? '離你非常遠，請確認座標有沒有貼錯' : '';
    return [`<b>${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</b>`,
      [altTxt, here ? '' : `距我 ${Geo.fmtDistance(d)}　·　${Math.round(b)}° ${Geo.compass8(b)}`,
        by ? `就在「${esc(by.name)}」旁` : ''].filter(Boolean).join('　·　'),
      warn ? `<span class="warn">⚠ ${warn}</span>` : ''].filter(Boolean).join('<br>');
  }

  /** 地圖資訊卡的內容。alt：undefined = 查詢中、null = 查不到 */
  function cardInfo(p, alt) {
    const by = landmark(p), dup = Parse.lookAlikes(state.stations, p).near[0] ||
      Parse.lookAlikes(state.markers, { ...p, type: 'marker' }).near[0];
    return placeInfo(p, alt === undefined ? '海拔查詢中…' : alt === null ? '海拔查不到' : `海拔 ${alt} m`, dup ? null : by) +
      (dup ? `<br><span class="warn">⚠ 這裡已經有「${esc(dup.t.name)}」（${apart(dup.d)}）</span>` : '');
  }

  /** 表單目前的內容 → 一筆站臺或標註（還沒加進清單） */
  function draftEntity() {
    const d = draft, num = (id) => { const v = parseFloat($(id).value); return isFinite(v) ? v : null; };
    const mine = d.altMine ? num('add-alt') : null, alt = mine != null ? mine : d.alt != null ? d.alt : null;
    const t = { id: `${d.type === 'marker' ? 'mk' : 'st'}-${Date.now()}`, type: d.type, group: Groups.groupIdOf(d),
      name: $('add-name').value.trim() || defaultName(), lat: d.at.lat, lng: d.at.lng, alt, custom: true };
    if (alt != null) t.altSrc = mine != null ? 'user' : 'dem';
    if (d.type === 'marker') return { ...t, icon: d.icon, note: $('add-note').value.trim() };
    [['antenna', 'add-antenna'], ['freqMHz', 'add-freq'], ['trueAlt', 'add-true']]
      .forEach(([k, id]) => { if (num(id) != null) t[k] = num(id); });       // 沒填的就用預設值
    return t;
  }

  /** 查到的海拔填進欄位；自己填過、或正在打字時不動它 */
  function showAlt() {
    const inp = $('add-alt'), { alt, altMine } = draft;
    inp.placeholder = alt === undefined ? '查詢中…' : alt === null ? '查不到，可自己填' : `查到 ${alt}`;
    if (!altMine && document.activeElement !== inp) inp.value = alt != null ? alt : '';
  }

  /** 查表單那個地點的海拔。查的途中取消了、或又換了地點，結果就不要 */
  async function lookAlt() {
    const d = draft, p = d.at;
    if (!p) return;
    d.alt = undefined;
    showAlt();
    renderDraft();
    const [alt] = await lookupAlts([p]);
    if (draft !== d || d.at !== p) return;
    d.alt = alt;
    showAlt();
    renderDraft();
  }

  /** 表單裡會跟著內容變的部分：要填哪些欄位、位置說明、重複提醒、採用的高度 */
  function renderDraft() {
    const d = draft, isMk = d.type === 'marker';
    $('add-kind').querySelectorAll('button').forEach((b) => {
      b.classList.toggle('on', b.dataset.kind === d.type);
      b.setAttribute('aria-pressed', b.dataset.kind === d.type);
    });
    $('add-src').hidden = d.open;
    $('add-form').hidden = !d.open;
    if (!d.open) return;
    $('add-form').querySelectorAll('[data-for]').forEach((el) => { el.hidden = el.dataset.for !== d.type; });
    $('add-icons').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.ico === d.icon));
    setHtml($('btn-add'), isMk ? '📌 新增標註' : '📡 新增站臺');
    $('btn-add').dataset.kind = d.type;
    $('add-name').placeholder = `不填就叫「${defaultName()}」`;

    const t = d.at ? draftEntity() : null, by = t && landmark(t, d.type);
    const same = t ? Parse.lookAlikes(listOf(d.type), t) : { near: [], around: [], named: [] };
    const near = same.near.length > 0, [named] = same.named;
    // 標註在附近有別的很正常；同名的那則已經講了，就不用再講一次
    const dups = near ? same.near : isMk || named ? [] : same.around;
    if (t) setHtml($('add-preview'), placeInfo(t, '', by));
    setHtml($('add-dup'), dups.length ? `<span>⚠ ${near ? '這裡' : '附近'}已經有${esc(listDups(dups))}${near ? '' : '，確認一下是不是同一個'}</span>` +
      `<button data-id="${esc(dups[0].t.id)}" class="mini2">編輯原本的</button>` : '');
    setHtml($('add-dupname'), named && !near ? `<span>⚠ 已經有同名的「${esc(named.t.name)}」，在 ${Geo.fmtDistance(named.d)} 外</span>` : '');

    let eff = '';
    if (t && Geo.altKnown(t)) {
      eff = isMk ? '' : heightText(t);
      // 差這麼多，多半是少打或多打一個數字（地形圖在尖的山頭本來就會低個幾十公尺）
      if (d.altMine && d.alt != null && Math.abs(t.alt - d.alt) > 100) {
        eff += `${eff && '<br>'}<span class="warn">⚠ 地形圖上這裡大約是 ${d.alt} m，請確認海拔沒有打錯</span>`;
      }
    } else if (t) {
      eff = d.alt === null ? '<span class="warn">⚠ 查不到海拔（沒有網路，或地形服務沒回應）。可以自己填；不填的話，有網路時會自動補上。</span>' +
        '<button data-act="realt" class="mini2">重查海拔</button>' : '⏳ 海拔查詢中…';
    }
    setHtml($('add-eff'), eff);
  }

  /** 「合歡山台」（相距 12 m、145.64 MHz）、… 最多列三個 */
  function listDups(hits) {
    return hits.slice(0, 3).map(({ t, d }) => `「${t.name}」（${apart(d)}${t.freqMHz ? `、${t.freqMHz} MHz` : ''}）`).join('、') +
      (hits.length > 3 ? `等 ${hits.length} 個` : '');
  }

  const fillGroups = () => { $('add-group').innerHTML = groupOptionsHtml(Groups.groupIdOf(draft)); };

  /** 座標欄有變動：看得懂就打開表單；已經開著就只換地點，填好的名稱、高度都留著 */
  function onCoord(fromMap) {
    const raw = $('paste-coord').value, p = Parse.parseLatLng(raw), d = draft, was = d.at;
    clearTimeout(addTimer);
    if (p && !d.open) {
      d.open = true;
      $('add-antenna').value = state.settings.tgtAntenna;
      $('add-freq').value = state.settings.freqMHz;
      fillGroups();
    }
    d.at = p && was && p.lat === was.lat && p.lng === was.lng ? was : p;
    if (d.at !== was) { d.alt = undefined; d.fit = !fromMap; showAlt(); }
    mapView.setDraft(d.at);
    if (!d.at) {
      const why = Parse.coordProblem(raw);
      setHtml($('add-preview'), raw.trim() ? '…' : d.open ? '座標是空的。貼上新的座標，下面填好的會接著用'
        : '貼上座標後，名稱、高度等欄位會出現在這裡。也可以連名稱一起貼，如「合歡山 24.142, 121.272」');
      // 還在打字時別急著說看不懂
      if (why) addTimer = setTimeout(() => setHtml($('add-preview'), `<span class="warn">✗ ${esc(why)}</span>`), 700);
    } else if (d.alt === undefined) addTimer = setTimeout(lookAlt, 250);
    renderDraft();
  }

  /** 座標是從別處來的（GPS、地圖上點的、設定我的位置時貼的）：填進座標欄，打開表單 */
  function startWith(text, type, fromMap) {
    if (type) draft.type = type;
    if (draft.open) fillGroups();
    $('paste-coord').value = text;
    onCoord(fromMap);
    showForm();
  }

  const coordText = (p) => `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`;

  /** 讓整張表單看得到：直拿手機時把面板拉高（見 css 的 .adding），再捲到新增這一框 */
  function showForm() {
    if (!draft.open) return;
    document.querySelector('.stage').classList.add('adding');
    const box = $('add-box'), tall = getComputedStyle(box.closest('.panel')).position === 'absolute';
    if (tall) scrollPanelTo(box); else reveal(box);
    mapView.setDraft(draft.at, draft.fit);
  }

  function lowerPanel() {
    mayRaise = false;
    document.querySelector('.stage').classList.remove('adding');
  }

  /** 收起表單並清空：新增完、取消，或把座標刪掉了 */
  function closeForm() {
    draft = newDraft();
    ADD_FIELDS.forEach((id) => { $(id).value = ''; });
    lowerPanel();
    onCoord();
  }

  /** 按下「新增」。這裡已經有、或名稱一樣的，先問清楚再加 */
  async function addDraft() {
    if (!draft.at) { UI.alert('還沒新增', Parse.coordProblem($('paste-coord').value) || '請先貼上座標。'); return; }
    const kind = kindOf(draft.type), same = Parse.lookAlikes(listOf(draft.type), draftEntity());
    const near = same.near.length > 0, hit = same.near[0] || (draft.type === 'station' && same.named[0]);   // 標註同名很正常（水源、停車場）
    if (hit) {
      const how = await UI.modal({
        title: near ? `這裡已經有${kind}了` : `已經有同名的${kind}`, stack: true, cancelValue: null,
        body: near ? `${listDups(same.near)}。要再加一個嗎？`
          : `「${hit.t.name}」在 ${Geo.fmtDistance(hit.d)} 外，${same.around.includes(hit) ? '很可能是同一個。' : '名稱一樣的話，清單和畫面上會分不出來。'}`,
        buttons: [{ label: `編輯原本的「${hit.t.name}」`, value: 'edit', kind: 'primary' },
          { label: '還是要新增', value: 'add' }, { label: near ? '取消' : '回去改名稱', value: null }],
      });
      if (how === 'edit') { closeForm(); editPlace(hit.t); }
      if (how !== 'add') return;
    }
    const t = draftEntity(), { fit } = draft;      // 對話框開著的時候，海拔可能剛好查到
    closeForm();
    addPlace(t, { fit });
  }

  /** 加進清單並選為目標。opts.fit false = 在地圖上點的，別把剛剛看好的畫面拉走 */
  function addPlace(t, opts) {
    listOf(t.type).push(t);
    mapView.hidePick();           // 從面板新增時，地圖上可能還開著另一個地點的卡片
    showGroupsOf([t]);
    saveState();
    if (opts.fit !== false) mapView.focus(t);
    select(t.id, opts);
    fillAltitudes(true);
    reveal(document.querySelector('.aim-box'));    // 新目標的方位、仰角就在這裡，下面可以接著加下一個
    const d = Geo.distance(state.me, t);
    UI.toast(`已新增「${t.name}」，` + (d < Geo.SAME_PLACE_M ? '就在「我的位置」' : `距我 ${Geo.fmtDistance(d)}`), 'ok');
  }

  /** 選取一個既有項目並打開編輯 */
  function editPlace(t) {
    showGroupsOf([t]);
    select(t.id);
    revealEditor();
  }

  function pickOnMap() {
    showTab('view-map');
    mapView.setPickHint(true);
  }

  function bindAddForm() {
    const inp = $('paste-coord'), touch = global.matchMedia('(pointer: coarse)');
    // 座標打完了：手機收鍵盤，剛出現的欄位才看得到；電腦直接跳到名稱
    const done = () => {
      if (draft.at && !touch.matches) { showForm(); $('add-name').focus(); } else inp.blur();
    };
    inp.oninput = () => onCoord();
    inp.onpaste = () => setTimeout(() => { if (draft.at) done(); }, 0);
    ADD_FIELDS.forEach((id) => {                   // 換行只收鍵盤，不會直接新增
      $(id).onkeydown = (e) => { if (UI.isEnter(e)) { e.preventDefault(); if (id === 'paste-coord') done(); else $(id).blur(); } };
    });
    // 鍵盤收起來之後才拉高面板。打字途中不可以動版面：iOS 照原本的位置捲動，畫面會跳掉
    $('add-box').addEventListener('focusout', () => {
      clearTimeout(formTimer);
      mayRaise = true;
      formTimer = setTimeout(() => {
        const a = document.activeElement;
        if (!draft.open || (a && /^(INPUT|SELECT)$/.test(a.tagName))) return;
        const typed = draft.altMine || ['add-name', 'add-true', 'add-note'].some((id) => $(id).value.trim());
        if (!inp.value.trim() && !typed) closeForm();          // 只是清掉座標要重貼的，填好的名稱、高度先留著
        else if (mayRaise && touch.matches && !$('add-box').closest('.adding')) showForm();     // 已經拉高就別再捲，會跳回最上面
      }, 60);
    });
    $('add-alt').oninput = () => { draft.altMine = $('add-alt').value.trim() !== ''; renderDraft(); };
    $('add-alt').onblur = showAlt;                 // 清空 = 用查到的，填回來給他看
    ['add-name', 'add-antenna', 'add-true'].forEach((id) => { $(id).oninput = renderDraft; });
    $('add-group').onchange = () => applyGroupChange(draft, $('add-group'));

    $('add-icons').innerHTML = MARKER_ICONS.map((i) => `<button class="ed-ico" data-ico="${i}">${i}</button>`).join('');
    $('add-icons').querySelectorAll('button').forEach((b) => onTap(b, () => { draft.icon = b.dataset.ico; renderDraft(); }));
    $('add-kind').querySelectorAll('button').forEach((b) => onTap(b, () => {
      draft.type = b.dataset.kind;
      if (draft.open) fillGroups();
      renderDraft();
    }));
    onTap('btn-pickmap', pickOnMap);
    onTap('btn-fillgps', async () => {
      const p = await locate($('btn-fillgps'));
      if (!p) return;
      await settlePlace(p);                        // 都知道人在哪裡了，「我的位置」不對就順便改，不然會顯示離我好幾十公里
      startWith(coordText(p));
    });
    onTap('add-dup', (e) => {
      const t = findEntity(e.target.closest('[data-id]').dataset.id);
      closeForm();
      if (t) editPlace(t);
    }, (e) => !!e.target.closest('[data-id]'));
    onTap('add-eff', lookAlt, (e) => !!e.target.closest('[data-act="realt"]'));
    onTap('btn-addcancel', closeForm);
    onTap('btn-add', addDraft);
    onCoord();
  }

  // ---- 定位 --------------------------------------------------------------
  /** 跟手機要一次 GPS 位置 { lat, lng, acc, alt }，不碰畫面。拿不到就丟出 { code }：1 = 沒有權限、0 = 不支援 */
  function gpsFix(limit) {
    return new Promise((ok, no) => {
      if (!navigator.geolocation) { no({ code: 0 }); return; }
      // 有些情況（例如權限視窗被關掉）成功和失敗都不會回報，不可以一直等下去
      const guard = setTimeout(() => no({ code: 3 }), limit);
      navigator.geolocation.getCurrentPosition(
        ({ coords: c }) => { clearTimeout(guard); noGps = false; ok({ lat: c.latitude, lng: c.longitude, acc: c.accuracy, alt: c.altitude }); },
        (err) => { clearTimeout(guard); noGps = !!err && err.code === 1; no(err || {}); },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 });
    });
  }

  /** 使用者按了定位的按鈕：等待時按鈕寫「定位中」，失敗會說明原因並回傳 null */
  async function locate(btn) {
    if (btn.disabled) return null;
    const label = btn.textContent;
    let p = null, why = null;
    btn.disabled = true; btn.textContent = '定位中…';
    try { p = await gpsFix(40000); } catch (err) { why = err; }
    btn.disabled = false; btn.textContent = label;
    if (why) UI.alert('定位失敗', why.code === 0 ? '這個瀏覽器不支援定位，請改用貼上座標。' : why.code === 1
      ? '沒有位置權限。iPhone 請到「設定 → 隱私權與安全性 → 定位服務」，把「Safari 網站」（若有列出「塔臺對準儀」也一樣）設為「使用 App 期間」並開啟「精確位置」，再回來按一次。'
      : '等不到定位訊號。請到戶外或窗邊再試一次，或改用貼上座標。');
    return p;
  }

  async function locateMe(e) {
    const p = await locate(e.target.closest('button'));
    if (!p) return;
    setMyLocation(p, { gps: true });
    if (p.acc > 200) {
      UI.alert('已定位，但很粗略', `誤差約 ±${Geo.fmtDistance(p.acc)}，方位會跟著偏。請確認「精確位置」有開，或到戶外再按一次。`);
    } else UI.toast(`已定位，誤差約 ±${Math.round(p.acc)} m`, 'ok');
  }

  // ---- 地圖回呼 ----------------------------------------------------------
  const handlers = {
    onSelect: (id) => select(id),
    // 羅盤方位 → 地圖（我的位置扇形、方向跟隨旋轉）
    onHeading: (h) => { if (mapView.setHeading) mapView.setHeading(h); },
    onSensorOn: () => checkPlace(),
    onRelocate: (e) => locateMe(e),
    onSensorOff: () => { if (mapView.setFollow) mapView.setFollow(false); },
    // 地圖上的指北針：北朝上 ⇄ 方向跟隨（需要羅盤，沒開就順便開）
    onCompassTap: async () => {
      if (mapView.follow) { mapView.setFollow(false); UI.toast('北朝上', '', 1800); return; }
      if (!arView.usingSensor) {
        await arView.enableSensor();
        if (!arView.usingSensor) return;   // 權限被拒，enableSensor 已提示原因
      }
      mapView.setFollow(true);
      UI.toast('🧭 方向跟隨：地圖隨手機朝向旋轉（拖動地圖可離開）', 'ok', 3200);
    },
    onFollowExit: () => UI.toast('已離開方向跟隨，回到北朝上', '', 2200),
    onFov: (v) => {
      state.settings.hfov = Math.round(v);
      saveState();
      const el = document.getElementById('opt-hfov');
      if (el) el.value = state.settings.hfov;
    },
    // 開相機時雙指縮放 → 校正的是鏡頭視角（換方向、全螢幕後仍然準）
    onCamFov: (v) => {
      state.settings.camFov = Math.round(v * 10) / 10;
      saveState();
      const el = document.getElementById('opt-camfov');
      if (el) el.value = Math.round(state.settings.camFov);
    },
    // 點地圖空白處：先放暫時標記、看清楚再決定，誤觸不會多出一個站臺
    onMapTap: async (lat, lng) => {
      const p = { lat, lng };
      mapView.showPick(p, cardInfo(p));
      const [alt] = await lookupAlts([p]);
      mapView.setPickInfo(p, cardInfo(p, alt));      // 期間點了別處或關掉就不理
    },
    onPickAdd: (kind, lat, lng) => startWith(coordText({ lat, lng }), kind, true),
    onViewshedClear: () => clearViewshed(),
  };

  function init() {
    loadState();  // 還原上次的站臺/設定（若有）
    // 地圖若載入失敗（例如缺 Leaflet），不應中斷 AR 視角與面板。
    try {
      if (global.L) {
        global.L.Icon.Default.imagePath = 'vendor/leaflet/images/';
        // 一開啟地圖就落在「我的位置」附近，而不是整個台灣的遠景
        mapView = new MapView('map', handlers, { center: state.me, zoom: 11 });
      } else {
        throw new Error('Leaflet 未載入');
      }
    } catch (err) {
      mapView = { render() {}, drawPath() {}, clearPath() {}, cancelFit() {}, setCoverage() {}, setViewshed() {},
        setSatellites() {}, setHeading() {}, setFollow() {}, setTargetLine() {}, follow: false,
        showPick() {}, hidePick() {}, setPickInfo() {}, setPickHint() {}, setDraft() {}, picking: false,
        focus() {}, onShown() {}, map: { invalidateSize() {} } };
      const el = document.getElementById('map');
      if (el) el.innerHTML = `<div class="map-fallback">⚠️ 地圖元件未載入（${esc(err.message)}）<br>AR 視角與路徑分析仍可使用。</div>`;
    }
    arView = new ARView('view-ar', handlers);
    renderSatList();
    arView.render(state);          // 先把資料交給 AR，後面各處都會用到它
    bindControls();
    render();
    // 舊版留下的「海拔 0」與還沒查到的，開啟時補查；連線恢復、回到 App 時再試
    fillAltitudes(true);
    const retry = () => {
      fillAltitudes(true);
      if (draft.alt === null) lookAlt();
      if (findEntity(state.selectedId) && !state.analysisById[state.selectedId]) refreshSelected();   // 上次沒網路、分析失敗的
      else showPlace();                                       // 「幾小時前的位置」這種提醒會隨時間變
    };
    global.addEventListener('online', retry);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      retry();
      if (arView.usingSensor || aimHere()) checkPlace();        // 放進口袋走了一段再拿出來
    });
    // 沿用上次存下來的輪廓時要講清楚，免得以為是這次算的
    if (state.skyline) {
      const el = document.getElementById('skyline-status');
      // 舊版輪廓（每 3.75° 一個方位、沒有遮擋資料）會把遠山畫矮，提醒重算
      if (el) el.innerHTML = state.skyline.bp
        ? `<span class="ok">✓ 已沿用上次算好的山體輪廓` +
          `（${state.skyline.points.length} 個方位）。移動了會自動重畫。</span>`
        : `<span class="warn">◐ 沿用的是舊版山體輪廓（較粗略，遠山會偏矮）。` +
          `請按「畫出輪廓」重算一次。</span>`;
    }
    autoPick();

    // 自動更新：使用中（羅盤、相機、對話框、打字）不打斷，只顯示提示列
    if (global.Updater) {
      Updater.init({
        busy: () => arView.usingSensor || arView.camOn || engaged(),
      });
    }
    global.APP_OK = true;                      // 走到這裡表示這一版開得起來：不必改用備份，也才可以存成備份
    if (global.Offline) Offline.init();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  global.App = { state, select, getArView: () => arView, getMapView: () => mapView, render };
})(typeof window !== 'undefined' ? window : globalThis);
