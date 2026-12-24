/*
 * geo.test.js — 無相依單元測試
 * 執行： node test/geo.test.js
 * 涵蓋 geo 數學、遮蔽/連結分析、Deygout、涵蓋多邊形、匯入解析、手機姿態與羅盤。
 */
'use strict';
require('../js/geo.js');
require('../js/elevation.js');
require('../js/parse.js');
require('../js/sky.js');
require('../js/groups.js');
require('../js/data.js');
globalThis.satellite = require('../vendor/satellite/satellite.min.js');
require('../js/sats.js');
require('../js/attitude.js');
require('../js/ar.js');
require('../js/update.js');
require('../js/offline.js');
const { Geo, Elevation, Parse, Sky, Groups, Sats, ARView, Attitude, Updater, Offline, SampleData } = globalThis;

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}
function approx(a, b, tol) { return Math.abs(a - b) <= tol; }

console.log('geo — 距離/方位/座標');
{
  const a = { lat: 25.0330, lng: 121.5654 }; // 台北
  const b = { lat: 22.6273, lng: 120.3014 }; // 高雄
  const d = Geo.distance(a, b) / 1000;
  ok('台北-高雄距離 ~296 km', approx(d, 296, 8));
  const br = Geo.bearing(a, b);
  ok('台北→高雄方位偏西南 (200-215°)', br > 200 && br < 215);
  // destination 往返
  const p = Geo.destination(a, 90, 10000);
  ok('destination 10km 後距離回推 ~10km', approx(Geo.distance(a, p), 10000, 5));
  ok('compass8(90)=東', Geo.compass8(90) === '東');
  ok('compass8(315)=西北', Geo.compass8(315) === '西北');
}

console.log('geo — GPS 核對我的位置');
{
  const me = { lat: 24.2954, lng: 121.04 }, at = (north, acc) => Geo.comparePlace(me, { lat: me.lat + north / 111195, lng: me.lng, acc });
  ok('差一百多公尺算同一個地方，差得更多就不是', at(120, 15) === 'same' && at(260, 15) === 'away');
  ok('定位誤差大，門檻跟著放寬', at(260, 200) === 'same' && at(320, 200) === 'away');
  ok('只有粗略位置：差幾公里看不出來，差很遠還是看得出來', at(5000, 4000) === 'vague' && at(40000, 4000) === 'away');
  ok('沒有誤差資料時照距離判斷', at(100) === 'same' && at(1000, null) === 'away');
}

console.log('geo — 仰角/曲率/視距/菲涅耳');
{
  ok('目標較高 → 仰角為正', Geo.elevationAngle(100, 2000, 20000, true) > 0);
  ok('含曲率仰角 < 不含曲率', Geo.elevationAngle(0, 0, 100000, true) < Geo.elevationAngle(0, 0, 100000, false));
  ok('30m 天線視距 ~22.6 km', approx(Geo.radioHorizonKm(30), 22.6, 1.5));
  ok('菲涅耳半徑為正', Geo.fresnelRadius(25000, 25000, 145) > 0);
}

console.log('geo — 連結預算');
{
  ok('FSPL 50km@145MHz ~109.6 dB', approx(Geo.fsplDb(50000, 145), 109.6, 0.5));
  ok('knifeEdge v=-1 → 0 dB', Geo.knifeEdgeLossDb(-1) === 0);
  ok('knifeEdge v=0 → ~6 dB', approx(Geo.knifeEdgeLossDb(0), 6, 0.3));
  ok('knifeEdge v=1 → ~14 dB', approx(Geo.knifeEdgeLossDb(1), 14, 0.5));
  ok('diffractionV：淨空為負', Geo.diffractionV(100, 50) < 0);
  ok('diffractionV：阻擋為正', Geo.diffractionV(-100, 50) > 0);
}

console.log('elevation — 遮蔽分析');
{
  const D = 50000, N = 50, prof = [];
  for (let i = 0; i <= N; i++) {
    let g = 100;
    if (i === N) g = 1500;
    if (i >= 24 && i <= 26) g = 2200; // 中間高山
    prof.push({ dist: (D * i) / N, ground: g });
  }
  const a = Elevation.analyzePath(prof, { obsAntenna: 3, tgtAntenna: 6, freqMHz: 145 });
  ok('偵測到被地形擋住 (losClear=false)', a.losClear === false);
  ok('有障礙點', a.obstructions.length > 0);
  ok('最緊要處淨空為負', a.worst.clearance < 0);
  ok('總損耗 = FSPL + 繞射', approx(a.totalLoss, a.fspl + a.diffractionLoss, 0.01));

  // 視距內淨空路徑
  const clr = [];
  for (let i = 0; i <= N; i++) clr.push({ dist: (10000 * i) / N, ground: i === N ? 50 : 20 });
  const b = Elevation.analyzePath(clr, { obsAntenna: 30, tgtAntenna: 30, freqMHz: 145 });
  ok('淨空路徑 losClear=true', b.losClear === true);
  ok('淨空路徑 Deygout ~0 dB', approx(b.diffractionMulti, 0, 0.01));
}

console.log('elevation — 端點附近與已知海拔');
{
  // 平地 60 km、兩端站在 1500 m 的山頂上，天線只有 3 m：緊鄰天線的地面一定「淨空不足」
  const mk = (n, D = 60000) => Array.from({ length: n + 1 }, (_, i) => {
    const d = (D * i) / n, e = Math.min(d, D - d);
    return { dist: d, ground: Math.max(100, 1500 - e * 0.5) };
  });
  const o = { obsAntenna: 3, tgtAntenna: 3, freqMHz: 145 };
  const sparse = Elevation.analyzePath(mk(96), o), dense = Elevation.analyzePath(mk(1500), o);
  ok('逐點取樣時，天線腳邊的地面不會被當成障礙', dense.clear && sparse.clear);
  // 山頂在地形資料裡被削平 40 m：用已知海拔，端點附近也不誤判
  const flat = mk(1500).map((p) => ({ ...p, ground: Math.min(p.ground, 1460) }));
  const known = Elevation.analyzePath(flat, { ...o, obsTopAlt: 1503, tgtTopAlt: 1503 });
  ok('給了兩端的絕對高度就用它，不用地形推算', known.h1 === 1503 && known.h2 === 1503 && known.clear);
  // 真的擋在 500 m 外的山要抓得到，太近（150 m 內）的高低差是資料誤差
  const wall = (at) => mk(1500).map((p) => (Math.abs(p.dist - at) < 30 ? { ...p, ground: 1600 } : p));
  ok('500 m 外的山會擋', !Elevation.analyzePath(wall(520), o).losClear);
  ok('100 m 內的突起不算（座標、地形資料的誤差）', Elevation.analyzePath(wall(100), o).losClear);
  // 一道山脊：取樣變密，繞射損耗不可以跟著灌水
  const ridge = (n) => Array.from({ length: n + 1 }, (_, i) => {
    const d = (60000 * i) / n;
    return { dist: d, ground: 100 + 900 * Math.exp(-(((d - 30000) / 1500) ** 2)) };
  });
  const a = Elevation.analyzePath(ridge(96), { ...o, obsTopAlt: 700, tgtTopAlt: 700 });
  const b = Elevation.analyzePath(ridge(1500), { ...o, obsTopAlt: 700, tgtTopAlt: 700 });
  ok(`取樣 96 點與 1500 點，損耗相近（${a.diffractionLoss.toFixed(1)}／${b.diffractionLoss.toFixed(1)} dB）`,
    Math.abs(a.diffractionLoss - b.diffractionLoss) < 1.5);
  ok('最緊要處落在山脊上', Math.abs(b.worst.dist - 30000) < 600 && b.worst.blocked);
  // 短路徑：端點 150 m 內不算遮擋，繞射損耗也不可以算進去（一邊說淨空、一邊扣 17 dB）
  const short = Elevation.analyzePath(Array.from({ length: 501 }, (_, i) => ({ dist: i * 20, ground: i >= 6 && i <= 7 ? 180 : 100 })),
    { obsAntenna: 50, tgtAntenna: 50, freqMHz: 145 });
  ok('10 km 路徑：判定淨空就不扣繞射損耗', short.clear && short.losClear && short.diffractionLoss < 0.1, String(short.diffractionLoss));
}

console.log('data — 範例座標換新');
{
  const old = [{ id: 'st-egong', type: 'station', name: '我改過名字', lat: 24.63, lng: 121.15, alt: 1579, antenna: 22 },
    { id: 'st-dadu', name: '大肚山台', lat: 24.155, lng: 120.615, alt: 310, note: '台中望高寮' },
    { id: 'st-shou', name: '壽山台', lat: 22.65, lng: 120.26, alt: 356 },            // 使用者自己移過
    { id: 'st-1700000000000', name: '自己加的', lat: 24.63, lng: 121.15, alt: 5 }];
  const n = SampleData.upgrade(old), egong = SampleData.stations.find((s) => s.id === 'st-egong');
  ok('舊的範例座標換成正確位置', n === 2 && old[0].lat === egong.lat && old[0].lng === egong.lng);
  ok('名稱、天線等其他欄位保留', old[0].name === '我改過名字' && old[0].antenna === 22 && old[0].alt === 1579);
  ok('使用者移動過的、自己加的不動', old[2].lat === 22.65 && old[3].lat === 24.63);
  ok('換過一次就不再動', SampleData.upgrade(old) === 0 && SampleData.upgrade(null) === 0);
  const all = [...SampleData.stations, ...SampleData.peaks, ...SampleData.markers];
  ok('內建資料的代號不重複', new Set(all.map((x) => x.id)).size === all.length);
}

console.log('elevation — Deygout 多重刀刃');
{
  const D = 60000, N = 120, prof = [];
  for (let i = 0; i <= N; i++) {
    let g = 100;
    if (i === N) g = 1200;
    if (i >= 30 && i <= 33) g = 1800;
    if (i >= 70 && i <= 73) g = 1600;
    prof.push({ dist: (D * i) / N, ground: g });
  }
  const single = Elevation.analyzePath(prof, { obsAntenna: 3, tgtAntenna: 6, freqMHz: 145 });
  ok('兩山脊：Deygout ≥ 單刃', single.diffractionMulti >= single.diffractionSingle);
  ok('Deygout 有界 (<150 dB)', single.diffractionMulti < 150);
}

// 下列既有測試以 open-meteo 的 mock 驗證；DEM 圖磚另有專屬測試（runParseTests 內）
Elevation.setDemEnabled(false);

console.log('elevation — 地形涵蓋多邊形 (mock fetch)');
{
  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(url);
    const lats = u.searchParams.get('latitude').split(',').map(Number);
    const lngs = u.searchParams.get('longitude').split(',').map(Number);
    const elevation = lats.map((la, i) => {
      const dLng = lngs[i] - 121.0;
      return (dLng > 0.15 && dLng < 0.25) ? 3000 : 200; // 東側高牆
    });
    return { ok: true, json: async () => ({ elevation }) };
  };
  const center = { lat: 23.0, lng: 121.0, alt: 1500, antenna: 10 };
  return Elevation.computeCoveragePolygon(center, { antenna: 10, rxHeight: 10, azimuths: 24, samples: 24 })
    .then((poly) => {
      ok('多邊形 24 頂點', poly.length === 24);
      const dE = Geo.distance(center, { lat: poly[6][0], lng: poly[6][1] });
      const dW = Geo.distance(center, { lat: poly[18][0], lng: poly[18][1] });
      ok('東側(高牆)涵蓋 < 西側(淨空)', dE < dW);
      global.fetch = savedFetch;
      runParseTests();
    });
}

async function runParseTests() {
  console.log('parse — CSV/GPX/JSON');
  const csv = 'name,lat,lng,alt,antenna,freq\nA,23.4,120.9,3000,10,145.5\n壞,,,\n';
  const r1 = Parse.parseStations(csv, 'x.csv');
  ok('CSV 追加模式、略過壞列 (1 筆)', r1.mode === 'append' && r1.stations.length === 1);
  ok('CSV 欄位對應正確', r1.stations[0].alt === 3000 && r1.stations[0].freqMHz === 145.5);

  const gpx = '<gpx><wpt lon="121.5" lat="25.2"><ele>1103</ele><name>竹子山</name></wpt><wpt lat="24.6" lon="121.1"/></gpx>';
  const r2 = Parse.parseStations(gpx, 'x.gpx');
  ok('GPX 解析 2 航點（含自封閉、屬性順序不定）', r2.stations.length === 2);
  ok('GPX 名稱/高度正確', r2.stations[0].name === '竹子山' && r2.stations[0].alt === 1103);

  const json = JSON.stringify({ stations: [{ id: 'j', type: 'station', name: 'J', lat: 23, lng: 121, alt: 0 }] });
  const r3 = Parse.parseStations(json, 'x.json');
  ok('JSON 取代模式', r3.mode === 'replace' && r3.stations.length === 1);

  console.log('parse — 別人給的檔案、Excel 存的檔案');
  const utf8 = (s) => new TextEncoder().encode(s);
  ok('Big5（中文版 Excel 的 CSV）不會變亂碼', Parse.decodeText(new Uint8Array([0xa4, 0x6a, 0xa8, 0x7b, 0xa4, 0x73])) === '大肚山');
  ok('UTF-8 有沒有 BOM 都行', Parse.decodeText(utf8('\ufeff大肚山')) === '大肚山' && Parse.decodeText(utf8('大肚山')) === '大肚山');
  ok('UTF-16（Excel 的 Unicode 文字）', Parse.decodeText(new Uint8Array([0xff, 0xfe, 0x27, 0x59, 0x9a, 0x80, 0x71, 0x5c])) === '大肚山');
  const q = Parse.parseStations('名稱,緯度,經度,海拔(m),備註\r\n"山頂, 東側",23.4,120.9,300,"他說 ""可以"""\r\n乙,"23°28\'12""N","120°57\'26""E",,\r\n丙,2596286,245648,,\r\n', 'x.csv');
  ok('CSV 引號裡的逗號與引號', q.stations.length === 2 && q.stations[0].name === '山頂, 東側' && q.stations[0].note === '他說 "可以"');
  ok('CSV 欄名帶單位也認得', q.stations[0].alt === 300);
  ok('CSV 度分秒會換算（不會只讀到 23）', approx(q.stations[1].lat, 23.47, 1e-4) && approx(q.stations[1].lng, 120.95722, 1e-4));
  ok('CSV 座標不合理的列不收，並計數', q.skipped === 1);
  const cellOf = (la, lo) => Parse.parseStations(`name,lat,lng\nA,"${la.replace(/"/g, '""')}","${lo.replace(/"/g, '""')}"\n`, 'x.csv').stations[0];
  ok('CSV 一格塞兩個數字、夾字、經緯度填反的不收（不可以猜）', ['23.47 120.95', '約23.47', '23 28', "23°75'", 'E23.47', 'abc'].every((v) => !cellOf(v, '120.9')));
  ok('CSV 各種正常寫法都收', [['N23.47', 'E120.95'], ['北緯23.47度', '東經120.95度'], ['23 28 12', '120 57 0'], ["23°28.2'", '120.95°'], ['-23.47', '-120.95']]
    .every(([la, lo]) => { const r = cellOf(la, lo); return r && approx(Math.abs(r.lat), 23.47, 1e-3) && approx(Math.abs(r.lng), 120.95, 1e-3); }));
  ok('CSV 分號分隔', Parse.parseStations('name;lat;lng\nA;23.4;120.9\n', 'x.csv').stations.length === 1);
  const gx = Parse.parseStations("<gpx><wpt lat='23.4' lon='120.9'><name>A &amp; B&#23665;</name></wpt>" +
    '<wpt lat="23.4" lon="120.8"><name><![CDATA[甲<乙>]]></name></wpt><wpt lat="99" lon="120.8"/></gpx>', 'x.gpx');
  ok('GPX 名稱的代碼會還原、超出範圍的不收', gx.stations.length === 2 && gx.stations[0].name === 'A & B山' && gx.stations[1].name === '甲<乙>');
  const messy = Parse.parseStations(JSON.stringify({ me: { lat: 999, lng: 1 }, stations: [{ name: '沒有代號', lat: '24.1', lng: 121 },
    { id: 'x" onclick="', lat: 24.2, lng: 121 }, { id: 'nopos', name: '沒座標' }, null, { id: 'm', type: 'marker', name: '其實是標註', lat: 24, lng: 121 }],
    markers: [{ id: 'k', lat: 24, lng: 121.1, icon: '🚗', alt: 5, altSrc: 'user' }] }), 'x.json');
  ok('JSON：補代號、文字座標轉數字', messy.stations.length === 2 && messy.stations.every((s) => /^[\w.-]+$/.test(s.id) && s.type === 'station' && s.name) && messy.stations[0].lat === 24.1);
  ok('JSON：沒有座標的丟掉並計數、標註歸到標註', messy.skipped === 2 && messy.markers.length === 2 && messy.markers[0].name === '其實是標註');
  ok('JSON：我的位置不合理就當作沒有', messy.me === null && messy.markers[1].altSrc === 'user');
  const errOf = (t, n) => { try { Parse.parseStations(t, n); return ''; } catch (e) { return e.message; } };
  ok('壞掉的 JSON、Excel 檔、沒有經緯度欄：說得出原因', /損壞/.test(errOf('{"a":', 'x.json')) &&
    /CSV/.test(errOf('PK\u0003\u0004xx', 'x.xlsx')) && /欄名/.test(errOf('a,b\n1,2', 'x.csv')));
  const def = { a: 1, b: true, list: ['iss'], t: null };
  const nm = Parse.parseStations('名稱;緯度;經度;海拔;天線;真實高度\n甲;23,47;120,957;"3,952";0;\n乙;23.4;120.9;1200;;"1,250"\n', 'x.csv').stations;
  ok('海拔的千分位逗號、小數點用逗號、天線填 0', nm[0].alt === 3952 && nm[0].lat === 23.47 && nm[0].lng === 120.957 && nm[0].antenna === 0 &&
    nm[1].antenna === 6 && nm[1].trueAlt === 1250 && nm[0].trueAlt === undefined, JSON.stringify(nm));
  ok('設定只收認得的欄位、型別要對', JSON.stringify(Parse.cleanSettings({ a: 'x', b: false, list: [1], t: 'now', z: 9 }, def)) === '{"b":false,"list":["1"]}');
  const one = Parse.parseStations('name,lat,lng\n甲,23.4,120.9\n', 'x.csv').stations, other = Parse.parseStations('name,lat,lng\n乙,23.4,120.9\n', 'y.csv').stations;
  const m1 = Parse.mergePlaces([], one), m2 = Parse.mergePlaces(m1.list, one), m3 = Parse.mergePlaces(m1.list, other);
  ok('同一份檔案匯入兩次不會重複', m1.added === 1 && m2.added === 0 && m2.dup === 1 && m2.list.length === 1);
  const two = Parse.parseStations('name,lat,lng,freq\n合歡山,24.1423,121.2715,145.64\n合歡山,24.1423,121.2715,438.5\n', 'x.csv').stations;
  const f1 = Parse.mergePlaces([], two), f2 = Parse.mergePlaces(f1.list, two);
  ok('同一個站臺兩個頻率都留著，再匯入一次也不重複', f1.added === 2 && f2.added === 0 && Parse.mergePlaces([two[0]], [two[1]]).added === 1 && new Set(f1.list.map((t) => t.id)).size === 2);
  const noId = Parse.parseStations(JSON.stringify({ stations: [{ name: 'a', lat: 24, lng: 121 }], markers: [{ name: 'b', lat: 24, lng: 121 }] }), 'x.json');
  ok('沒寫代號的會補上，不會叫 undefined', !/undefined/.test(noId.stations[0].id + noId.markers[0].id) &&
    Parse.mergePlaces([], [{ name: 'a', lat: 1, lng: 1 }, { name: 'b', lat: 1, lng: 1 }]).list.map((t) => t.id).join() === 'p,p-2');
  ok('代號撞到會換一個', m3.added === 1 && new Set(m3.list.map((t) => t.id)).size === 2 &&
    Parse.mergePlaces([], one, [one[0].id]).list[0].id !== one[0].id);

  console.log('parse — 可能重複的提醒');
  const HH = [{ id: 'a', name: '合歡山台', lat: 24.1423, lng: 121.2715, freqMHz: 145.64 }, { id: 'b', name: '關山中繼台', lat: 23.2283, lng: 120.9118 },
    { id: 'c', name: '合歡山二台', lat: 24.1427, lng: 121.2715, freqMHz: 438.5 }];
  const la = (t) => { const r = Parse.lookAlikes(HH, t); return [r.near.map((x) => x.t.id).join(''), r.named.map((x) => x.t.id).join('')].join('/'); };
  ok('100 公尺內的都列出來，近的在前', la({ name: '新的', lat: 24.14235, lng: 121.2715 }) === 'ac/' && la({ name: '新的', lat: 24.1429, lng: 121.2715 }) === 'ca/');
  ok('差一公里就不算同一個地方', la({ name: '新的', lat: 24.1523, lng: 121.2715 }) === '/');
  const ar = (t) => { const r = Parse.lookAlikes(HH, t); return [r.near.length, r.around.map((x) => x.t.id).join('')].join('/'); };
  ok('差一兩百公尺：不算同一個地方，但列在附近', ar({ name: '新的', lat: 24.1405, lng: 121.2715 }) === '0/ac' && ar({ name: '新的', lat: 24.1423, lng: 121.2715 }) === '2/' && ar({ name: '新的', lat: 24.1523, lng: 121.2715 }) === '0/');
  const mk = [{ id: 'p', type: 'marker', name: '停車場', lat: 24.1423, lng: 121.2715 }];
  ok('標註要很近才算（同一個山頭常有好幾個）', Parse.lookAlikes(mk, { type: 'marker', name: '水源', lat: 24.1428, lng: 121.2715 }).near.length === 0 &&
    Parse.lookAlikes(mk, { type: 'marker', name: '水源', lat: 24.14235, lng: 121.2715 }).near.length === 1);
  const tw = (l) => [...Parse.twinIds(l)].sort().join('');
  ok('清單裡彼此重複的：同一個地方、頻率沒有不同', tw(HH) === '' && tw([...HH, { id: 'd', name: '另一個', lat: 24.1424, lng: 121.2716 }]) === 'acd' &&
    tw([...HH, { id: 'e', name: 'x', lat: 23.2283, lng: 120.9122, freqMHz: 145.7 }]) === 'be' && tw([]) === '');
  ok('同經度差很遠、同緯度差很遠都不算', tw([{ id: 'a', lat: 24, lng: 121 }, { id: 'b', lat: 24, lng: 121.002 }, { id: 'c', lat: 24.002, lng: 121 }]) === '');
  ok('名稱一樣但在別的地方也提醒（台／臺、空白、全形都算一樣）', la({ name: '關山 中繼臺', lat: 24.9, lng: 121.3 }) === '/b' &&
    Parse.lookAlikes([{ id: 'x', name: 'Ａ１站', lat: 23, lng: 121 }], { name: 'a1站', lat: 24, lng: 121 }).named.length === 1);
  ok('自己不算、沒有名稱也不算', la(HH[1]) === '/' && la({ name: '', lat: 24.9, lng: 121.3 }) === '/' && Parse.lookAlikes(null, HH[0]).near.length === 0);
  const fr = (f) => Parse.lookAlikes([HH[0]], { name: 'x', lat: 24.1423, lng: 121.2715, freqMHz: f }).near[0].freqDiffers;
  ok('頻率確定不同才標記；有一邊沒填不算', fr(438.5) === true && fr(145.64) === false && fr(undefined) === false && fr('') === false);
  const names = [['合歡山中繼台 24.1421, 121.2760', '合歡山中繼台'], ['站1 23.47 120.95', '站1'], ['合歡山（24.1421, 121.2760）', '合歡山'],
    ['合歡山 座標：24.1421, 121.2760', '合歡山'], ['名稱：關山台　北緯23度13分42秒 東經120度54分42秒', '關山台'], ['Taipei 101 25.0339,121.5645', 'Taipei 101'],
    ['STATION 24.1421,121.2760', 'STATION'], ['中興村架設位置 22.758,121.149', '中興村架設位置'],
    ['https://www.google.com/maps/place/%E5%90%88%E6%AD%A1%E5%B1%B1/@24.1421,121.276,15z', '合歡山']];
  const noName = ['24.1421, 121.2760', '23.4, 120.957', 'N24.1421 E121.2760', '北緯24度8分31秒，東經121度16分33秒', 'Lat: 24.1421 Lng: 121.2760', '座標:24.1421,121.2760',
    '經度121.2760 緯度24.1421', '我的位置 24.1421,121.2760', '23°28\'12"N 120°57\'26"E', '-23.47, -120.95', 'geo:24.1421,121.276', 'https://maps.google.com/?q=24.1421,121.276',
    'https://www.google.com/maps/place/23%C2%B028\'12.0%22N+120%C2%B057\'26.0%22E/@23.47,120.957,17z', 'https://www.google.com/maps/place/%E5%90/@24.1421,121.276,15z', '', null];
  const nameBad = names.filter(([s, w]) => Parse.nameIn(s) !== w).concat(noName.filter((s) => Parse.nameIn(s) !== '').map((s) => [s, '']));
  nameBad.forEach(([s, w]) => console.log('      名稱錯誤：', JSON.stringify(s), '→', JSON.stringify(Parse.nameIn(s)), '應為', JSON.stringify(w)));
  ok('連名稱一起貼：取得出名稱，只有座標時不會亂取', !nameBad.length);
  ok('上面這些座標本身都讀得到', names.every(([s]) => Parse.parseLatLng(s)));

  console.log('parse — 萬用座標');
  const coordCases = [
    ['23.47, 120.957', 23.47, 120.957],
    ['N23.47 E120.957', 23.47, 120.957],
    ['23.47N, 120.957E', 23.47, 120.957],
    ["23°28'12\"N 120°57'25\"E", 23.47, 120.9569],
    ['23 28 12 N, 120 57 25 E', 23.47, 120.9569],
    ['S23.47 W120.957', -23.47, -120.957],
  ];
  coordCases.forEach(([s, la, lo]) => {
    const r = Parse.parseLatLng(s);
    ok('座標 ' + s, r && approx(r.lat, la, 0.01) && approx(r.lng, lo, 0.01));
  });
  ok('無效座標回傳 null', Parse.parseLatLng('abc') === null && Parse.parseLatLng('999,999') === null);

  // 看得懂的寫法：每一組裡全部都要解析到同一點
  const YS = [23 + 28 / 60 + 12 / 3600, 120 + 57 / 60 + 26 / 3600];   // 23°28'12" 120°57'26"
  const DEC = [23.47, 120.9573];
  const same = (name, want, list) => {
    const bad = list.filter((s) => {
      const r = Parse.parseLatLng(s);
      return !(r && Math.abs(r.lat - want[0]) < 2e-5 && Math.abs(r.lng - want[1]) < 2e-5);
    });
    ok(name, bad.length === 0);
    bad.forEach((s) => console.log('      解析錯誤：', JSON.stringify(s), '→', JSON.stringify(Parse.parseLatLng(s))));
  };
  same('中文度分秒（北緯／東經，順序顛倒也行）', YS, ['北緯23°28\'12" 東經120°57\'26"',
    '北緯23度28分12秒，東經120度57分26秒', '東經120度57分26秒 北緯23度28分12秒']);
  same('度分秒沒寫 N/E、各種引號', YS, ['23°28\'12" 120°57\'26"', '23 28 12 120 57 26', '23 28 12, 120 57 26',
    '23-28-12N 120-57-26E', "23°28'12''N 120°57'26''E", '23°28′12″N 120°57′26″E', '23º28’12”N, 120º57’26”E',
    '1 23°28\'12"N 120°57\'26"E', '玉山 23°28\'12"N 120°57\'26"E']);
  same('經度寫在前面', DEC, ['120.9573, 23.4700', 'E120.9573N23.4700', '120.9573E23.4700N',
    '經度120.9573 緯度23.47', '[120.9573, 23.47]', '120.9573,23.4700,100.5']);
  same('全形字、標籤、換行、隱形字元', DEC, ['２３．４７，１２０．９５７３', '緯度：23.47 經度：120.9573',
    'Latitude 23.47 Longitude 120.9573', '{"lat":"23.47","lng":"120.9573"}', '23.47\n120.9573', '\u202a23.47, 120.9573\u202c']);
  same('夾雜地名、編號、海拔、天線高', DEC, ['玉山23.47,120.9573', '玉山主峰 3952m 23.47, 120.9573',
    '站1 23.47 120.9573', '1, 23.47, 120.9573', '23.47, 120.9573, 3952', '天線 6.5 23.4700 120.9573', 'WGS84 23.47 120.9573']);
  same('地圖網址（Google／Apple／OSM／geo:）', DEC, [
    'https://www.google.com/maps/place/%E7%8E%89%E5%B1%B1/@23.4699,120.9571,15z/data=!4m6!3m5!1s0x346ec1!8m2!3d23.47!4d120.9573',
    'https://www.google.com/maps/@23.47,120.9573,15z', 'https://www.google.com/maps/search/?api=1&query=23.47%2C120.9573',
    'https://www.google.com/maps/search/23.47,+120.9573?entry=tts', 'https://maps.apple.com/?ll=23.47,120.9573&q=Pin',
    'https://maps.apple.com/place?coordinate=23.47,120.9573&name=x', 'https://www.openstreetmap.org/#map=15/23.47/120.9573',
    'geo:23.47,120.9573?z=15', '玉山 23.47,120.9573 https://maps.app.goo.gl/x0Yz0AbC12']);
  // 看不懂就要說看不懂：猜錯會把站臺放到地球另一邊（曾把短網址解成緯度 0、經度 0）
  const garbage = ['https://maps.app.goo.gl/x0Yz0AbC12dE3fG4', 'maps.app.goo.gl/12ab34', 'https://example.com/12/34',
    'https://www.google.com/maps/place/%E7%8E%89%E5%B1%B1', 'TWD97 245648 2596286', '245648, 2596286', 'C2GQ+4X 玉山',
    '1 23.47 120.9573', '1 23.47N 120.9573E', '站1 號2', '玉山 3952', '0912-345-678', '23.47', '23.47N 120.95',
    '台中市西屯區台灣大道三段99號', '100號 3樓', '2026/12/24 04:13', "23°75'N 120°57'E", '23°28\'75"N 120°57\'26"E', '23 75 N 120 57 E'];
  const guessed = garbage.filter((s) => Parse.parseLatLng(s) !== null);
  ok('不是座標的文字一律不猜', guessed.length === 0);
  guessed.forEach((s) => console.log('      不該解析：', JSON.stringify(s), '→', JSON.stringify(Parse.parseLatLng(s))));
  ok('看不懂時說得出原因', /短網址/.test(Parse.coordProblem('https://maps.app.goo.gl/x0Y')) &&
    /TWD97/.test(Parse.coordProblem('245648, 2596286')) && /網址/.test(Parse.coordProblem('https://example.com/1')) &&
    /看不懂/.test(Parse.coordProblem('xyz')) && Parse.coordProblem('') === '' && Parse.coordProblem('23.47,120.95') === '');

  console.log('parse/geo — 海拔不知道 ≠ 0');
  const noAlt = Parse.parseStations('name,lat,lng,alt,type\n甲,23.4,120.9,,\n乙,23.4,120.9,0,\n丙,23.4,120.9,abc,標註\n', 'x.csv');
  ok('CSV 沒填海拔 → null，填 0 才是 0', noAlt.stations[0].alt === null && noAlt.stations[1].alt === 0 && noAlt.markers[0].alt === null);
  ok('CSV 沒有海拔欄位 → null', Parse.parseStations('lat,lng\n23.4,120.9\n', 'x.csv').stations[0].alt === null);
  ok('GPX 沒有 <ele> → null', r2.stations[1].alt === null);
  ok('altKnown：null／空白／未填都是不知道，0 是知道', !Geo.altKnown({ alt: null }) && !Geo.altKnown({ alt: '' }) &&
    !Geo.altKnown({}) && !Geo.altKnown(null) && !Geo.altKnown({ alt: NaN }) && Geo.altKnown({ alt: 0 }) && Geo.altKnown({ alt: 3952 }));
  ok('altKnown：填了真實高度就算知道', Geo.altKnown({ alt: null, trueAlt: 3080 }));
  ok('山峰與標註不加預設天線，站臺才加', Geo.targetTopAlt({ type: 'peak', alt: 3952 }, 6) === 3952 &&
    Geo.targetTopAlt({ type: 'marker', alt: 100 }, 6) === 100 && Geo.targetTopAlt({ type: 'station', alt: 100 }, 6) === 106);

  console.log('geo/elevation — 目標真實高度覆蓋');
  ok('無 trueAlt → 海拔+天線', Geo.targetTopAlt({ alt: 1000, antenna: 30 }) === 1030);
  ok('有 trueAlt → 覆蓋為優先高度', Geo.targetTopAlt({ alt: 1000, antenna: 30, trueAlt: 3080 }) === 3080);
  ok('trueAlt 空字串視為未填', Geo.targetTopAlt({ alt: 1000, antenna: 30, trueAlt: '' }) === 1030);
  ok('usesTrueAlt 判斷正確',
    Geo.usesTrueAlt({ trueAlt: 3080 }) && !Geo.usesTrueAlt({ trueAlt: '' }) && !Geo.usesTrueAlt({}));
  {
    const D = 50000, N = 50, prof = [];
    for (let i = 0; i <= N; i++) prof.push({ dist: (D * i) / N, ground: i === N ? 500 : 100 });
    const noOv = Elevation.analyzePath(prof, { obsAntenna: 3, tgtAntenna: 10, freqMHz: 145 });
    const ov = Elevation.analyzePath(prof, { obsAntenna: 3, tgtAntenna: 10, tgtTopAlt: 3000, freqMHz: 145 });
    ok('analyzePath 無覆蓋 h2 = 地面+天線', noOv.h2 === 510);
    ok('analyzePath tgtTopAlt 覆蓋 h2', ov.h2 === 3000);
  }
  {
    const r = Parse.parseStations('name,lat,lng,alt,真實高度\nA,23.4,120.9,1000,3080\nB,23.5,120.8,900,\n', 'x.csv');
    ok('CSV 匯入真實高度', r.stations[0].trueAlt === 3080);
    ok('CSV 真實高度留空則不設', r.stations[1].trueAlt === undefined);
  }

  console.log('sky — 天文位置');
  const jd0 = Sky.julianDate(new Date(Date.UTC(2000, 0, 1, 12, 0, 0)));
  const sun0 = Sky.sunEqu(jd0);
  ok('太陽@J2000 RA ~281.3°', approx(sun0.ra, 281.3, 0.5));
  ok('太陽@J2000 Dec ~-23.0°', approx(sun0.dec, -23.0, 0.3));
  const objs = Sky.skyObjects(new Date(Date.UTC(2026, 5, 21, 4, 0, 0)), 25.03, 121.56);
  const pol = objs.find((o) => o.name.includes('Polaris'));
  ok('北極星仰角 ≈ 緯度', approx(pol.alt, 25.03, 1.0));
  ok('北極星方位 ≈ 北', pol.az < 3 || pol.az > 357);
  ok('五大行星皆計算', objs.filter((o) => o.type === 'planet').length === 5);
  ok('所有天體 alt/az 在範圍內', objs.every((o) => o.alt >= -90 && o.alt <= 90 && o.az >= 0 && o.az <= 360));

  console.log('sky — 衛星視角');
  const over = Sky.lookAngles({ lat: 25, lng: 121, alt: 0 }, { lat: 25, lng: 121, altKm: 420 });
  ok('衛星正上方 → 仰角 ~90°', approx(over.el, 90, 0.5));
  ok('衛星正上方 → 距離 ~420 km', approx(over.rangeKm, 420, 5));
  const north = Sky.lookAngles({ lat: 25, lng: 121, alt: 0 }, { lat: 28, lng: 121, altKm: 420 });
  ok('衛星偏北 → 方位 ~0°(北)', north.az < 3 || north.az > 357);
  ok('lookAnglesEcef 與 lookAngles 一致', (() => {
    const o = { lat: 23.5, lng: 120.8, alt: 100 };
    const g = { lat: 25.2, lng: 122.1, altKm: 420 };
    const a = Sky.lookAngles(o, g);
    const b = Sky.lookAnglesEcef(o, Sky.geodeticToEcef(g.lat, g.lng, g.altKm * 1000));
    return approx(a.az, b.az, 1e-9) && approx(a.el, b.el, 1e-9);
  })());

  console.log('sky — 衛星過境預測');
  {
    // 赤道圓軌道有解析解可對照：
    // 軌道角速度 ω = √(μ/r³)，地面軌跡相對地表東移 ω − 地球自轉率。
    const R_EQ = 6378137, H = 420000, r = R_EQ + H;
    const wSat = Math.sqrt(3.986004418e14 / (r * r * r)) * 180 / Math.PI;  // °/s
    const wRel = wSat - 360.9856 / 86400;                                   // 相對地表 °/s
    const T0 = Date.UTC(2026, 9, 10, 0, 0, 0);
    const obs = { lat: 0, lng: 121, alt: 0 };
    // 衛星現在在觀測者西方 60°，往東飛 → 預計 60/wRel 秒後從頭頂通過
    const mk = (dt) => ({ lat: 0, lng: 61 + wRel * dt, altKm: 420, t: T0 + dt * 1000 });
    // 正頭頂通過時仰角在尖峰附近每秒變化數度，取樣細一點才能驗證最大仰角
    const passes = Sky.predictPasses(mk(0), mk(10), obs, { hours: 2, stepS: 5 });
    ok('找到過境', passes.length >= 1);
    const p = passes[0];
    const expectT = T0 + (60 / wRel) * 1000;
    ok('過境最高點時間與解析解相符 (±60s)', Math.abs(p.maxT - expectT) < 60000);
    ok('正頭頂通過 → 最大仰角 >85°', p.maxEl > 85);
    // 仰角 0° 的覆蓋半角 = acos(R/r) ≈ 20.24° → 全程約 670 秒
    const durS = (p.end - p.start) / 1000;
    ok('過境時長 ~670s（500–800s）', durS > 500 && durS < 800);
    ok('start < maxT < end', p.start <= p.maxT && p.maxT <= p.end);

    // 觀測者緯度 25° > 赤道軌道覆蓋半角 20.24° → 永遠不過境
    const far = Sky.predictPasses(mk(0), mk(10), { lat: 25, lng: 121, alt: 0 }, { hours: 6 });
    ok('軌道覆蓋不到的緯度 → 無過境', far.length === 0);

    ok('兩筆資料時間相同 → 回傳空陣列',
      Sky.predictPasses(mk(0), mk(0), obs, { hours: 1 }).length === 0);
    ok('缺資料 → 回傳空陣列', Sky.predictPasses(null, mk(10), obs).length === 0);
  }

  console.log('groups — 群組分類與配色');
  {
    ok('內建群組取得顏色', Groups.resolve('north').color === '#4da3ff');
    ok('依 type 落到預設群組',
      Groups.groupIdOf({ type: 'peak' }) === 'peak' && Groups.groupIdOf({ type: 'marker' }) === 'mark');
    ok('群組顏色只收色碼', Groups.register('怪色', '怪色', 'red;background:url(x)').color === Groups.autoColor('怪色') &&
      Groups.register('好色', '好色', '#12abEF').color === '#12abEF');
    ok('明確 group 優先於 type', Groups.groupIdOf({ type: 'peak', group: 'north' }) === 'north');
    ok('寫「北部」就是內建的北部，不會變出第二個同名群組',
      Groups.groupIdOf({ type: 'station', group: '北部' }) === 'north' && Groups.register('北部', '北部') === Groups.resolve('north') &&
      Groups.learn([{ type: 'station', group: '北部' }]).filter((g) => g.name === '北部').length === 1);
    // 沒看過的群組自動註冊，且同名永遠同色
    const c1 = Groups.colorOf({ type: 'station', group: '花東線' });
    const c2 = Groups.colorOf({ type: 'station', group: '花東線' });
    ok('未知群組自動註冊且顏色穩定', c1 === c2 && /^#[0-9a-f]{6}$/i.test(c1));
    ok('不同群組通常不同色', Groups.autoColor('甲線') !== Groups.autoColor('乙線'));

    const ents = [
      { id: 'a', type: 'station', group: 'north' },
      { id: 'b', type: 'station', group: 'south' },
      { id: 'c', type: 'peak' },
      { id: 'd', type: 'station', group: 'north' },
    ];
    ok('isHidden 只認被藏的群組',
      Groups.isHidden(ents[0], ['north']) && !Groups.isHidden(ents[1], ['north']));
    ok('visible 過濾掉隱藏群組', Groups.visible(ents, ['north']).length === 2);
    ok('visible 空隱藏清單 → 全數保留', Groups.visible(ents, []).length === 4);
    const parts = Groups.partition(ents);
    ok('partition 分成 3 組', parts.length === 3);
    ok('partition 內建群組排序在前（北部先於南部）',
      parts[0].group.id === 'north' && parts[1].group.id === 'south');
    ok('partition 各組數量正確', parts[0].items.length === 2 && parts[2].items.length === 1);
    ok('learn 後新群組出現在 all()',
      Groups.learn([{ type: 'station', group: '南橫線' }]).some((g) => g.id === '南橫線'));
  }

  console.log('sky — 星座連線');
  {
    const dipper = Sky.CONSTELLATIONS.find((c) => c.id === 'bigdipper');
    ok('有北斗七星', !!dipper);
    const keys = new Set(dipper.lines.flat());
    ok('北斗七星剛好 7 顆星', keys.size === 7);
    ok('北斗七星含天樞與搖光', keys.has('dubhe') && keys.has('alkaid'));
    // 每條連線的兩端都必須在星表裡，否則畫出來會斷線
    const missing = [];
    Sky.CONSTELLATIONS.forEach((c) => c.lines.flat().forEach((k) => {
      if (!Sky.STAR_BY_KEY.has(k)) missing.push(c.id + ':' + k);
    }));
    ok('所有星座引用的星都存在於星表 (' + (missing.join(',') || '無缺漏') + ')', missing.length === 0);
    ok('星表 key 不重複', new Set(Sky.STARS.map((s) => s.key)).size === Sky.STARS.length);

    const date = new Date(Date.UTC(2026, 2, 15, 14, 0, 0)); // 台灣時間深夜
    const cons = Sky.constellationLines(date, 25.03, 121.56);
    ok('回傳若干星座', cons.length > 0);
    ok('每組都有線段與星點', cons.every((c) => c.segments.length > 0 && c.stars.length > 0));
    ok('線段端點 az/alt 在合理範圍', cons.every((c) => c.segments.every((s) =>
      s.a.az >= 0 && s.a.az <= 360 && s.a.alt >= -90 && s.a.alt <= 90 &&
      s.b.az >= 0 && s.b.az <= 360 && s.b.alt >= -90 && s.b.alt <= 90)));
    ok('label 方位在 0..360', cons.every((c) => c.label.az >= 0 && c.label.az <= 360));
    ok('only 選項可只取單一星座',
      Sky.constellationLines(date, 25.03, 121.56, { only: ['orion'], minAlt: -90 }).length === 1);

    // 天權 3.31 等：星等上限 2.2 時本來看不到，開星座連線才會補進來
    const plain = Sky.skyObjects(date, 25.03, 121.56, { maxMag: 2.2 });
    const withCon = Sky.skyObjects(date, 25.03, 121.56, { maxMag: 2.2, constellations: true });
    ok('一般模式不含天權(3.31等)', !plain.some((o) => o.starKey === 'megrez'));
    ok('開星座連線時補上天權，避免斗杓缺角', withCon.some((o) => o.starKey === 'megrez'));
    ok('開星座連線不影響亮星', withCon.some((o) => o.starKey === 'vega'));

    // 方位向量平均：0° 與 360° 附近的星不該平均成 180°
    const c = Sky.centroid([{ az: 350, alt: 10 }, { az: 10, alt: 20 }]);
    ok('centroid 跨 0° 接縫正確 (~0°)', c.az < 3 || c.az > 357);
    ok('centroid 仰角取平均', approx(c.alt, 15, 0.001));
  }

  console.log('elevation — 天際線（山體輪廓）');
  {
    // 單一射線：近處高山應勝過遠處矮丘
    const rays = [
      { az: 0, pts: [{ dist: 1000, ground: 600 }, { dist: 20000, ground: 900 }] },
      { az: 90, pts: [{ dist: 5000, ground: 100 }] },
      { az: 180, pts: [{ dist: 5000, ground: null }] },   // 沒有高程資料
    ];
    const sl = Elevation.skylineFromRays(rays, 100);
    ok('每個方位各一筆', sl.length === 3);
    ok('依方位排序', sl[0].az === 0 && sl[1].az === 90 && sl[2].az === 180);
    ok('近山(1km/600m)勝過遠丘(20km/900m)', sl[0].dist === 1000);
    ok('稜線仰角 ~26.6°', approx(sl[0].elev, 26.57, 0.2));
    ok('與觀測者同高的遠處地面 → 仰角為負（地球曲率）', sl[1].elev < 0);
    ok('無高程資料的方位 elev 為 null', sl[2].elev === null);

    // 曲率修正：同樣高度的地面，越遠仰角越低
    const flat = [{ az: 0, pts: [{ dist: 5000, ground: 500 }] }, { az: 1, pts: [{ dist: 50000, ground: 500 }] }];
    const f = Elevation.skylineFromRays(flat, 0);
    ok('同高地面：遠者仰角較低', f[1].elev < f[0].elev);

    // 山頭偵測：兩個明顯突起
    const ring = [];
    for (let i = 0; i < 36; i++) {
      const e = 5 + 10 * Math.exp(-((i - 6) ** 2) / 4) + 6 * Math.exp(-((i - 24) ** 2) / 4);
      ring.push({ az: i * 10, elev: e, dist: 10000, ground: 1000 });
    }
    const peaks = Elevation.skylinePeaks(ring);
    ok('找出 2 座山頭', peaks.length === 2);
    ok('最突出者排第一且突起度最大',
      peaks[0].prominence >= peaks[1].prominence && approx(peaks[0].az, 60, 1));
    ok('平坦天際線沒有山頭',
      Elevation.skylinePeaks(ring.map((p) => ({ ...p, elev: 5 }))).length === 0);
    ok('點數不足時回傳空陣列', Elevation.skylinePeaks([{ az: 0, elev: 1 }]).length === 0);
  }

  console.log('elevation — 高程服務限流處理 (429)');
  {
    const savedFetch = global.fetch;
    const pt = [{ lat: 10.1234, lng: 20.1234 }];

    // 1) 被限流且不重試 + tolerateFailures → 回 null，不整個失敗
    let calls = 0;
    global.fetch = async () => { calls++; return { ok: false, status: 429, headers: { get: () => null } }; };
    let chunkErr = null;
    const soft = await Elevation.fetchElevations(pt, {
      maxRetry: 0, tolerateFailures: true, onChunkError: (e) => { chunkErr = e; },
    });
    ok('429 且容忍失敗 → 該點為 null', soft.length === 1 && soft[0] === null);
    ok('429 訊息說明是限流', /429|頻繁/.test(chunkErr.message));
    ok('maxRetry=0 只送一次', calls === 1);

    // 2) 不容忍失敗時要拋出（路徑分析仍需要明確失敗）
    calls = 0;
    let threw = null;
    try {
      await Elevation.fetchElevations([{ lat: 11.5, lng: 21.5 }], { maxRetry: 0 });
    } catch (e) { threw = e; }
    ok('未開容忍時 429 會拋出', threw !== null && /429|頻繁/.test(threw.message));

    // 3) 第一次 429、第二次成功 → 自動重試後拿到資料
    calls = 0;
    const retries = [];
    global.fetch = async (url) => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, headers: { get: (h) => (h === 'Retry-After' ? '0' : null) } };
      const u = new URL(url);
      const n = u.searchParams.get('latitude').split(',').length;
      return { ok: true, json: async () => ({ elevation: Array(n).fill(1234) }) };
    };
    const retried = await Elevation.fetchElevations([{ lat: 12.75, lng: 22.75 }], {
      maxRetry: 2, onRetry: (n, wait, status) => retries.push({ n, status }),
    });
    ok('429 後自動重試並成功取得高程', retried[0] === 1234);
    ok('重試了一次且回報狀態碼', retries.length === 1 && retries[0].status === 429);

    global.fetch = savedFetch;
  }

  console.log('parse — 標註與群組欄位');
  {
    const csv = 'name,lat,lng,alt,type,群組,icon,備註\n' +
      '甲台,23.4,120.9,3000,station,南橫線,,主力中繼\n' +
      '停車場,23.5,120.8,2300,標註,登山,🚗,可停十輛\n';
    const r = Parse.parseStations(csv, 'x.csv');
    ok('CSV 站臺與標註分流', r.stations.length === 1 && r.markers.length === 1);
    ok('CSV 站臺帶入群組', r.stations[0].group === '南橫線');
    ok('CSV 站臺帶入備註', r.stations[0].note === '主力中繼');
    ok('CSV 標註型別/圖示/備註正確',
      r.markers[0].type === 'marker' && r.markers[0].icon === '🚗' && r.markers[0].note === '可停十輛');
    ok('CSV 標註帶入群組', r.markers[0].group === '登山');

    const noType = Parse.parseStations('name,lat,lng\nA,23,121\n', 'x.csv');
    ok('沒有 type 欄時全部視為站臺', noType.stations.length === 1 && noType.markers.length === 0);

    const json = JSON.stringify({
      stations: [{ id: 's1', type: 'station', name: 'S', lat: 23, lng: 121, alt: 0 }],
      markers: [{ id: 'm1', type: 'marker', name: 'M', lat: 23.1, lng: 121.1, alt: 0, icon: '⭐' }],
      groups: [{ id: 'g1', name: '自訂線', color: '#123456' }],
    });
    const rj = Parse.parseStations(json, 'x.json');
    ok('JSON 一併還原標註', rj.markers.length === 1 && rj.markers[0].icon === '⭐');
    ok('JSON 一併還原群組定義', rj.groups[0].color === '#123456');
    ok('JSON 無 markers 欄位時為空陣列',
      Parse.parseStations('{"stations":[]}', 'x.json').markers.length === 0);
    ok('GPX 回傳空標註陣列',
      Parse.parseStations('<gpx><wpt lat="24" lon="121"/></gpx>', 'x.gpx').markers.length === 0);
  }

  console.log('elevation — DEM 地形圖磚（Terrarium PNG）');
  {
    const zlib = require('zlib');
    ok('Terrarium 解碼：海平面', Elevation.decodeTerrarium(128, 0, 0) === 0);
    ok('Terrarium 解碼：3952m', Elevation.decodeTerrarium(143, 112, 0) === 3952);
    ok('Terrarium 解碼：小數（B 通道）', Elevation.decodeTerrarium(128, 10, 128) === 10.5);

    // 圖磚座標：玉山 z10 應落在 x=856、y=456 附近（已用實際圖磚對照過）
    const t = Elevation.tileCoord(23.47, 120.9573, 10);
    ok('tileCoord 玉山 z10 → x≈856.06', approx(t.x, 856.06, 0.01));
    ok('tileCoord 緯度越北 y 越小', Elevation.tileCoord(25, 121, 10).y < Elevation.tileCoord(23, 121, 10).y);

    // pickZoom：點越分散，層級越低（圖磚數維持上限內）
    const ring = [];
    for (let i = 0; i < 96; i++) ring.push(Geo.destination({ lat: 24.1, lng: 120.7 }, i * 3.75, 90000));
    const zFar = Elevation.pickZoom(ring, { maxTiles: 16 });
    const zOne = Elevation.pickZoom([{ lat: 24.1, lng: 120.7 }], { maxTiles: 16 });
    ok('pickZoom 單點取最高層級 (12)', zOne === 12);
    ok('pickZoom 90km 環 → 較低層級且圖磚 ≤16', zFar <= 10 && (() => {
      const set = new Set(ring.map((p) => { const c = Elevation.tileCoord(p.lat, p.lng, zFar); return Math.floor(c.x) + '/' + Math.floor(c.y); }));
      return set.size <= 16;
    })());

    // 自己編一張 Terrarium PNG：海拔 = 1000 + 10·x − 5·y，五種濾波器輪流用
    function makePng(w, h, elevAt) {
      const bpp = 3, stride = w * bpp;
      const rows = [];
      for (let y = 0; y < h; y++) {
        const r = Buffer.alloc(stride);
        for (let x = 0; x < w; x++) {
          const v = elevAt(x, y) + 32768;
          r[x * 3] = Math.floor(v / 256); r[x * 3 + 1] = Math.floor(v) % 256; r[x * 3 + 2] = Math.round((v % 1) * 256);
        }
        rows.push(r);
      }
      const out = [];
      for (let y = 0; y < h; y++) {
        const f = y % 5, cur = rows[y], prev = y ? rows[y - 1] : Buffer.alloc(stride);
        const enc = Buffer.alloc(stride + 1); enc[0] = f;
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
          let pr = 0;
          if (f === 1) pr = a; else if (f === 2) pr = b; else if (f === 3) pr = (a + b) >> 1;
          else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
          enc[i + 1] = (cur[i] - pr) & 255;
        }
        out.push(enc);
      }
      const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(td) >>> 0 : 0);
        return Buffer.concat([len, td, crc]);
      };
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
      return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(Buffer.concat(out))), chunk('IEND', Buffer.alloc(0))]);
    }
    const plane = (x, y) => 1000 + 10 * x - 5 * y;
    const png = makePng(256, 256, plane);
    const dec = await Elevation.decodeTerrariumPng(png);
    let maxErr = 0;
    for (let y = 0; y < 256; y += 7) for (let x = 0; x < 256; x += 7) {
      maxErr = Math.max(maxErr, Math.abs(dec.data[y * 256 + x] - plane(x, y)));
    }
    ok('PNG 解碼尺寸 256×256', dec.w === 256 && dec.h === 256);
    ok('PNG 解碼（五種濾波器）與原值一致 <0.01m', maxErr < 0.01);
    let bad = null;
    try { await Elevation.decodeTerrariumPng(Buffer.from('not a png')); } catch (e) { bad = e; }
    ok('非 PNG 會拋錯（交給備援）', bad !== null);

    // fetchElevations 走 DEM：mock S3 回傳上面那張圖磚
    const savedFetch = global.fetch;
    let s3 = 0, meteo = 0;
    global.fetch = async (url) => {
      if (/elevation-tiles-prod/.test(url)) {
        s3++;
        return { ok: true, status: 200, arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.length) };
      }
      meteo++;
      return { ok: false, status: 500, headers: { get: () => null } };
    };
    Elevation.setDemEnabled(true);
    Elevation._cache.clear();
    Elevation._demTiles.clear();
    // 取 z12 某圖磚內的已知像素中心位置，反推經緯度
    const z = 12, tx = 3425, ty = 1752;
    const px = 100.5, py = 60.5;   // 像素中心 → 應精確取到 plane(100, 60)
    const n = Math.pow(2, z);
    const lng = (tx + px / 256) / n * 360 - 180;
    const yy = (ty + py / 256) / n;
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * yy))) * 180 / Math.PI;
    const vals = await Elevation.fetchElevations([{ lat, lng }], { zMax: 12, dem: true });
    ok('DEM 取樣值正確（像素中心 = 1000+10·100−5·60 = 1700）', approx(vals[0], 1700, 0.5));
    ok('有走 DEM、沒去問 open-meteo', s3 >= 1 && meteo === 0);
    // 同一張圖磚再查不重抓
    const s3Before = s3;
    await Elevation.fetchElevations([{ lat: lat + 0.001, lng: lng + 0.001 }], { zMax: 12 });
    ok('同一張圖磚命中記憶體快取（不重抓）', s3 === s3Before);

    // 遠距離用的粗圖磚查到的值，不可以拿來當那個地點的海拔（玉山在 z10 少 86 m）
    const here = [{ lat: lat + 0.002, lng }];
    await Elevation.fetchElevations(here, { zoom: 9 });
    s3 = 0;
    await Elevation.fetchElevations(here, { zoom: 13 });
    ok('低解析查過的點，要高解析時會重查', s3 === 1);
    await Elevation.fetchElevations(here, { zoom: 9 });
    ok('反過來就直接用高解析的值', s3 === 1);

    // 剖面逐像素取樣：每張圖磚中間有一道 100 m 寬、1500 m 高的山脊，96 點（每點隔 1 km）會漏掉
    const okPng = (b) => async () => ({ ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) });
    const ridged = makePng(256, 256, (x) => (x >= 127 && x <= 129 ? 1500 : 200)), A = { lat: 23.5, lng: 120.5 }, B = { lat: 23.5, lng: 121.45 };
    const saved = global.fetch;
    global.fetch = okPng(ridged);
    Elevation._cache.clear(); Elevation._demTiles.clear();
    const prof = await Elevation.buildProfile(A, B);
    const hits = prof.reduce((n, p, i) => n + (p.ground > 1400 && !(i && prof[i - 1].ground > 1400) ? 1 : 0), 0);
    ok(`剖面不漏掉狹窄的稜線（${prof.length} 點、${hits} 道）`, prof.length === 1501 && hits >= 10);
    ok('剖面頭尾對得上兩端', prof[0].dist === 0 && approx(prof[1500].dist, Geo.distance(A, B), 1));
    global.fetch = async (url) => (/elevation-tiles-prod/.test(url) ? { ok: false, status: 503 }
      : { ok: true, json: async () => ({ elevation: Array(new URL(url).searchParams.get('latitude').split(',').length).fill(50) }) });
    Elevation._cache.clear(); Elevation._demTiles.clear();
    const sparse = await Elevation.buildProfile(A, B);
    ok('圖磚抓不到 → 剖面退回 96 段，走備援', sparse.length === 97 && sparse.every((p) => p.ground === 50));
    // 只有一部分圖磚抓不到：抓到的照用，備援只補缺的點
    let asked = 0;
    const half = okPng(ridged);
    global.fetch = async (url) => {
      if (/elevation-tiles-prod/.test(url)) return Number(url.split('/').slice(-2)[0]) % 2 ? half() : { ok: false, status: 503 };
      const k = new URL(url).searchParams.get('latitude').split(',').length;
      asked += k;
      return { ok: true, json: async () => ({ elevation: Array(k).fill(50) }) };
    };
    Elevation._cache.clear(); Elevation._demTiles.clear();
    const mixed = await Elevation.buildProfile(A, B);
    ok(`部分圖磚抓不到 → 只向備援補缺的（97 點中補 ${asked} 點）`, mixed.length === 97 && asked > 10 && asked < 90 &&
      mixed.filter((p) => p.ground === 50).length === asked && approx(mixed[96].dist, Geo.distance(A, B), 1));
    global.fetch = saved;

    // 圖磚抓不到 → 自動退回 open-meteo
    Elevation._cache.clear(); Elevation._demTiles.clear();
    s3 = 0; meteo = 0;
    global.fetch = async (url) => {
      if (/elevation-tiles-prod/.test(url)) { s3++; return { ok: false, status: 403 }; }
      meteo++;
      const u = new URL(url);
      const k = u.searchParams.get('latitude').split(',').length;
      return { ok: true, json: async () => ({ elevation: Array(k).fill(321) }) };
    };
    const fb = await Elevation.fetchElevations([{ lat: 23.1, lng: 121.1 }], { maxRetry: 0 });
    ok('DEM 失敗 → 退回 open-meteo 取得 321m', fb[0] === 321 && s3 >= 1 && meteo === 1);

    // 海底地形一律視為海面 0m（視線看到的是海面）
    const sea = makePng(256, 256, () => -150);
    global.fetch = async (url) => ({ ok: true, status: 200,
      arrayBuffer: async () => sea.buffer.slice(sea.byteOffset, sea.byteOffset + sea.length) });
    Elevation._cache.clear(); Elevation._demTiles.clear();
    const sv = await Elevation.fetchElevations([{ lat: 22.0, lng: 119.0 }]);
    ok('海底 −150m 夾為 0m', sv[0] === 0);

    // 去雜訊：海岸線上的單點尖刺（實際圖磚就有 +2567m 夾在 −792m 旁邊）
    {
      const W = 7, d = new Float32Array(W * W).fill(100);
      d[3 * W + 3] = 2600;                       // 孤立尖刺
      d[1 * W + 1] = 1400; d[1 * W + 2] = 2500;  // 成對尖刺
      const out = Elevation.despikeTile({ w: W, h: W, data: d }, 35).data;
      ok('despike：孤立尖刺被壓回四周高度', approx(out[3 * W + 3], 100, 1));
      ok('despike：成對尖刺也壓得掉', out[1 * W + 1] < 200 && out[1 * W + 2] < 200);
      // 一道陡稜線（35m 像素、兩側每格掉 80 m ≈ 66°）與稜線上的山頭
      const r = new Float32Array(W * W).fill(1300);
      for (let x = 0; x < W; x++) { r[2 * W + x] = 1420; r[3 * W + x] = 1500; r[4 * W + x] = 1420; }
      r[3 * W + 3] = 1580;
      const ro = Elevation.despikeTile({ w: W, h: W, data: r }, 35).data;
      ok('despike：陡稜線與稜線上的山頭不受影響',
        ro[3 * W + 3] === 1580 && ro[3 * W + 0] === 1500 && ro[2 * W + 2] === 1420);
    }

    // computeSkyline 走 DEM：每張圖磚都是 500m 高台
    {
      const flat500 = makePng(256, 256, () => 500);
      let tiles = 0;
      global.fetch = async (url) => {
        if (!/elevation-tiles-prod/.test(url)) return { ok: false, status: 500, headers: { get: () => null } };
        tiles++;
        return { ok: true, status: 200, arrayBuffer: async () => flat500.buffer.slice(flat500.byteOffset, flat500.byteOffset + flat500.length) };
      };
      Elevation.setDemEnabled(true);
      Elevation._cache.clear(); Elevation._demTiles.clear();
      let lastPct = 0;
      const sl = await Elevation.computeSkyline({ lat: 24.1, lng: 120.7 }, {
        eyeHeight: 3, onProgress: (d, n) => { lastPct = d / n; },
      });
      ok('DEM 天際線：720 個方位、每 0.5°', sl.points.length === 720 && sl.step === 0.5 && sl.source === 'dem');
      ok('DEM 天際線：觀測高度 = 地面 500 + 眼高 3', approx(sl.obsAlt, 503, 0.01));
      ok('DEM 天際線：資料完整、進度跑到 100%', sl.coverage === 1 && lastPct === 1);
      ok('DEM 天際線：圖磚數合理（< 80，不超過記憶體快取）', tiles > 20 && tiles < 80 && sl.tiles === tiles);
      // 高台上眼高 3m：最遠的「地平線」約在 √(2kR·3) ≈ 6.5 km，仰角 ≈ −0.06°
      ok('DEM 天際線：平地的天際線略低於水平', sl.points.every((p) => p.elev < 0 && p.elev > -0.2));
      ok('DEM 天際線：附遮擋斷點', Array.isArray(sl.bp) && sl.bp.length === 720);

      // 圖磚全部抓不到 → 退回稀疏取樣（open-meteo）
      global.fetch = async (url) => {
        if (/elevation-tiles-prod/.test(url)) return { ok: false, status: 403 };
        const k = new URL(url).searchParams.get('latitude').split(',').length;
        return { ok: true, json: async () => ({ elevation: Array(k).fill(80) }) };
      };
      Elevation._cache.clear(); Elevation._demTiles.clear();
      const sp = await Elevation.computeSkyline({ lat: 23.5, lng: 120.5 }, { eyeHeight: 2, maxRetry: 0 });
      ok('圖磚失敗 → 退回稀疏取樣（96 方位）', sp.source === 'sparse' && sp.points.length === 96 && sp.step === 3.75);
    }

    global.fetch = savedFetch;
    Elevation._cache.clear(); Elevation._demTiles.clear();
    Elevation.setDemEnabled(false);
  }

  console.log('elevation — 密集天際線掃描（合成地形）');
  {
    // 平地上一座高斯山：正東 20 km、高 2000 m、半寬 ~1 km
    const obs = { lat: 24.0, lng: 121.0 };
    const peak = Geo.destination(obs, 90, 20000);
    const sample = (sinLat, lng) => {
      const d = Geo.distance(peak, { lat: Math.asin(sinLat) * 180 / Math.PI, lng });
      return 2000 * Math.exp(-(d * d) / (2 * 1000 * 1000));
    };
    const sl = Elevation.marchSkyline({
      observer: obs, obsAlt: 10, azimuths: 360, k: Elevation.K_OPTICAL, sample,
      rings: [{ from: 100, to: 10000, step: 30 }, { from: 10000, to: 60000, step: 100 }],
    });
    const east = sl.points[90];
    const drop = 20000 * 20000 / (2 * Elevation.K_OPTICAL * Geo.R_EARTH);
    const expect = Math.atan((2000 - 10 - drop) / 20000) * 180 / Math.PI;
    ok('合成山：稜線落在 ~20 km', Math.abs(east.dist - 20000) < 400);
    ok('合成山：稜線仰角 ≈ 理論值 (5.6°)', approx(east.elev, expect, 0.05));
    // 平地：最高點在 √(2kR·10) ≈ 12 km，仰角約 −0.095°
    ok('平地方位：仰角約 −0.1°（地球曲率）', approx(sl.points[270].elev, -0.0955, 0.01));
    ok('step = 1°', sl.step === 1);

    const top = (d, h) => Math.atan((h - 10 - d * d / (2 * Elevation.K_OPTICAL * Geo.R_EARTH)) / d) * 180 / Math.PI;
    ok('山後 40 km 的 2000 m 目標被擋住', Elevation.skylineHides(sl, 90, 40000, top(40000, 2000)) === true);
    ok('山前 10 km 的 500 m 目標沒被擋', Elevation.skylineHides(sl, 90, 10000, top(10000, 500)) === false);
    ok('山頂本身不算被自己的山坡擋住', Elevation.skylineHides(sl, 90, 20000, top(20000, 2000)) === false);
    ok('平地方位 30 km 外的 100 m 目標看得到', Elevation.skylineHides(sl, 270, 30000, top(30000, 100)) === false);
    ok('舊版輪廓（無斷點）→ 無法判斷回傳 null',
      Elevation.skylineHides({ points: sl.points, step: 1 }, 90, 40000, 0) === null);

    // 等間隔方位內插、跨 0°/360° 接縫
    const pts = [];
    for (let i = 0; i < 720; i++) pts.push({ az: i * 0.5, elev: i === 0 ? 2 : (i === 719 ? 1 : 0) });
    const S = { points: pts, step: 0.5 };
    ok('skylineElevAt 落在取樣點上', Elevation.skylineElevAt(S, 0) === 2);
    ok('skylineElevAt 跨接縫內插 (359.75° → 1.5)', approx(Elevation.skylineElevAt(S, 359.75), 1.5, 1e-9));
    ok('skylineElevAt 負方位也能用', approx(Elevation.skylineElevAt(S, -0.25), 1.5, 1e-9));
    ok('skylineElevAt 舊版 96 方位（無 step）', approx(Elevation.skylineElevAt(
      { points: Array.from({ length: 96 }, (_, i) => ({ az: i * 3.75, elev: i })) }, 5.625), 1.5, 1e-9));

    // ringTiles：環帶內任一點都要落在清單裡的圖磚上，且比整個方框少
    const c = { lat: 24.1, lng: 120.7 };
    const tl = Elevation.ringTiles(c, 20000, 60000, 10);
    const set = new Set(tl.map((t) => t.x + '/' + t.y));
    let miss = 0;
    for (let i = 0; i < 2000; i++) {
      const p = Geo.destination(c, Math.random() * 360, 20000 + Math.random() * 40000);
      const q = Elevation.tileCoord(p.lat, p.lng, 10);
      if (!set.has(Math.floor(q.x) + '/' + Math.floor(q.y))) miss++;
    }
    ok('ringTiles 涵蓋環帶內所有點', miss === 0);
    const inner = Elevation.ringTiles(c, 100, 20000, 12).length;
    ok('ringTiles 數量合理（近環 z12 ≤ 30 張）', inner > 4 && inner <= 30);
  }

  console.log('ar — 透視投影與相機視角');
  {
    const P = ARView.makeProjection;
    const W = 390, H = 700;
    const p0 = P(117, 0, 40, W, H);
    const c0 = p0(117, 0);
    ok('視線正中 → 畫面中心', approx(c0.x, W / 2, 1e-9) && approx(c0.y, H / 2, 1e-9));
    ok('方位 +半視野 → 畫面右緣', approx(p0(137, 0).x, W, 1e-9));
    ok('背後的方位不可見', p0(297, 0).front === false);
    ok('水平垂直同比例尺（仰角 10° 在中心上方 f·tan10°）',
      approx(H / 2 - p0(117, 10).y, p0.f * Math.tan(10 * Math.PI / 180), 1e-9));
    const p1 = P(117, 12, 40, W, H);
    ok('抬頭時地平線是一條水平直線', approx(p1(100, 0).y, p1.horizonY, 1e-9) && approx(p1(130, 0).y, p1.horizonY, 1e-9));
    ok('抬頭 12° → 地平線在中心下方 f·tan12°', approx(p1.horizonY - H / 2, p1.f * Math.tan(12 * Math.PI / 180), 1e-9));
    ok('垂直視野由長寬比推得', approx(p0.vfov, 2 * Math.atan(Math.tan(20 * Math.PI / 180) * H / W) * 180 / Math.PI, 1e-9));
    // 舊版：預設 70° 線性投影；相機實際約 40° 透視。偏 15° 的山差了一大截
    const lin = W / 2 + (15 / 35) * (W / 2), persp = p0(132, 0).x;
    ok('舊預設（70° 線性）與相機（40° 透視）在偏 15° 處差 >50px', persp - lin > 50);

    const hf = ARView.camDisplayHfov(480, 640, W, H, 68);
    ok('直拿手機 4:3 串流 → 畫面視角約 40°', hf > 37 && hf < 44);
    const hf169 = ARView.camDisplayHfov(720, 1280, W, H, 68);
    ok('直拿手機 16:9 串流 → 同樣約 40°（長邊視角相同）', approx(hf169, hf, 2));
    ok('橫拿 4:3 串流塞滿寬螢幕 → 約等於鏡頭長邊視角', approx(ARView.camDisplayHfov(640, 480, 844, 390, 68), 68, 0.5));
    ok('鏡頭視角 ⇄ 畫面視角可互推',
      approx(ARView.camLongFov(480, 640, W, H, ARView.camDisplayHfov(480, 640, W, H, 71)), 71, 1e-9));
  }

  console.log('ar — 手機歪著拿（roll）');
  {
    const P = ARView.makeProjection, W = 390, H = 700;
    const a = P(117, 12, 40, W, H), b = P(117, 12, 40, W, H, 20);
    const q = a(125, 18), r = b(125, 18), t = 20 * Math.PI / 180;
    // 手機順時針歪 20°，影像就繞中心逆時針轉 20°
    const x = q.x - W / 2, y = q.y - H / 2;
    ok('歪 20° = 影像繞中心反轉 20°',
      approx(r.x - W / 2, x * Math.cos(t) + y * Math.sin(t), 1e-6) && approx(r.y - H / 2, y * Math.cos(t) - x * Math.sin(t), 1e-6));
    ok('歪著時畫面中心仍是正對的方向', approx(b(117, 12).x, W / 2, 1e-9) && approx(b(117, 12).y, H / 2, 1e-9));
  }

  console.log('attitude — 手機姿態與羅盤');
  {
    const RAD = Math.PI / 180, DECL = -4.5;
    const { norm180, norm360 } = Attitude;
    const near = (a, b, tol) => Math.abs(norm180(a - b)) <= tol;
    // 模擬一支手機：鏡頭真北方位 az、仰角 p、歪 roll，直拿。drift = iOS 姿態的任意起始方位。
    // 旋轉矩陣 → α/β/γ 照 WebKit WebCoreMotionManager.mm 的公式，與被測程式互相獨立。
    const phone = (az, p, roll, drift) => {
      const h = (az + drift) * RAD, e = p * RAD, r = roll * RAD;
      const f = [Math.cos(e) * Math.sin(h), Math.cos(e) * Math.cos(h), Math.sin(e)];
      const R0 = [Math.cos(h), -Math.sin(h), 0];
      const U0 = [-Math.sin(h) * Math.sin(e), -Math.cos(h) * Math.sin(e), Math.cos(e)];
      const X = R0.map((v, i) => v * Math.cos(r) - U0[i] * Math.sin(r));
      const Y = U0.map((v, i) => v * Math.cos(r) + R0[i] * Math.sin(r));
      const Z = f.map((v) => -v);
      const R = [X[0], Y[0], Z[0], X[1], Y[1], Z[1], X[2], Y[2], Z[2]];
      let zr, xr, yr;
      if (Math.abs(R[8]) < 1e-9 && Math.abs(R[6]) < 1e-9) {        // 剛好垂直：萬向鎖，WebKit 有專門的分支
        zr = Math.atan2(R[3], R[0]); xr = R[7] > 0 ? Math.PI / 2 : -Math.PI / 2; yr = 0;
      } else if (R[8] > 0) { zr = Math.atan2(-R[1], R[4]); xr = Math.asin(R[7]); yr = Math.atan2(-R[6], R[8]); }
      else { zr = Math.atan2(R[1], -R[4]); xr = -Math.asin(R[7]); xr += xr >= 0 ? -Math.PI : Math.PI; yr = Math.atan2(R[6], -R[8]); }
      return { alpha: norm360(zr / RAD), beta: xr / RAD, gamma: yr / RAD };
    };
    // iOS 羅盤：磁北方位；仰角超過約 50° 讀數就跳到 150° 附近不動，與真正的朝向無關
    //（使用者 iPhone 錄影 2026-12-24 逐格讀數）
    const ios = (az, p, roll, o) => {
      const c = Object.assign({ drift: 73, err: 0, acc: 10, flip: 50 }, o);
      return Object.assign(phone(az, p, roll, c.drift), {
        webkitCompassHeading: c.none ? 0 : norm360((p > c.flip ? 150 : az) - DECL + c.err),
        webkitCompassAccuracy: c.none ? -1 : c.acc,
      });
    };
    const run = (tk, t0, secs, fn, opt) => {          // 60Hz 餵事件，回傳最後結果
      let out = null;
      for (let i = 0, n = Math.round(secs * 60); i < n; i++) {
        out = tk.update(fn(i / n, i), Object.assign({ now: t0 + i * 1000 / 60, screenAngle: 0, declination: DECL, heading: 0 }, opt));
      }
      return out;
    };

    // 1) 純姿態換算：各種姿勢都要能還原
    let worstAz = 0, worstP = 0, worstR = 0;
    [-55, -20, -3, 0, 3, 25, 49, 74.9, 85].forEach((p) => [0, 90, 200, 359].forEach((az) => [-30, 0, 12, 40].forEach((roll) => {
      const e = phone(az, p, roll, 0);
      const c = Attitude.cameraAxes(Attitude.deviceAxes(e.alpha, e.beta, e.gamma), 0);
      const a = Attitude.toAngles(c.f, c.u);
      worstAz = Math.max(worstAz, Math.abs(norm180(a.heading - az)));
      worstP = Math.max(worstP, Math.abs(a.pitch - p));
      worstR = Math.max(worstR, Math.abs(norm180(a.roll - roll)));
    })));
    ok('144 種姿勢都還原出正確方位/仰角/傾斜（<0.001°）', worstAz < 1e-3 && worstP < 1e-3 && worstR < 1e-3);
    ok('歪著拿時 beta−90 不等於仰角（舊算法的錯）', Math.abs(phone(200, 40, 25, 0).beta - 90 - 40) > 3);

    // 2) 平放看地圖：方位 = 畫面上方指的方向
    const flat = Attitude.cameraAxes(Attitude.deviceAxes(360 - 130, 0, 0), 0);
    ok('平放時地圖方位 = 手機頂端方位', near(Attitude.toAngles(flat.f, flat.u).mapHeading, 130, 1e-6));
    const up = Attitude.cameraAxes(Attitude.deviceAxes(360 - 130, 80, 0), 0);
    ok('立起來時地圖方位連續不跳', near(Attitude.toAngles(up.f, up.u).mapHeading, 130, 1e-6));

    // 3) 橫拿：畫面上方是手機右側（window.orientation = 90）
    {
      const s = Attitude.deviceAxes(0, 0, -90);        // 手機頂端朝北、右側朝上 → 鏡頭朝東
      const c = Attitude.cameraAxes(s, 90), a = Attitude.toAngles(c.f, c.u);
      ok('橫拿時方位/傾斜正確', near(a.heading, 90, 1e-6) && Math.abs(a.pitch) < 1e-6 && Math.abs(a.roll) < 1e-6);
      const ref = Attitude.compassRef(s);
      ok('橫拿時羅盤參考的是手機頂端方位', ref && ref.level === 2 && near(ref.az, 0, 1e-6));
    }

    // 4) iOS：拿起手機 → 抬頭看高山/星星，羅盤讀數亂跳也不能跟著轉
    {
      const tk = new Attitude.Tracker();
      let o = run(tk, 0, 2, () => ios(262, -50, 0));
      ok('平拿時方位正確（真北）', o.calibrated && near(o.heading, 262, 0.5));
      let worst = 0;
      o = run(tk, 2000, 2, (k) => ios(262, -50 + 125 * k, 0));
      for (let i = 0; i < 1200; i++) {
        o = tk.update(ios(262, 75, 0), { now: 4000 + i * 1000 / 60, declination: DECL });
        if (i > 30) worst = Math.max(worst, Math.abs(norm180(o.heading - 262)));
      }
      ok('抬頭 75° 停 20 秒，方位不會亂跳或漂走', worst < 1);
      ok('抬頭時仰角正確', approx(o.pitch, 75, 0.1));
      o = run(tk, 24000, 1, (k) => ios(262, 75 - 75 * k, 0));
      o = run(tk, 25000, 1, () => ios(262, 0, 0));
      ok('回到水平方位仍正確', near(o.heading, 262, 1));
    }

    // 5) 一開始就抬著頭（讀數不能用）→ 不可當真；手機一放低就更正
    {
      const tk = new Attitude.Tracker();
      let o = run(tk, 0, 1, () => ios(100, 60, 0));
      ok('抬頭 60° 開羅盤：標示還沒找到北方', !o.calibrated);
      o = run(tk, 1000, 1, () => ios(100, -30, 0));
      ok('放低後立刻更正', o.calibrated && near(o.heading, 100, 1));
      const t2 = new Attitude.Tracker();
      o = run(t2, 0, 1, () => ios(100, 35, 0));
      ok('抬頭 35° 開羅盤：讀數可用', o.calibrated && near(o.heading, 100, 1));
    }

    // 5b) 重播使用者錄影裡的動作：[秒, 仰角, 真正方位, 讀數（省略 = 與真正方位相同）]
    {
      const rec = [[0, 35.6, 266], [1.5, 25.8, 268], [2.05, 3, 268], [2.11, -21, 267], [2.6, -23.5, 263], [2.9, -26, 256],
        [3.25, -28.9, 250], [3.33, 19.8, 248], [3.9, 34, 242], [5, 39.9, 251], [6.2, 47.7, 258], [6.7, 49.9, 250],
        [7.8, 50, 262], [7.95, 57, 264, 147], [8.3, 60.3, 268, 148], [9.25, 54, 272, 149], [9.33, 49.9, 272], [9.8, 45, 278],
        [10.9, 50, 275], [11.05, 52.6, 275, 150], [12.3, 62.8, 276, 149], [12.8, 51.6, 276, 149], [12.95, 50, 276],
        [13.25, 51.3, 276, 150], [13.45, 49.9, 276], [13.6, 52, 278, 157], [14.2, 52.8, 285, 150], [14.4, 45, 292],
        [14.8, 33, 322], [15.3, 33.6, 360], [16, 12.8, 364], [16.9, 30.8, 379], [17.3, 40.3, 392], [18.8, 48.9, 387],
        [18.95, 50.5, 387, 160], [19.65, 50.1, 380, 161], [19.75, 48.5, 378], [20.8, 40, 364], [21.4, 32.5, 381], [25, 31.4, 378]];
      const at = (t) => {
        let i = 1; while (i < rec.length - 1 && rec[i][0] < t) i++;
        const a = rec[i - 1], b = rec[i], k = Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0])));
        const p = a[1] + (b[1] - a[1]) * k, az = a[2] + (b[2] - a[2]) * k;
        return { p, az, seen: p > 50 ? (b[3] || a[3] || az) : az };
      };
      const tk = new Attitude.Tracker();
      let jumps = 0, worst = 0, prev = null;
      for (let i = 0; i < 25 * 60; i++) {
        const s = at(i / 60);
        if (prev != null && Math.abs(norm180(s.seen - prev)) > 60) jumps++;
        prev = s.seen;
        const e = Object.assign(phone(s.az, s.p, 0, 73),
          { webkitCompassHeading: norm360(s.seen - DECL), webkitCompassAccuracy: 12 });
        const o = tk.update(e, { now: i * 1000 / 60, screenAngle: 0, declination: DECL });
        if (i > 30) worst = Math.max(worst, Math.abs(norm180(o.heading - s.az)));
      }
      ok(`實機錄影：羅盤讀數大跳 ${jumps} 次`, jumps >= 8);
      ok(`同一段動作，新算法方位誤差 <12°（最大 ${worst.toFixed(1)}°）`, worst < 12);
    }

    // 6) 羅盤無效（iOS 用 0 / 誤差 −1 表示）不可當成正北
    {
      const tk = new Attitude.Tracker();
      let o = run(tk, 0, 1, () => ios(200, 0, 0, { none: true }), { heading: 315 });
      ok('羅盤還沒好：標示未校正、從原本的方位接著轉', !o.calibrated && near(o.heading, 315, 0.5));
      o = run(tk, 1000, 1, () => ios(200, 0, 0));
      ok('羅盤好了就對到正確方位', o.calibrated && near(o.heading, 200, 1));
      o = run(tk, 2000, 5, () => ios(200, 0, 0, { none: true }));
      ok('中途失效：方位維持、標示羅盤不可靠', near(o.heading, 200, 1) && tk.poor);
    }

    // 7) 羅盤雜訊 ±8° 不該讓畫面抖
    {
      const tk = new Attitude.Tracker();
      let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
      run(tk, 0, 5, () => ios(50, 5, 0, { err: rnd() * 16 }));
      let lo = 1e9, hi = -1e9;
      for (let i = 0; i < 300; i++) {
        const o = tk.update(ios(50, 5, 0, { err: rnd() * 16 }), { now: 5000 + i * 1000 / 60, declination: DECL });
        lo = Math.min(lo, o.heading); hi = Math.max(hi, o.heading);
      }
      ok('羅盤抖 ±8° → 畫面抖動 <1°、平均仍正確', hi - lo < 1 && near((hi + lo) / 2, 50, 1.5));
    }

    // 8) 轉身：要跟得上，不可以被慢半拍的羅盤拖著
    {
      const tk = new Attitude.Tracker();
      run(tk, 0, 3, () => ios(350, 0, 0));
      let lag = 0;
      for (let i = 0; i <= 60; i++) {
        const az = 350 + 90 * i / 60, seen = 350 + 90 * Math.max(0, i - 18) / 60;   // 羅盤慢 0.3 秒
        const o = tk.update(ios(az, 0, 0, { err: seen - az }), { now: 3000 + i * 1000 / 60, declination: DECL });
        lag = Math.max(lag, Math.abs(norm180(o.heading - az)));
      }
      ok('1 秒轉 90°（跨過正北）畫面落後 <7°', lag < 7);
      ok('轉完停下後對準', near(run(tk, 4020, 1, () => ios(80, 0, 0)).heading, 80, 1));
    }

    // 9) 剛離開鐵門旁：原本偏 40°，讀數恢復後幾秒內要回正
    {
      const tk = new Attitude.Tracker();
      run(tk, 0, 4, () => ios(120, 0, 0, { err: 40 }));
      ok('干擾解除後 4 秒內回正', near(run(tk, 4000, 4, () => ios(120, 0, 0)).heading, 120, 2));
    }

    // 9b) 平拿時受干擾、之後一直直立著：慢慢回正；手機一放低就立刻回正
    {
      const tk = new Attitude.Tracker();
      run(tk, 0, 3, () => ios(120, -45, 0, { err: 30 }));
      run(tk, 3000, 1, () => ios(120, 0, 0));
      ok('直立時逐漸回正（60 秒內 <3°）', near(run(tk, 4000, 60, () => ios(120, 0, 0)).heading, 120, 3));
      const t2 = new Attitude.Tracker();
      run(t2, 0, 3, () => ios(120, -45, 0, { err: 30 }));
      run(t2, 3000, 1, () => ios(120, 0, 0));
      ok('放低 3 秒內回正', near(run(t2, 4000, 3, () => ios(120, -45, 0)).heading, 120, 2));
    }

    // 9c) 若 iOS 直立時仍回報「頂端的水平方位」：歪 5° 讀數就差 27°，畫面不可跟著跑
    {
      const tk = new Attitude.Tracker(), top = (p, r) =>
        Math.atan2(-Math.sin(r * RAD), -Math.sin(p * RAD) * Math.cos(r * RAD)) / RAD;
      ok('歪 5° 時頂端方位差超過 25°（前提）', Math.abs(top(-10, 5)) > 25);
      run(tk, 0, 2, () => ios(120, -45, 0));
      let worst = 0;
      for (let i = 0; i < 1200; i++) {               // 20 秒，手自然左右晃 ±5°
        const roll = 5 * Math.sin(i / 60);
        const o = tk.update(ios(120, -10, roll, { err: top(-10, roll) }), { now: 2000 + i * 1000 / 60, declination: DECL });
        worst = Math.max(worst, Math.abs(norm180(o.heading - 120)));
      }
      ok('直立手晃 ±5°，方位誤差 <6°', worst < 6);
    }

    // 10) 手機歪著、慢慢左右轉，方位與傾斜都要對
    {
      const tk = new Attitude.Tracker();
      run(tk, 0, 2, () => ios(150, -20, 0));
      const o = run(tk, 2000, 2, () => ios(150, 10, 25));
      ok('歪 25° 時方位/仰角/傾斜仍正確', near(o.heading, 150, 1) && approx(o.pitch, 10, 0.2) && approx(o.roll, 25, 0.2));
    }

    // 11) Android 絕對方位、無羅盤、空事件
    {
      const tk = new Attitude.Tracker();
      const o = run(tk, 0, 2, () => phone(210 - DECL, 30, 0, 0), { absolute: true });
      ok('Android 絕對方位直接可用', o.calibrated && near(o.heading, 210, 0.5) && approx(o.pitch, 30, 0.1));
      ok('空事件回傳 null', new Attitude.Tracker().update({ alpha: null, beta: null, gamma: null }, { now: 0 }) === null);
      const t2 = run(new Attitude.Tracker(), 0, 1, () => ({ alpha: null, beta: 100, gamma: 0 }), { heading: 77 });
      ok('只有傾斜資料：仰角可用、方位不動', !t2.calibrated && approx(t2.pitch, 10, 0.1) && near(t2.heading, 77, 0.5));
      const t3 = run(new Attitude.Tracker(), 0, 1, () => ({ alpha: null, beta: 90, gamma: 0, webkitCompassHeading: 45, webkitCompassAccuracy: 10 }));
      ok('有羅盤但沒有 alpha：直接用羅盤', t3.calibrated && near(t3.heading, 45 + DECL, 0.5));
    }
  }

  console.log('update — 自動更新判斷');
  {
    const d = Updater.decide;
    ok('同版 → 不動作', d('4fc0292', '4fc0292', false, null) === 'none');
    ok('有新版且閒置 → 直接更新', d('4fc0292', 'abc1234', false, null) === 'auto');
    ok('正在用羅盤/相機 → 只提示', d('4fc0292', 'abc1234', true, null) === 'ask');
    ok('這版試過了還是舊的 → 只提示，不會無限重新載入', d('4fc0292', 'abc1234', false, 'abc1234') === 'ask');
    ok('本機預覽（沒有版本號）→ 不動作', d('__BUILD__', 'abc1234', false, null) === 'none');
    ok('伺服器回傳不是版本號 → 不動作', d('4fc0292', undefined, false, null) === 'none');
  }

  console.log('sats — 多衛星追蹤（TLE + SGP4）');
  {
    ok('SGP4 引擎已載入', Sats.available === true);
    const ids = Sats.CATALOG.map((c) => c.id);
    ok('目錄 13 顆（台灣 9 + ISS + 同步 3）', ids.length === 13 && Sats.TAIWAN_IDS.length === 9);
    ok('目錄 id 不重複', new Set(ids).size === ids.length);
    ok('自訂 NORAD 動態項目', (Sats.entryOf('norad-43013') || {}).norad === 43013);
    ok('非法 id 回傳 null', Sats.entryOf('xx-123') == null && Sats.entryOf('norad-abc') == null);

    const txt = 'ISS (ZARYA)\n1 25544U 98067A   24001.50000000  .00016717  00000-0  30777-3 0  9992\n' +
      '2 25544  51.6416 339.5000 0003500  83.0000 277.0000 15.49500000430000\n' +
      'FORMOSAT 5\n1 42920U 17049A   24001.00000000  .00000100  00000-0  10000-3 0  9999\n' +
      '2 42920  98.2800 100.0000 0001000  90.0000 270.0000 14.55000000330000';
    const parsed = Sats.parseTleText(txt);
    ok('TLE 文字解析出 2 組', parsed.length === 2 && parsed[1].name === 'FORMOSAT 5');

    // 注入固定 ISS TLE，於 epoch 時刻驗證位置
    Sats._setTle('iss', 'ISS (ZARYA)',
      '1 25544U 98067A   24001.50000000  .00016717  00000-0  30777-3 0  9992',
      '2 25544  51.6416 339.5000 0003500  83.0000 277.0000 15.49500000430000');
    ok('注入後 hasTle', Sats.hasTle('iss'));
    const obs = { lat: 25.03, lng: 121.56, alt: 10 };
    const when = new Date(Date.UTC(2024, 0, 1, 12, 0, 0));
    const posn = Sats.positions(['iss', 'fs5'], obs, when);   // fs5 無 TLE 應被略過
    ok('只回傳有 TLE 的衛星', posn.length === 1 && posn[0].id === 'iss');
    const p0 = posn[0];
    ok('軌道高度 ~420km（400–440）', p0.heightKm > 400 && p0.heightKm < 440);
    ok('方位/仰角/距離皆為有效數值',
      p0.az >= 0 && p0.az < 360 && p0.alt >= -90 && p0.alt <= 90 && isFinite(p0.rangeKm));

    // 交叉驗證：SGP4 的視角 vs Sky.lookAngles（兩套獨立實作）
    const la = Sky.lookAngles(obs, { lat: p0.subLat, lng: p0.subLng, altKm: p0.heightKm });
    const dAz = Math.abs(((la.az - p0.az + 540) % 360) - 180);
    ok('與 Sky.lookAngles 交叉驗證（方位差 <1°、仰角差 <0.5°）',
      dAz < 1 && Math.abs(la.el - p0.alt) < 0.5);

    // 過境預測：台北 24 小時內必有 ISS 過境
    const np = Sats.nextPass('iss', obs, { hours: 24, minEl: 5, from: when.getTime() });
    ok('24 小時內找到過境', !!np);
    ok('過境時間順序正確', np.start <= np.maxT && np.maxT <= np.end && np.start > when.getTime() - 1);
    ok('最大仰角 ≥ 門檻 5°', np.maxEl >= 5);
    const durMin = (np.end - np.start) / 60000;
    ok('過境時長合理（1–12 分鐘）', durMin >= 1 && durMin <= 12);
    ok('過境結果含肉眼可見性欄位', typeof np.visible === 'boolean' && 'sunlit' in np && 'dark' in np);

    // ---- 備援來源也要比對名稱 ----
    {
      const savedFetch = global.fetch;
      const reply = (name) => async (url) => (/celestrak/.test(url) ? { ok: false, status: 403 }
        : { ok: true, status: 200, text: async () => JSON.stringify({ name, line1: '1 x', line2: '2 x' }) });
      global.fetch = reply('OTHER SAT');
      ok('備援給的是別顆衛星 → 當作抓不到', (await Sats.ensureTles(['himawari9'])).himawari9.state === 'error' && !Sats.hasTle('himawari9'));
      global.fetch = reply('HIMAWARI-9');
      ok('備援名稱相符才採用', (await Sats.ensureTles(['himawari9'])).himawari9.state === 'ok');
      global.fetch = savedFetch;
    }

    // ---- 同步衛星 ----
    ok('目錄含 3 顆同步衛星', Sats.GEO_IDS.length === 3 && Sats.GEO_IDS.indexOf('st2') >= 0);
    ok('「台灣在軌」不含同步/國際', Sats.TAIWAN_IDS.every((id) => ['st2', 'himawari9', 'inmarsat4f1', 'iss'].indexOf(id) < 0));
    const perDay = (r) => ({ no: r * 2 * Math.PI / 1440 });
    ok('軌道分類：1.0027 圈/日 → GEO', Sats.orbitClass(perDay(1.0027)) === 'GEO');
    ok('軌道分類：15.5 圈/日 → LEO', Sats.orbitClass(perDay(15.5)) === 'LEO');
    ok('軌道分類：2 圈/日 → MEO', Sats.orbitClass(perDay(2.0)) === 'MEO');

    // 造一組 GEO 的 TLE（含校驗碼），驗證「天上固定不動」
    const cks = (l) => { let s = 0; for (const ch of l) { if (/\d/.test(ch)) s += +ch; else if (ch === '-') s += 1; } return s % 10; };
    let g1 = '1 37606U 11022B   24001.50000000 -.00000300  00000-0  00000-0 0  999'; g1 += cks(g1);
    let g2 = '2 37606   0.0200 280.0000 0002000 200.0000 100.0000  1.00270000 47000'; g2 += cks(g2);
    Sats._setTle('st2', 'ST-2', g1, g2);
    const t1 = new Date(Date.UTC(2024, 0, 1, 12, 0, 0));
    const t2 = new Date(t1.getTime() + 6 * 3600e3);
    const a1 = Sats.positions(['st2'], obs, t1)[0], a2 = Sats.positions(['st2'], obs, t2)[0];
    ok('GEO 被辨識為同步軌道', a1.orbit === 'GEO');
    ok('GEO 高度 ~35786km', Math.abs(a1.heightKm - 35786) < 300);
    const dA = Math.abs(((a1.az - a2.az + 540) % 360) - 180);
    ok('GEO 6 小時後方位/仰角幾乎不變（<0.5°）', dA < 0.5 && Math.abs(a1.alt - a2.alt) < 0.5);
    ok('GEO 沒有「過境」（nextPass 回傳 null）', Sats.nextPass('st2', obs, { from: t1.getTime() }) === null);
    ok('GEO 一律標記肉眼看不到', a1.nakedEye === false);

    // ---- 地影（圓柱模型）----
    const sunX = { x: 1, y: 0, z: 0 };
    ok('朝太陽一側 → 照得到', Sats.isSunlit({ x: 7000, y: 0, z: 0 }, sunX) === true);
    ok('正背面低軌 → 在地影中', Sats.isSunlit({ x: -6800, y: 0, z: 0 }, sunX) === false);
    ok('背面但偏出地球半徑 → 照得到', Sats.isSunlit({ x: -6800, y: 6500, z: 0 }, sunX) === true);
    ok('背面高軌偏離 → 照得到', Sats.isSunlit({ x: -42000, y: 7000, z: 0 }, sunX) === true);
  }

  await offlineTests();

  console.log(`\n結果：${pass} 通過，${fail} 失敗`);
  process.exit(fail ? 1 : 0);
}

// 沒有訊號也打得開：sw.js 寫錯的話 App 會整個打不開，所以每條路都要測
async function offlineTests() {
  const fs = require('fs'), path = require('path'), vm = require('vm');
  const root = path.join(__dirname, '..'), read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const HOME = 'https://x.test/app/';
  const fakeCaches = () => {
    const boxes = new Map(), full = (u) => new URL(u, HOME).href, c = { touched: 0 };
    c.keys = async () => { c.touched++; return [...boxes.keys()]; };
    c.has = async (n) => boxes.has(n);
    c.delete = async (n) => boxes.delete(n);
    c.open = async (n) => {
      if (!boxes.has(n)) boxes.set(n, new Map());
      const m = boxes.get(n);
      return { m, match: async (u) => (m.has(full(u)) ? m.get(full(u)).clone() : undefined), put: async (u, r) => { m.set(full(u), r); } };
    };
    return c;
  };
  const copyOf = async (c, build, whole = true) => {
    const b = await c.open('vrmap-copy-' + build);
    await b.put('index.html', new Response('備份首頁 ' + build));
    await b.put('js/app.js', new Response('備份程式 ' + build));
    if (whole) await b.put('ready', new Response(build));
  };

  console.log('sw — 連不上網路時用備份');
  {
    const run = async (url, { net, caches = fakeCaches(), mode = 'navigate', method = 'GET', late = false }) => {
      const on = {}, timers = [];
      vm.runInNewContext(read('sw.js'), {
        self: { location: new URL(HOME + 'sw.js'), addEventListener: (k, f) => { on[k] = f; }, skipWaiting() {} },
        caches, fetch: net, URL, setTimeout: (f, ms) => { timers.push(ms); if (late) setImmediate(f); },
      });
      let p = null;
      on.fetch({ request: { url: new URL(url, HOME).href, mode, method }, respondWith: (x) => { p = x; } });
      const r = p && await p.then((x) => x.text(), () => '連不上');
      return { r, timers, caches };
    };
    const online = async () => new Response('網路上的'), down = async () => { throw new TypeError('Load failed'); };
    const c = fakeCaches();
    await copyOf(c, 'aaaaaaa'); await copyOf(c, 'bbbbbbb', false); c.touched = 0;
    const a = await run('', { net: online, caches: c });
    ok('有網路：一律用網路上的，完全不碰備份', a.r === '網路上的' && c.touched === 0);
    ok('斷線：用完整的那份備份（存到一半的不算）', (await run('', { net: down, caches: c })).r === '備份首頁 aaaaaaa');
    ok('伺服器出錯也用備份', (await run('', { net: async () => new Response('x', { status: 500 }), caches: c })).r === '備份首頁 aaaaaaa');
    const stuck = await run('', { net: () => new Promise(() => {}), caches: c, late: true });
    ok('網路卡住：等 4 秒就用備份', stuck.r === '備份首頁 aaaaaaa' && stuck.timers[0] === 4000);
    ok('正要換新版時多等一下', (await run('?u=ccccccc', { net: online, caches: c })).timers[0] === 15000);
    ok('沒有備份時，跟沒有這支程式一樣', (await run('', { net: down })).r === '連不上' && (await run('', { net: online })).r === '網路上的');
    ok('備份頁面的檔案只從同一份備份拿', (await run('js/app.js?copy=aaaaaaa', { net: online, caches: c, mode: 'no-cors' })).r === '備份程式 aaaaaaa');
    ok('指名要備份：不等網路；沒有備份才走網路', (await run('?copy=1', { net: online, caches: c })).r === '備份首頁 aaaaaaa' &&
      (await run('?copy=1', { net: online })).r === '網路上的');
    const same = { net: online, caches: c, mode: 'cors' };
    const left = [await run('version.json?t=1', same), await run('files.json?t=1', same), await run('js/app.js?v=1', same),
      await run('', same), await run('https://tiles.test/1.png', same), await run('', { ...same, mode: 'navigate', method: 'POST' }),
      await run('docs/x.html', { ...same, mode: 'navigate' })];
    ok('版本檔、一般檔案、別的網站、別的頁面都不插手', left.every((x) => x.r === null));
  }

  console.log('offline — 存備份');
  {
    const sha = (s) => require('crypto').createHash('sha256').update(s).digest('hex');
    const site = { 'index.html': '<!DOCTYPE html><html><head><title>x</title></head>', 'js/app.js': 'app();', 'css/style.css': 'a{}' };
    const list = { build: 'aaaaaaa', files: Object.fromEntries(Object.keys(site).map((k) => [k, sha(site[k])])) };
    const saved = global.fetch, got = [];
    let broken = 'css/style.css';
    global.fetch = async (u) => {
      const f = String(u).split('?')[0];
      got.push(f);
      return new Response(f === 'files.json' ? JSON.stringify(list) : f === broken ? '<html>請登入 Wi-Fi</html>' : site[f]);
    };
    const c = global.caches = fakeCaches();
    await copyOf(c, '0000000');
    const fails = async (b) => Offline.save(b).then(() => false, () => true);
    ok('內容不符就不算數，舊備份留著', await fails('aaaaaaa') && !(await (await c.open('vrmap-copy-aaaaaaa')).match('ready')) && await c.has('vrmap-copy-0000000'));
    broken = ''; got.length = 0;
    await Offline.save('aaaaaaa');
    const box = await c.open('vrmap-copy-aaaaaaa'), n = got.filter((f) => f !== 'files.json');
    ok('下次只補缺的，到齊了才刪舊的', !!(await box.match('ready')) && n.join() === 'css/style.css' && (await c.keys()).join() === 'vrmap-copy-aaaaaaa');
    ok('備份的首頁有做記號，程式檔原封不動', /^<!DOCTYPE html><html><head><script>window\.APP_COPY = 1;/.test(await (await box.match('index.html')).text()) &&
      await (await box.match('js/app.js')).text() === 'app();');
    got.length = 0;
    await Offline.save('aaaaaaa');
    ok('已經存好的不再連網', got.length === 0);
    await copyOf(c, 'fffffff', false);
    await Offline.save('aaaaaaa');
    ok('用舊備份開著時，不會刪掉存到一半的新備份', await c.has('vrmap-copy-fffffff') && got.length === 0);
    ok('網站正在換版（清單是別版的）→ 不存', await fails('ccccccc'));
    global.fetch = saved; delete global.caches;
  }

  console.log('index.html — 載入檔案');
  {
    const open = (html, search = '') => {
      const out = [], win = { document: { write: (s) => out.push(s) }, navigator: { serviceWorker: { controller: {} } },
        location: { search, pathname: '/app/', replace: (u) => { win.went = u; } }, Date,
        setTimeout: () => { win.waits = (win.waits || 0) + 1; }, clearTimeout() {}, addEventListener: (k, f) => { win['on' + k] = f; } };
      win.window = win;
      [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].forEach((m) => vm.runInNewContext(m[1], win));
      win.files = out.join('').match(/(?:src|href)="[^"]+"/g).map((s) => s.replace(/^\w+="|"$/g, ''));
      return win;
    };
    const load = (html) => open(html).files;
    const html = read('index.html').replace("'__BUILD__'", "'aaaaaaa'"), files = (l) => l.map((f) => f.split('?')[0]);
    const net = load(html), copy = load(Offline.mark(html));
    ok('列出的檔案都存在，js 資料夾裡的也都有列', files(net).every((f) => fs.existsSync(path.join(root, f))) &&
      fs.readdirSync(path.join(root, 'js')).every((f) => net.some((x) => x.startsWith('js/' + f))));
    ok('備份開啟時，每個檔案都指名同一份備份', copy.length === net.length && copy.every((f) => f.endsWith('?copy=aaaaaaa')));
    const rescue = (h, search, started) => { const w = open(h, search); w.APP_OK = started; w.onerror(); return w.went; };
    ok('程式檔抓不到、新版一啟動就當掉 → 改用備份；已經是備份、或試過了就不再跳', rescue(html) === '/app/?copy=1' &&
      rescue(html, '?copy=1') === undefined && rescue(Offline.mark(html)) === undefined);
    ok('順利啟動之後就不再跳', rescue(html, '', true) === undefined && /global\.APP_OK = true/.test(read('js/app.js')));
    const steps = (search) => { const w = open(html, search); w.APP_STEP(); w.APP_STEP(); return w.waits; };
    ok('換新版時，檔案陸續有到就繼續等；一般開啟最多等 15 秒', steps('?u=bbbbbbb') === 3 && steps('') === 1);
    ok('沒有漏網的 script、css 標籤（離線時會抓不到）', !/<script[^>]+src=/.test(html.replace(/<script>[\s\S]*?<\/script>/g, '')) &&
      !/<link[^>]+stylesheet/.test(html.replace(/<script>[\s\S]*?<\/script>/g, '')));
  }
}
