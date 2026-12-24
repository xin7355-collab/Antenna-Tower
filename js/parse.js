/*
 * parse.js — 匯入資料解析（JSON / CSV / GPX）
 * ------------------------------------------------------------------
 * 純字串處理，無外部相依，可獨立測試。
 *   decodeText(位元組) → 文字（UTF-8／UTF-16／Big5）
 *   parseStations(文字, 檔名) → { stations, markers, me?, settings?, groups?, mode, skipped }
 *     mode：'replace' = JSON 備份（可以整個換掉）、'append' = CSV/GPX 清單（只能加進去）
 *   mergePlaces(現有, 新增) → 併起來，重複的略過
 *   lookAlikes(清單, 項目) → 可能重複的，只提醒不略過（唯一用到 geo.js 的地方）
 * 檔案可能是別人給的或手改過的：每一筆都先整理成 App 認得的樣子，壞的丟掉並計數。
 */
(function (global) {
  'use strict';

  /** 讀數字；空白或不是數字回傳 null（代表「不知道」）。Excel 會存成 3,952，直接讀會變成 3 */
  function numOrNull(v) {
    const n = parseFloat(String(v).replace(/(\d),(?=\d{3}(?!\d))/g, '$1'));
    return isFinite(n) ? n : null;
  }

  function stationId(prefix, i, lat) {
    return `${prefix}-${i}-${Math.round(lat * 1e4)}`;
  }

  /**
   * 檔案位元組 → 文字。中文版 Excel 存的「CSV（逗號分隔）」是 Big5，直接當 UTF-8 讀
   * 中文會全部變成亂碼。不合 UTF-8 規則的才當 Big5，兩者幾乎不會弄混。
   */
  function decodeText(buf) {
    const b = new Uint8Array(buf);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
    catch (_) { return new TextDecoder('big5').decode(b); }
  }

  /** 拆成一列列的欄位；引號裡可以有逗號和換行，連續兩個引號代表一個引號 */
  function splitRows(text, delim) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    const endCell = () => { row.push(cell.trim()); cell = ''; };
    const endRow = () => { endCell(); if (row.some((c) => c)) rows.push(row); row = []; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }   // 欄位中間的 " 是「秒」，不是引號
      else if (c === delim) endCell();
      else if (c === '\n' || c === '\r') endRow();
      else cell += c;
    }
    endRow();
    return rows;
  }

  /**
   * 經緯度欄位：小數直接讀，度分秒要換算（parseFloat 會把 23°28'12" 讀成 23）。
   * 看不懂就回傳 null，不可以猜：一格塞了兩個數字、夾了別的字、經緯度填反欄位，都不收。
   */
  const coordNum = (v, axis) => {
    const s = String(v == null ? '' : v).trim().replace(/^([-+]?\d+),(\d+)$/, '$1.$2');    // 有些國家用逗號當小數點
    if (/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return parseFloat(s);
    const { list, free } = components(normCoord(s)), c = list[0];
    if (list.length !== 1 || free || (c.axis && c.axis !== axis)) return null;
    return c.unit || c.hemi || c.n !== 2 ? c.v : null;       // 只有「23 28」分不出是度分還是打錯小數點
  };
  const pairOf = (lat, lng) => (lat == null || lng == null ? null : clampLL(lat, lng));

  // CSV / TSV：首列為欄名，欄名支援中英對照，「海拔(m)」這種帶單位的也認得。
  // 回傳 { stations, markers, skipped }：type 欄寫「標註/marker」的列會歸到 markers。
  function parseCSV(text) {
    const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
    const delim = ['\t', ',', ';'].find((d) => first.includes(d)) || ',';
    const lines = splitRows(text, delim);
    if (!lines.length) return { stations: [], markers: [], skipped: 0 };
    const header = lines[0].map((h) => h.toLowerCase().replace(/\s*[(（[].*$/, ''));
    const col = (names) => header.findIndex((h) => names.includes(h));
    const iName = col(['name', '名稱', '站臺', '站台', '站名', '地點', 'station']);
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
    if (iLat < 0 || iLng < 0) throw new Error('找不到經緯度欄位。第一列要是欄名，例如：名稱,緯度,經度,海拔。');

    const cell = (c, i) => (i >= 0 && c[i] != null ? String(c[i]).trim() : '');
    // 類型欄位：出現「標註/marker/mark/註記」視為自訂標註，其餘一律當站臺
    const isMarkerRow = (v) => /^(marker|mark|note|標註|註記|標記)$/i.test(v);

    const stations = [], markers = [];
    let skipped = 0;
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i];
      const ll = pairOf(coordNum(c[iLat], 'lat'), coordNum(c[iLng], 'lng'));   // 超出範圍的（例如 TWD97）也不收
      if (!ll) { skipped++; continue; }
      const { lat, lng } = ll;
      const group = cell(c, iGroup);
      const note = cell(c, iNote);
      const alt = numOrNull(cell(c, iAlt));   // 沒填就是不知道，不要當成 0
      const ant = numOrNull(cell(c, iAnt)), trueAlt = numOrNull(cell(c, iTrue));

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
        antenna: ant == null ? 6 : ant,
        freqMHz: numOrNull(cell(c, iFreq)) || undefined,
        ...(note ? { note } : {}),
        ...(group ? { group } : {}),
        ...(trueAlt != null ? { trueAlt } : {}),
      });
    }
    return { stations, markers, skipped };
  }

  /** XML 文字內容 → 一般文字（&amp; 之類的代碼、CDATA） */
  const xmlText = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, t) => t.replace(/&/g, '&amp;'))
    .replace(/&#(x?)([0-9a-f]+);/gi, (m, x, n) => { const c = parseInt(n, x ? 16 : 10); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m; })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();

  // GPX 航點：<wpt lat lon>[<ele><name>]</wpt> 及自封閉 <wpt .../>
  function parseGPX(text) {
    const out = [];
    let i = 0;
    const push = (attrs, body) => {
      const la = /\blat=["']([-+\d.]+)["']/i.exec(attrs);
      const lo = /\blon=["']([-+\d.]+)["']/i.exec(attrs);
      const ll = la && lo && clampLL(parseFloat(la[1]), parseFloat(lo[1]));
      if (!ll) return;
      const { lat, lng } = ll;
      i++;
      const nameM = body && /<name>([\s\S]*?)<\/name>/i.exec(body);
      const eleM = body && /<ele>([\s\S]*?)<\/ele>/i.exec(body);
      out.push({
        id: stationId('st-gpx', i, lat),
        type: 'station',
        name: (nameM && xmlText(nameM[1])) || `航點${i}`,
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

  // ---- 整理匯入的資料 ----------------------------------------------------
  const cut = (v, n) => [...String(v == null ? '' : v).trim()].slice(0, n).join('');   // 以「字」為單位，不會切壞表情符號

  /** 把一筆站臺／標註整理成 App 認得的樣子；沒有可用座標就回傳 null */
  function cleanPlace(t, type, i) {
    const ll = t && typeof t === 'object' ? pairOf(coordNum(t.lat, 'lat'), coordNum(t.lng != null ? t.lng : t.lon, 'lng')) : null;
    if (!ll) return null;
    const isMk = type === 'marker';
    const o = {
      id: t.id != null && /^[\w.-]{1,60}$/.test(t.id) ? String(t.id) : stationId(isMk ? 'mk-in' : 'st-in', i, ll.lat),
      type, name: cut(t.name, 60) || `匯入${isMk ? '標註' : '站臺'}${i}`,
      lat: ll.lat, lng: ll.lng, alt: numOrNull(t.alt),
    };
    if (o.alt != null && (t.altSrc === 'dem' || t.altSrc === 'user')) o.altSrc = t.altSrc;
    if (cut(t.group, 40)) o.group = cut(t.group, 40);
    if (cut(t.note, 200)) o.note = cut(t.note, 200);
    if (t.custom) o.custom = true;
    if (isMk) o.icon = cut(t.icon, 8) || '📌';
    else ['antenna', 'freqMHz', 'trueAlt'].forEach((k) => { if (numOrNull(t[k]) != null) o[k] = numOrNull(t[k]); });
    return o;
  }

  /** 我的位置：座標不能用就當作檔案裡沒有 */
  function cleanMe(m) {
    const ll = m && typeof m === 'object' ? pairOf(coordNum(m.lat, 'lat'), coordNum(m.lng, 'lng')) : null;
    if (!ll) return null;
    const o = { lat: ll.lat, lng: ll.lng, alt: numOrNull(m.alt) };
    if (o.alt != null && (m.altSrc === 'dem' || m.altSrc === 'user')) o.altSrc = m.altSrc;
    if (numOrNull(m.antenna) != null) o.antenna = numOrNull(m.antenna);
    if (numOrNull(m.at) != null) o.at = numOrNull(m.at);
    return o;
  }

  /** 只收認得的設定，型別也要對（def 是預設值）：一個寫錯的值不可以讓整個 App 壞掉 */
  function cleanSettings(raw, def) {
    const out = {};
    Object.keys(def).forEach((k) => {
      const v = raw && raw[k], d = def[k];
      if (Array.isArray(d)) { if (Array.isArray(v)) out[k] = v.map(String); }
      else if (typeof d === 'number') { if (typeof v === 'number' && isFinite(v)) out[k] = v; }
      else if (typeof d === 'boolean') { if (typeof v === 'boolean') out[k] = v; }
    });
    return out;
  }

  /**
   * 把新的一批併進現有清單。跟現有的同名、同一點（約 10 m 內）、同頻率就略過（同一份檔案匯入兩次）；
   * 檔案自己的每一筆都保留 —— 同一個站臺常有兩個頻率，還原備份更不可以少東西。
   * 代號缺了或撞到就換一個：代號重複的話，選取、編輯、刪除都會落到另一筆上。
   * @param taken 其他清單已經用掉的代號
   * @returns { list, added, dup }
   */
  function mergePlaces(have, add, taken = []) {
    const sig = (t) => `${t.name}|${t.lat.toFixed(4)}|${t.lng.toFixed(4)}|${t.freqMHz || ''}`;
    const ids = new Set([...taken, ...have.map((t) => t.id)]), sigs = new Set(have.map(sig));
    const list = have.slice();
    (add || []).forEach((t) => {
      if (sigs.has(sig(t))) return;
      const base = t.id == null ? 'p' : t.id;
      let id = base;
      for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
      list.push({ ...t, id });
      ids.add(id);
    });
    const added = list.length - have.length;
    return { list, added, dup: (add || []).length - added };
  }

  /**
   * 依副檔名/內容判斷格式並解析。
   * @returns { stations, markers, me?, settings?, groups?, mode:'replace'|'append', skipped }
   */
  function parseStations(text, filename = '') {
    const t = text.trim();
    const fn = filename.toLowerCase();
    if (/\.(xlsx?|kmz|zip)$/.test(fn) || t.startsWith('PK\u0003')) {
      throw new Error('這種檔案不能直接匯入。Excel 請用「另存新檔 → CSV」存一份再匯入。');
    }
    if (fn.endsWith('.json') || t[0] === '{' || t[0] === '[') {
      let d;
      try { d = JSON.parse(t); } catch (_) { throw new Error('這個 JSON 檔不完整或已經損壞，讀不出來。'); }
      const all = Array.isArray(d) ? d : [].concat((d && d.stations) || []);
      const mks = Array.isArray(d) ? [] : [].concat((d && d.markers) || []);
      const isMk = (x) => !!x && x.type === 'marker';
      const stations = all.filter((x) => !isMk(x)).map((x, i) => cleanPlace(x, 'station', i + 1));
      const markers = all.filter(isMk).concat(mks).map((x, i) => cleanPlace(x, 'marker', i + 1));
      const ok = (x) => !!x;
      return {
        me: cleanMe(d && d.me),
        stations: stations.filter(ok), markers: markers.filter(ok),
        groups: (d && Array.isArray(d.groups) && d.groups) || null,
        settings: d && d.settings,
        mode: 'replace',
        skipped: stations.length + markers.length - stations.filter(ok).length - markers.filter(ok).length,
      };
    }
    if (fn.endsWith('.gpx') || t.includes('<gpx') || t.includes('<wpt')) {
      return { stations: parseGPX(t), markers: [], mode: 'append', skipped: 0 };
    }
    return { ...parseCSV(t), mode: 'append' };
  }

  /** 比對名稱用：全形半形、台／臺、空白、大小寫不同，都當成同一個名稱 */
  const nameKey = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, '').replace(/台/g, '臺').toLowerCase();

  // 多近算「同一個地方」。標註常常一個山頭放好幾個（停車、水源、架設點），放寬會一直提醒
  const spotM = (t) => (t.type === 'marker' ? 15 : 100);
  const AROUND_M = 500;
  function freqDiffers(a, b) {
    const x = Number(a.freqMHz) || 0, y = Number(b.freqMHz) || 0;
    return !!x && !!y && Math.abs(x - y) > 1e-3;
  }

  /**
   * 清單裡跟 t 可能重複的（自己不算），每筆 { t, d: 公尺, freqDiffers }，近的在前。只供提醒，不可以拿來自動略過：
   * near 同一個地方　·　around 附近（座標來源不同，同一個站臺差個一兩百公尺很常見）　·　named 名稱一樣但不在同一個地方
   * freqDiffers = 兩邊都有填頻率而且不同，同一個站臺有兩個頻率是正常的。
   */
  function lookAlikes(list, t) {
    const key = nameKey(t.name), r = spotM(t);
    const all = (list || []).filter((x) => x !== t && (t.id == null || x.id !== t.id))
      .map((x) => ({ t: x, d: global.Geo.distance(t, x), freqDiffers: freqDiffers(x, t) })).sort((a, b) => a.d - b.d);
    return { near: all.filter((x) => x.d <= r), around: all.filter((x) => x.d > r && x.d <= AROUND_M),
      named: all.filter((x) => x.d > r && !!key && nameKey(x.t.name) === key) };
  }

  /** 清單裡彼此在同一個地方、頻率也沒有不同的 → 代號的集合（在清單上標出來用） */
  function twinIds(list) {
    const out = new Set(), s = [...list].sort((a, b) => a.lat - b.lat);
    s.forEach((a, i) => {
      for (let j = i + 1; j < s.length && s[j].lat - a.lat < 0.001; j++) {      // 100 公尺約 0.0009 度，再遠就不用看了
        const b = s[j];
        if (!freqDiffers(a, b) && global.Geo.distance(a, b) <= Math.min(spotM(a), spotM(b))) out.add(a.id).add(b.id);
      }
    });
    return out;
  }

  // 名稱和座標之間的標點與「座標」「北緯」「Lat」這類字，不是名稱的一部分
  const NAME_TAIL = new RegExp('(?:[\\s:：,，、;；=@|/(（[【<「"-]|[座坐]標|[南北][緯纬]|[東西东][經经]|[經经][緯纬]度|[經经緯纬]度?|' +
    'gps|lat(?:itude)?|lon(?:gitude)?|lng|(?:^|[\\s:：,，(（])[nsew])$', 'i');

  /**
   * 「合歡山中繼台 24.142, 121.276」這樣連名稱一起貼上，或 Google 地圖的完整網址，取出裡面的名稱；
   * 沒有就回空字串。只拿來當預設名稱，使用者看得到也改得掉。
   */
  function nameIn(str) {
    const s = String(str == null ? '' : str).trim(), place = /\/place\/([^/@?#]+)/.exec(s);
    let name = '';
    if (place) {
      try { name = decodeURIComponent(place[1].replace(/\+/g, ' ')); } catch (_) { return ''; }
      if (parseLatLng(name)) return '';                 // 自己放的大頭針，「名稱」就是座標
    } else if (!/:\/\/|^geo:/i.test(s)) {
      const m = /^(.*?)[-+]?\d{1,3}(?:\.\d{2,}|\s*[°度˚º])/.exec(s);
      name = m ? m[1] : '';
    }
    for (let cutOff = name.replace(NAME_TAIL, ''); cutOff !== name; cutOff = name.replace(NAME_TAIL, '')) name = cutOff;
    name = name.replace(/^(?:站[臺台]|名稱|站名|地點|name)\s*[:：]\s*/i, '').trim();
    if (name.length > 30 || /^(?:我的|目前|現在)?(?:位置|地點|定位)$/.test(name)) return '';
    return /[a-z\u3400-\u9fff]/i.test(name) ? name : '';
  }

  global.Parse = { parseStations, parseCSV, parseGPX, parseLatLng, parseCoordComponent, coordProblem,
    decodeText, cleanSettings, mergePlaces, lookAlikes, twinIds, nameIn };
})(typeof window !== 'undefined' ? window : globalThis);
