/*
 * data.js — 範例資料集
 * ------------------------------------------------------------------
 * 台灣高山峰位與「無線電高山站臺 / 中繼台」範例點。
 *
 * 山頂座標是拿地形圖磚（z13，約 18 m/像素）核對過的：每個點都落在高度相符的那座
 * 山頭上，海拔用官方值。早期版本是憑印象填的，最多差到 32 km（出雲山），16 個點要修，AR 裡的
 * 方位自然全錯。改座標時請同樣核對，不要用估的。
 * 站臺的天線高、頻率仍是示範值，請依實際狀況修改。type:
 *   'me'      = 我的位置
 *   'station' = 無線電高山站臺 / 中繼台（要通聯的對象）
 *   'peak'    = 參考山峰（AR 視角標示、遮蔽判斷用）
 *   'marker'  = 自訂位置標註（純標記，不是通聯對象）
 *
 * group 欄位對應 groups.js 的群組（顏色、過濾、清單分段）。
 * 留空則依 type 落到預設群組。
 */
(function (global) {
  'use strict';

  // 預設「我的位置」— 台東中興村一帶（對應照片拍攝地附近）
  const me = { id: 'me', type: 'me', name: '我的位置', lat: 22.7550, lng: 121.1450, alt: 10, antenna: 3 };

  // 無線電高山站臺 / 中繼台（範例）
  const stations = [
    // 北部
    { id: 'st-zhuzi',  type: 'station', group: 'north', name: '竹子山台',   lat: 25.2143, lng: 121.5633, alt: 1103, antenna: 30, freqMHz: 145.700, note: '陽明山區，多家發射站' },
    { id: 'st-qixing', type: 'station', group: 'north', name: '七星山台',   lat: 25.1707, lng: 121.5535, alt: 1120, antenna: 15, freqMHz: 145.620, note: '陽明山最高峰' },
    { id: 'st-guanyin',type: 'station', group: 'north', name: '觀音山台',   lat: 25.1359, lng: 121.4265, alt: 616,  antenna: 20, freqMHz: 438.700, note: '新北五股' },
    { id: 'st-wufen',  type: 'station', group: 'north', name: '五分山台',   lat: 25.0712, lng: 121.7808, alt: 757,  antenna: 25, freqMHz: 145.500, note: '氣象雷達站' },
    { id: 'st-jiangzi',type: 'station', group: 'north', name: '姜子寮山台', lat: 25.0535, lng: 121.7300, alt: 729,  antenna: 15, freqMHz: 439.100, note: '基隆最高峰' },
    // 中部
    { id: 'st-egong',  type: 'station', group: 'central', name: '鵝公髻山台', lat: 24.6103, lng: 121.0756, alt: 1579, antenna: 15, freqMHz: 438.500, note: '新竹苗栗交界' },
    { id: 'st-dadu',   type: 'station', group: 'central', name: '大肚山台',   lat: 24.2040, lng: 120.5962, alt: 310,  antenna: 40, freqMHz: 145.780, note: '大肚台地最高處，都會公園旁' },
    { id: 'st-hehuan', type: 'station', group: 'central', name: '合歡山台',   lat: 24.1423, lng: 121.2715, alt: 3416, antenna: 6,  freqMHz: 145.640, note: '中橫制高點' },
    { id: 'st-yubei',  type: 'station', group: 'central', name: '玉山北峰站', lat: 23.4874, lng: 120.9594, alt: 3858, antenna: 10, freqMHz: 145.660, note: '氣象站/通信' },
    // 南部/東部
    { id: 'st-guan',   type: 'station', group: 'south', name: '關山中繼台', lat: 23.2283, lng: 120.9118, alt: 3668, antenna: 6,  freqMHz: 145.700, note: '南橫制高點' },
    { id: 'st-shou',   type: 'station', group: 'south', name: '壽山台',     lat: 22.6448, lng: 120.2604, alt: 356,  antenna: 20, freqMHz: 438.900, note: '高雄市區' },
  ];

  // 參考山峰（含照片中出現者）
  const peaks = [
    // 照片中出現的南台灣群峰
    { id: 'pk-yushan',   type: 'peak', group: 'peak', name: '玉山',       lat: 23.4700, lng: 120.9573, alt: 3952 },
    { id: 'pk-nanyu',    type: 'peak', group: 'peak', name: '南玉山',     lat: 23.4292, lng: 120.9249, alt: 3383 },
    { id: 'pk-xiugu',    type: 'peak', group: 'peak', name: '秀姑巒山',   lat: 23.4969, lng: 121.0577, alt: 3825 },
    { id: 'pk-yunfeng',  type: 'peak', group: 'peak', name: '雲峰',       lat: 23.3538, lng: 120.9750, alt: 3564 },
    { id: 'pk-xiangyang',type: 'peak', group: 'peak', name: '向陽山',     lat: 23.2845, lng: 120.9927, alt: 3603 },
    { id: 'pk-guanshan', type: 'peak', group: 'peak', name: '關山',       lat: 23.2283, lng: 120.9118, alt: 3668 },
    { id: 'pk-xiaoguan', type: 'peak', group: 'peak', name: '小關山',     lat: 23.1513, lng: 120.8760, alt: 3249 },
    { id: 'pk-beinan',   type: 'peak', group: 'peak', name: '卑南主山',   lat: 23.0508, lng: 120.8744, alt: 3295 },
    { id: 'pk-chuyun',   type: 'peak', group: 'peak', name: '出雲山',     lat: 22.9752, lng: 120.8293, alt: 2772 },
    // 中北部著名百岳（供其它地點使用）
    { id: 'pk-xueshan',  type: 'peak', group: 'peak', name: '雪山',       lat: 24.3838, lng: 121.2316, alt: 3886 },
    { id: 'pk-dabajian', type: 'peak', group: 'peak', name: '大霸尖山',   lat: 24.4577, lng: 121.2580, alt: 3492 },
    { id: 'pk-nanhu',    type: 'peak', group: 'peak', name: '南湖大山',   lat: 24.3619, lng: 121.4395, alt: 3742 },
    { id: 'pk-zhongyang',type: 'peak', group: 'peak', name: '中央尖山',   lat: 24.3101, lng: 121.4162, alt: 3705 },
    { id: 'pk-qilai',    type: 'peak', group: 'peak', name: '奇萊主山',   lat: 24.0860, lng: 121.3232, alt: 3560 },
    { id: 'pk-hehuan',   type: 'peak', group: 'peak', name: '合歡山主峰', lat: 24.1423, lng: 121.2715, alt: 3417 },
    { id: 'pk-pintian',  type: 'peak', group: 'peak', name: '品田山',     lat: 24.4282, lng: 121.2672, alt: 3524 },
    { id: 'pk-nengao',   type: 'peak', group: 'peak', name: '能高山',     lat: 23.9912, lng: 121.2596, alt: 3262 },
    { id: 'pk-yubei',    type: 'peak', group: 'peak', name: '玉山北峰',   lat: 23.4874, lng: 120.9594, alt: 3858 },
  ];

  // 自訂位置標註（示範用；使用者可自行增刪）
  const markers = [
    { id: 'mk-demo-1', type: 'marker', group: 'mark', icon: '📌', name: '中興村架設點', lat: 22.7580, lng: 121.1490, alt: 15, note: '空曠、南向無遮蔽，適合架天線' },
    { id: 'mk-demo-2', type: 'marker', group: 'mark', icon: '🚗', name: '登山口停車處', lat: 23.2484, lng: 120.9862, alt: 2320, note: '向陽山登山口，可停約 10 輛' },
  ];

  // 早期版本的範例座標。範例站臺和標註會存進使用者的手機，光改上面的資料換不掉
  const OLD_POS = {
    'st-zhuzi': [25.2040, 121.5490], 'st-qixing': [25.1750, 121.5600], 'st-guanyin': [25.1260, 121.4230],
    'st-wufen': [25.0700, 121.7810], 'st-jiangzi': [25.0750, 121.7060], 'st-egong': [24.6300, 121.1500],
    'st-dadu': [24.1550, 120.6150], 'st-hehuan': [24.1420, 121.2760], 'st-yubei': [23.4920, 120.9580],
    'st-guan': [23.2570, 120.9210], 'st-shou': [22.6400, 120.2680], 'mk-demo-2': [23.2830, 121.0180],
  };

  /**
   * 把使用者存檔（或舊備份檔）裡「還停在早期錯誤座標」的範例換成正確座標。
   * 使用者自己移動過的不動；名稱、天線、頻率、海拔等其他欄位一律保留。
   * @returns {number} 換了幾個
   */
  function upgrade(list) {
    const now = new Map([...stations, ...markers].map((x) => [x.id, x]));
    let n = 0;
    (list || []).forEach((t) => {
      const old = t && OLD_POS[t.id], good = old && now.get(t.id);
      if (!good || t.lat !== old[0] || t.lng !== old[1]) return;
      t.lat = good.lat; t.lng = good.lng; n++;
      if (t.note === '台中望高寮') t.note = good.note;      // 望高寮是南邊另一個山頭
    });
    return n;
  }

  global.SampleData = { me, stations, peaks, markers, upgrade };
})(typeof window !== 'undefined' ? window : globalThis);
