/*
 * parse.js — 匯入資料解析（JSON / CSV / GPX）
 * ------------------------------------------------------------------
 * 純字串處理，無外部相依，可獨立測試。
 * parseStations(text, filename) 依副檔名/內容判斷格式，回傳
 *   { stations:[...], me?, settings?, mode:'replace'|'append' }
 * JSON（完整狀態）→ replace；CSV/GPX（站臺清單）→ append。
 */
(function (global) {
  'use strict';

  /** 讀數字；空白或不是數字回傳 null（代表「不知道」） */
  function numOrNull(v) {
    const n = parseFloat(v);
    return isFinite(n) ? n : null;
  }

  function stationId(prefix, i, lat) {
    return `${prefix}-${i}-${Math.round(lat * 1e4)}`;
  }

  // CSV / TSV：首列為欄名，欄名支援中英對照。
  // 回傳 { stations, markers }：type 欄寫「標註/marker」的列會歸到 markers。
  function parseCSV(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return { stations: [], markers: [] };
    const delim = lines[0].includes('\t') ? '\t' : ',';
    const header = lines[0].split(delim).map((h) => h.trim().toLowerCase());
    const col = (names) => header.findIndex((h) => names.includes(h));
    const iName = col(['name', '名稱', '站臺', 'station']);
    const iLat = col(['lat', 'latitude', '緯度']);
    const iLng = col(['lng', 'lon', 'long', 'longitude', '經度']);
    const iAlt = col(['alt', 'elev', 'elevation', '海拔', '高度']);
    const iAnt = col(['antenna', 'ant', '天線']);
    const iFreq = col(['freq', 'frequency', '頻率', 'mhz']);
    const iTrue = col(['truealt', 'true_alt', 'realalt', '真實高度', '目標真實高度']);
    const iGroup = col(['group', 'grp', 'category', '群組', '分類']);
    const iType = col(['type', 'kind', '類型', '種類']);
    const iIcon = col(['icon', 'emoji', '圖示']);
    const iNote = col(['note', 'remark', 'desc', '備註', '說明']);
    if (iLat < 0 || iLng < 0) throw new Error('CSV 需有經緯度欄位（lat/lng 或 緯度/經度）');

    const cell = (c, i) => (i >= 0 && c[i] != null ? String(c[i]).trim() : '');
    // 類型欄位：出現「標註/marker/mark/註記」視為自訂標註，其餘一律當站臺
    const isMarkerRow = (v) => /^(marker|mark|note|標註|註記|標記)$/i.test(v);

    const stations = [], markers = [];
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split(delim);
      const lat = parseFloat(c[iLat]);
      const lng = parseFloat(c[iLng]);
      if (!isFinite(lat) || !isFinite(lng)) continue;
      const group = cell(c, iGroup);
      const note = cell(c, iNote);
      const alt = numOrNull(cell(c, iAlt));   // 沒填就是不知道，不要當成 0

      if (isMarkerRow(cell(c, iType))) {
        markers.push({
          id: stationId('mk-csv', i, lat),
          type: 'marker',
          name: cell(c, iName) || `匯入標註${i}`,
          lat, lng, alt,
          icon: cell(c, iIcon) || '📌',
          note,
          custom: true,
          ...(group ? { group } : { group: 'mark' }),
        });
        continue;
      }
      stations.push({
        id: stationId('st-csv', i, lat),
        type: 'station',
        name: cell(c, iName) || `匯入站臺${i}`,
        lat, lng, alt,
        antenna: iAnt >= 0 ? (parseFloat(c[iAnt]) || 6) : 6,
        freqMHz: iFreq >= 0 ? (parseFloat(c[iFreq]) || undefined) : undefined,
        ...(note ? { note } : {}),
        ...(group ? { group } : {}),
        ...(iTrue >= 0 && c[iTrue] != null && String(c[iTrue]).trim() !== '' && isFinite(parseFloat(c[iTrue]))
          ? { trueAlt: parseFloat(c[iTrue]) } : {}),
      });
    }
    return { stations, markers };
  }

  // GPX 航點：<wpt lat lon>[<ele><name>]</wpt> 及自封閉 <wpt .../>
  function parseGPX(text) {
    const out = [];
    let i = 0;
    const push = (attrs, body) => {
      const la = /\blat="([-\d.]+)"/i.exec(attrs);
      const lo = /\blon="([-\d.]+)"/i.exec(attrs);
      if (!la || !lo) return;
      const lat = parseFloat(la[1]), lng = parseFloat(lo[1]);
      if (!isFinite(lat) || !isFinite(lng)) return;
      i++;
      const nameM = body && /<name>([\s\S]*?)<\/name>/i.exec(body);
      const eleM = body && /<ele>([\s\S]*?)<\/ele>/i.exec(body);
      out.push({
        id: stationId('st-gpx', i, lat),
        type: 'station',
        name: nameM ? nameM[1].trim() : `航點${i}`,
        lat, lng,
        alt: eleM && numOrNull(eleM[1]) != null ? Math.round(numOrNull(eleM[1])) : null,
        antenna: 6,
      });
    };
    // 成對標籤
    const pair = /<wpt\b([^>]*)>([\s\S]*?)<\/wpt>/gi;
    let m;
    while ((m = pair.exec(text))) push(m[1], m[2]);
    // 自封閉標籤
    const self = /<wpt\b([^>]*?)\/>/gi;
    while ((m = self.exec(text))) push(m[1], '');
    return out;
  }

  // ---- 萬用座標解析 ----------------------------------------------------
  // 支援：十進位、度分秒(DMS)、度分(DDM)、N/S/E/W、北緯/東經、°′″ 與度分秒、
  //       全形字、逗號或空白分隔、經緯度順序顛倒、Google/Apple/OSM 地圖網址。

  // 解析單一座標分量（可含半球字母），回傳十進位度數或 null
  function parseCoordComponent(str) {
    if (str == null) return null;
    let s = String(str).trim().toUpperCase()
      .replace(/[°˚º]/g, ' ').replace(/[’'′`]/g, ' ').replace(/[”"″]/g, ' ');
    if (!s) return null;
    let sign = 1;
    const hemi = s.match(/[NSEW]/);
    if (hemi) { if (hemi[0] === 'S' || hemi[0] === 'W') sign = -1; s = s.replace(/[NSEW]/g, ' '); }
    if (/^\s*-/.test(s)) sign = -1;
    const nums = s.match(/\d+(?:\.\d+)?/g);
    if (!nums || !nums.length) return null;
    const d = parseFloat(nums[0]) || 0;
    const m = nums[1] ? parseFloat(nums[1]) : 0;
    const sec = nums[2] ? parseFloat(nums[2]) : 0;
    return sign * (d + m / 60 + sec / 3600);
  }

  // 網址裡的座標：只認得明確的寫法，絕不從一串英數字裡撿數字
  const N = '(-?\\d+(?:\\.\\d+)?)';
  const URL_PATTERNS = [
    new RegExp('!3d' + N + '!4d' + N),                                   // Google 地點（圖釘本身）
    new RegExp('[?&#](?:q|query|ll|sll|center|daddr|destination|coordinate|loc)=(?:loc:)?\\s*' + N + '\\s*,[\\s+]*' + N, 'i'),
    new RegExp('/(?:place|search|dir)/' + N + ',[\\s+]*' + N),
    new RegExp('@' + N + ',' + N),                                       // Google 畫面中心
    new RegExp('^\\s*geo:' + N + ',' + N, 'i'),
    new RegExp('[?&]mlat=' + N + '&mlon=' + N),                          // OpenStreetMap
    new RegExp('#map=\\d+(?:\\.\\d+)?/' + N + '/' + N),
  ];
  const URL_RE = /[a-z][a-z0-9+.-]*:\/\/\S+|(?:maps\.app\.)?goo\.gl\/\S+/gi;

  function fromUrl(text) {
    if (!/:\/\/|^\s*geo:|goo\.gl\//i.test(text)) return null;
    let t = text;
    try { t = decodeURIComponent(text); } catch (_) { /* 不完整的 % 編碼：用原文 */ }
    for (const re of URL_PATTERNS) {
      const m = re.exec(t);
      const ll = m && clampLL(parseFloat(m[1]), parseFloat(m[2]));
      if (ll) return ll;
    }
    return null;
  }

  /** 全形、中文、各種引號與破折號統一成 ASCII 的 ° ' " N S E W */
  function normCoord(str) {
    return String(str)
      .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
      .replace(/北[緯纬]/g, ' N ').replace(/南[緯纬]/g, ' S ')
      .replace(/[東东][經经]/g, ' E ').replace(/西[經经]/g, ' W ')
      .replace(/[度˚º]/g, '°')
      .replace(/[秒”“″]|''|’’|′′/g, '"')
      .replace(/[分’‘′`´]/g, "'")
      .replace(/、/g, ',')
      .replace(/[−–—]/g, '-')
      .replace(/(\d)-(?=\d)/g, '$1 ');      // 23-28-12 的橫線是分隔，不是負號
  }

  // 依序：緯度/經度標籤、單獨的 N S E W、數字（連同黏在後面的字）、° ' "、分隔、其他字
  const TOKEN = new RegExp([
    '(latitude|longitude|lat|lng|long|lon|[緯纬經经]°)(?![a-z])',   // 「緯度」的度已先換成 °
    '([NSEW])(?![a-z])',
    '([-+]?\\d+(?:\\.\\d+)?)([a-z]*)',
    '([°\'"])',
    '([,;/|\\n])',
    '([a-z][a-z0-9]*|[\\u3400-\\u9fff]+)',
  ].join('|'), 'gi');

  /**
   * 把文字拆成一個個「座標分量」：
   *   { v, axis:'lat'|'lng'|null, hemi, unit(有 °), n(幾段), fd(小數位數), p }
   * 夾雜其他字（地名、編號）時，沒有單位的數字不會自動湊成「度分秒」——
   * 「站1 23.47 120.95」不可以被讀成 1°23.47′。
   */
  function components(text) {
    const toks = [];
    let free = false, m;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(text))) {
      if (m[1]) toks.push({ k: 'label', axis: /^(la|[緯纬])/i.test(m[1]) ? 'lat' : 'lng' });
      else if (m[2]) toks.push({ k: 'hemi', h: m[2].toUpperCase() });
      else if (m[3]) {
        const tail = m[4].toUpperCase();
        if (tail && !/^[NSEW]$/.test(tail)) { free = true; toks.push({ k: 'other' }); continue; }  // 3952m、15z
        toks.push({ k: 'num', s: m[3] });
        if (tail) toks.push({ k: 'hemi', h: tail });
      } else if (m[5]) toks.push({ k: 'unit', u: m[5] });
      else if (m[6]) toks.push({ k: 'sep' });
      else { free = true; toks.push({ k: 'other' }); }
    }

    const out = [];
    let cur = null, hemi = null, label = null, bad = false;
    const fdOf = (str) => (str.split('.')[1] || '').length;
    const close = () => {
      if (!cur) return;
      const [d, mi, se] = cur.p;
      let v = Math.abs(d) + (mi || 0) / 60 + (se || 0) / 3600;
      if (cur.neg || cur.hemi === 'S' || cur.hemi === 'W') v = -v;
      const axis = cur.hemi ? (/[NS]/.test(cur.hemi) ? 'lat' : 'lng') : cur.label;
      out.push({ v, axis, hemi: !!cur.hemi, unit: cur.unit, n: cur.p.length, fd: cur.fd, p: cur.p });
      cur = null;
    };
    toks.forEach((t) => {
      if (t.k === 'num') {
        const v = parseFloat(t.s), fd = fdOf(t.s);
        const joins = cur && cur.p.length < 3 && !cur.fd && !/^[-+]/.test(t.s) && v < 60 && (cur.unit || !free);
        if (joins) { cur.p.push(v); cur.fd = fd; return; }
        const afterDeg = !!(cur && cur.unit);
        close();
        cur = { p: [v], neg: t.s[0] === '-', fd, unit: false, hemi, label, afterDeg };
        hemi = null; label = null;
      } else if (t.k === 'unit') {
        if (!cur) return;
        if (t.u !== '°') { if (cur.p.length === 1 && cur.afterDeg) bad = true; return; }   // 23°75'：分、秒超過 60
        if (cur.p.length === 1) cur.unit = true;
        else if (!cur.unit) {                                   // 「1 23°28'」：1 是編號，度從 23 開始
          const d = cur.p.pop(), fd = cur.fd;
          cur.fd = 0; close();
          cur = { p: [d], neg: false, fd, unit: true, hemi: null, label: null, afterDeg: false };
        }
      } else if (t.k === 'hemi') {
        if (cur && !cur.hemi) { cur.hemi = t.h; close(); }     // 23.47N：字母在後
        else { close(); hemi = t.h; }                           // N23.47：字母在前
      } else if (t.k === 'label') { close(); label = t.axis; }
      else { close(); if (t.k === 'other') { hemi = null; label = null; } }
    });
    close();
    return { list: bad ? [] : out, free };
  }

  /**
   * 解析一對座標，回傳 {lat, lng} 或 null。
   * 原則：看不懂就回傳 null，不要猜 —— 猜錯會把站臺放到地球另一邊，
   * 使用者只看得到「新增成功」卻找不到它。
   */
  function parseLatLng(str) {
    if (str == null) return null;
    const url = fromUrl(String(str));
    if (url) return url;
    const { list, free } = components(normCoord(String(str).replace(URL_RE, ' ; ')));

    const cands = [];
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i], b = list[i + 1];
      if (a.hemi !== b.hemi) continue;                          // 一個有 N/E、一個沒有：湊不成一對
      if (a.axis && b.axis && a.axis === b.axis) continue;
      const units = a.unit && b.unit;
      if (!units && a.n !== b.n) continue;                      // 「1 23.47N 120.95E」：寫法不一致
      let lat = a, lng = b, swapped = false;
      if (a.axis === 'lng' || b.axis === 'lat') { lat = b; lng = a; }
      else if (!a.axis && !b.axis && Math.abs(a.v) > 90) { lat = b; lng = a; swapped = true; }   // 經度在前
      const ll = clampLL(lat.v, lng.v);
      if (!ll) continue;
      if (units || a.hemi) return ll;
      if (a.n === 1 && a.fd && b.fd) cands.push({ ll, score: Math.min(a.fd, b.fd), first: i === 0 && !swapped });
      else if (!free && list.length === 2) return ll;           // 整數太容易是編號、樓層、海拔，只在單獨出現時採用
    }
    // 好幾個小數（天線高、海拔混在裡面）：座標的小數位數最多。分不出來就不猜。
    if (cands.length) {
      const top = Math.max(...cands.map((c) => c.score)), best = cands.filter((c) => c.score === top);
      if (best.length === 1) return best[0].ll;
      if (!free && best[0].first) return best[0].ll;
      return null;
    }
    // 「23 45」：兩個整數、沒有逗號，會先被當成度分；整串只有這兩個數字時視為一對
    if (list.length === 1 && !free && !list[0].hemi && !list[0].unit && list[0].n === 2) {
      return clampLL(list[0].p[0], list[0].p[1]);
    }
    return null;
  }

  /** parseLatLng 看不懂時，告訴使用者原因與下一步（看得懂或空白回傳 ''） */
  function coordProblem(str) {
    const s = String(str == null ? '' : str).trim();
    if (!s || parseLatLng(s)) return '';
    if (/goo\.gl\//i.test(s)) {
      return '這是 Google 地圖的短網址，裡面沒有座標。請在 Google 地圖長按那個地點，往上滑找到座標數字，點一下複製，再貼到這裡。';
    }
    if (/:\/\//.test(s)) return '這個網址裡找不到座標，請改貼座標數字，例如 23.47, 120.957。';
    const nums = (normCoord(s).match(/\d+(?:\.\d+)?/g) || []).map(Number);
    if (nums.some((n) => n >= 1e5 && n < 4e5) && nums.some((n) => n >= 2.3e6 && n < 2.9e6)) {
      return '這看起來是 TWD97／TWD67 二度分帶座標，這裡只認得經緯度，請先轉換再貼上。';
    }
    return '看不懂這串座標。請貼成像 23.47, 120.957 或 23°28\'12"N 120°57\'26"E 的樣子。';
  }

  function clampLL(lat, lng) {
    if (!isFinite(lat) || !isFinite(lng)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    return { lat, lng };
  }

  /**
   * 依副檔名/內容判斷格式並解析。
   * @returns { stations, markers, me?, settings?, groups?, mode:'replace'|'append' }
   */
  function parseStations(text, filename = '') {
    const t = text.trim();
    const fn = filename.toLowerCase();
    if (fn.endsWith('.json') || t[0] === '{' || t[0] === '[') {
      const d = JSON.parse(t);
      if (Array.isArray(d)) return { stations: d, markers: [], mode: 'replace' };
      return {
        me: d.me,
        stations: d.stations || [],
        markers: d.markers || [],
        groups: d.groups || null,
        settings: d.settings,
        mode: 'replace',
      };
    }
    if (fn.endsWith('.gpx') || t.includes('<gpx') || t.includes('<wpt')) {
      return { stations: parseGPX(t), markers: [], mode: 'append' };
    }
    const csv = parseCSV(t);
    return { stations: csv.stations, markers: csv.markers, mode: 'append' };
  }

  global.Parse = { parseStations, parseCSV, parseGPX, parseLatLng, parseCoordComponent, coordProblem };
})(typeof window !== 'undefined' ? window : globalThis);
