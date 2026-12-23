# CLAUDE.md — 專案與協作說明

## 專案
塔臺對準儀：結合地圖與 AR 視角的無線電高山站臺（中繼台）路徑規劃與對準工具。
純靜態網頁，無建置步驟。詳見 `README.md`。

## 常用指令
```bash
python3 -m http.server 8000   # 本機預覽 http://localhost:8000
node test/geo.test.js         # 執行單元測試（無相依）
```

## 程式結構
- `js/geo.js` 地理/RF 數學（含 targetTopAlt 目標有效高度）
- `js/elevation.js` 高程/遮蔽/繞射/涵蓋/天際線輪廓
- `js/parse.js` 匯入解析（JSON/CSV/GPX + 萬用座標）
- `js/sky.js` 天文/星座/衛星　·　`js/sats.js` 多衛星追蹤（TLE+SGP4）
- `js/groups.js` 地點群組　·　`js/ui.js` 對話框/提示
- `js/attitude.js` 手機姿態（感測器事件 → 方位/仰角/傾斜）
- `js/map.js` 地圖　·　`js/ar.js` AR 視角　·　`js/app.js` 主控
- `js/update.js` 自動更新
- 數學或解析邏輯有變動時，請同步更新並執行 `test/geo.test.js`。

## 實體型別
- `me` 我的位置　·　`station` 站臺/中繼台　·　`peak` 參考山峰　·　`marker` 自訂標註
- 站臺、山峰、標註都可帶 `group` 欄位；沒帶就依 type 落到預設群組。
- 群組一律透過 `Groups.colorOf()` / `Groups.groupIdOf()` 取用，勿自行判斷顏色。
- 新增實體型別時，`app.js` 的 `allTargets()`、`ar.js` 的陸地目標清單、
  `map.js` 的 `render()` 三處都要同步。

## 手機優先
- 一律用 `UI.ask/confirm/alert/toast`，**不要用瀏覽器內建的
  `alert`/`confirm`/`prompt`** —— 本 App 會以「加入主畫面」的獨立模式執行，
  iOS 在該模式下對內建對話框的支援不可靠。
- 關鍵按鈕（浮層、AR 控制列）用 `UI.bindTap` 綁定，**不要只設 `onclick`**：
  iOS 獨立模式的「觸控→合成 click」不可靠，會變成按了沒反應。
- 面板上的按鈕用 `app.js` 的 `onTap`：先離開輸入框（收鍵盤、讓打到一半的欄位存檔）
  再執行，否則換一個項目編輯時剛打的字就遺失了。
- 觸控處理過後系統補送的 click，由 `ui.js` 最外層統一吃掉（`lastTouch`）。它會落在
  「換上來的」元素上（對話框剛開就被關掉），不要在個別按鈕各自處理。
- 手機新增項目後不要自動 focus 輸入框：鍵盤會蓋住結果。提示條不可擋住按鈕
  （`pointer-events: none`）。
- 呼叫原生全螢幕後要**驗證真的進了全螢幕**（`toggleFullscreen` 的
  setTimeout 檢查）：iPhone 的 API 可能存在、呼叫不報錯、但什麼都不發生。
- 錯誤原因用會停留的 `UI.alert` 呈現，別用幾秒就消失的 toast ——
  沒看到原因的失敗，感受上就是「壞掉了」。
- AR 仰角上下限為 `PITCH_MIN/PITCH_MAX`（-60°～90°）。上限必須含天頂，
  星座常在 60° 以上，鎖太低會變成手機轉不過去。
- 全螢幕要保留 `_setPseudoFull` 這條 CSS 後備路徑：iPhone Safari 沒有
  元素全螢幕 API，只靠原生 API 會按了沒反應。
- 面板可點元件在窄螢幕要 ≥40px 高、輸入框字級 ≥16px（小於 16px 時
  iOS 會在聚焦時自動放大整頁）。

## 版本與更新
- iPhone「加入主畫面」後 App 只會停在背景、不會重新載入，沒有更新機制就會一直
  跑舊版（發生過：部署 5 小時後使用者仍在用舊版）。更新由 `js/update.js` 負責。
- 版本號由 `deploy-pages.yml` 在部署時寫進 `index.html`（`__BUILD__`）與
  `version.json`；原始碼裡要保留佔位字串，也不要把 `version.json` 提交進來。
- 使用中（羅盤、相機、對話框、打字）不可自動重新載入，只顯示提示列；
  同一版只自動嘗試一次，避免無限重新載入。
- 使用者回報「還是怪怪的」時，先確認他手機上的版本（面板最下方）再查程式。

## AR 顯示與感測器
- AR「顯示」的仰角（標籤/HUD/對準提示）用光學等效地球半徑
  `K_DISPLAY`（=`Elevation.K_OPTICAL`≈1.13），與山稜線一致；
  無線電分析（遮蔽/連結預算）仍用設定的 4/3，勿混用。
- 手機朝向一律由 `Attitude.Tracker`（`js/attitude.js`）計算。**不要直接用
  `webkitCompassHeading` 當鏡頭方位、也不要用 `beta - 90` 當仰角**：前者在
  鏡頭仰角超過約 50° 時會跳到不相干的方位且不再隨手機轉動（iPhone 實機錄影
  量到差 100～136°，不是剛好 180°，所以也**不要用「轉回 180°」補救**）；
  後者手機一歪就錯十幾度。做法是
  α/β/γ 合成旋轉矩陣取鏡頭方向，羅盤只用來慢慢校正「北在哪」（`offset`）。
- 羅盤讀數依姿勢分可信度（`compassRef` 的 level 2/1/0），後仰時的讀數不可拿來
  改掉已校正的北方，超過 45° 一律不用。改動時要讓「實機錄影重播」測試仍通過。`webkitCompassAccuracy` 為 -1 時讀數是假的 0，要忽略。
- 平滑的是方向向量，不是角度（跨正北、近天頂才不會亂跳）。
- 羅盤給的是**磁北**，由 `settings.declination`（預設 -4.5，台灣）換算真北。
- `makeProjection` 的 `roll` 是手機左右歪的角度；AR 上任何「正下方」（引線、山體
  填色、地平線）都要跟著 roll 轉。地圖方位用 `mapHeading`（平放時看畫面上方），
  不是鏡頭方位。
- 羅盤按鈕的狀態要在權限詢問**回應之後**才同步（`enableSensor` 的 finally），
  不要用固定延遲。
- 距離 < `Geo.SAME_PLACE_M` 的目標視為就在原地：沒有方位/仰角可言，不畫箭頭。
- 方向箭頭只能放在 HUD 下緣與控制列上緣之間（`_arrowBand`），不可蓋住讀數。
  標籤也不可被 HUD／箭頭／按鈕壓住（`_blocks`），所以 HUD 要在排標籤之前畫。
- 投影一律走 `makeProjection`（透視／針孔相機），**不要再用「角度線性對應像素」**：
  那會讓偏離中心的標籤與相機實景對不上。水平垂直同一比例尺，垂直視野由
  畫面長寬比推得（`proj.vfov`），沒有另外的縱向誇大。
- 視野角是實例屬性 `this.hfov`，**不要再引入固定的 HFOV 常數**。沒開相機時
  = `this.baseHfov`（設定「視野」）；開相機時由 `camDisplayHfov(串流寬高, 視窗寬高,
  settings.camFov)` 推算（object-fit: cover 裁切，直拿手機約 40°）。開相機時的雙指
  縮放存成 `settings.camFov`（鏡頭長邊視角），不是存畫面視角 —— 換方向/全螢幕後
  畫面視角會變，鏡頭視角不會。
- 衛星一律走 `js/sats.js`（TLE 快取 12h + vendor/satellite 的 SGP4 本地
  傳播），不要對衛星位置輪詢網路；wheretheiss 只是 ISS 抓不到 TLE 時的
  備援。`Sky.predictPasses`（圓軌道近似）只給該備援用，TLE 在手時
  一律用 `Sats.nextPass`。
- 衛星目錄的 NORAD 編號可能錯：抓回的名稱要跟 `match` 比對，不合就用
  `nameQuery` 搜尋補救 —— 新增衛星時兩者都要填。

## 新增項目與海拔
- `alt: null` = 還不知道，**任何地方都不可顯示成 0，也不可拿去算仰角**。判斷用
  `Geo.altKnown(t)`，字樣用 `altPending(t)`（AR 是 `_altPending`）；海拔未知時 HUD
  不可顯示「已對準」。發生過：新項目先填 0 再背景查，查不到就永遠是 0 m。
- `altSrc`：`'dem'` 查到的、`'user'` 自己填的（填 0 也算數，不可覆蓋）。沒有來源的 0
  視為未知（舊版留下的），載入與匯入時由 `adoptAlt` 處理。
- 改位置一律走 `placeAt()`，再呼叫 `fillAltitudes(true)`；不要直接寫 `t.lat`／`t.lng`，
  也不要另外自己查海拔。查海拔固定用 z12，否則山頂會被抹平。
- 點地圖只開資訊卡（`onMapTap`），按卡片上的按鈕才新增（`onPickAdd` → `addPlace`）。
- 新增用的座標欄**不可動到「我的位置」**，按換行只收鍵盤。我的位置只由「GPS 定位」
  「輸入座標」改。發生過：貼座標按換行後我的位置被移過去，新站臺就變成 0 m、0°。
- `Parse.parseLatLng` 看不懂就回 `null`，**不可猜**（曾把短網址解成緯度 0、經度 0）；
  原因由 `Parse.coordProblem` 說明。加新格式時，「不該解析」的例子也要補進測試。
- 資料有變要更新畫面時用 `refreshSelected()`（不動地圖視野）；只有使用者自己選取時
  才用 `select(id)`。

## 高程資料
- 主要來源是 DEM 地形圖磚（`Elevation.demElevations`，AWS Terrarium），
  open-meteo 只是備援 —— 後者有速率限制，手機共用 IP 很容易 429。
- 圖磚 PNG 一律用 `decodeTerrariumPng`（DecompressionStream）自己解，
  **不要改用 canvas getImageData**：Safari 反指紋會加雜訊，R 通道錯 1 = 256m。
- 單元測試裡 open-meteo 的 mock 測試要先 `Elevation.setDemEnabled(false)`
  （Node 22 也有 DecompressionStream，否則會先去打圖磚）。
- 圖磚解碼後一律經 `despikeTile` 去單點尖刺（Terrarium 部分海岸線有 ±2000m 雜訊），
  門檻 max(200m, 1.5 像素寬)；改門檻要確認陡稜線/山頭的測試仍通過。

## AR 點選與地圖旋轉
- AR 標籤 `pointer-events: none`，點擊一律由 `ARView._tap` 用座標判定。
  開羅盤時每幀重建標籤，事件綁在標籤上會落到已脫離 DOM 的元素而失效。
- 清單、地圖 marker 等「會重繪的元素」：內容沒變就不要重建 DOM / setIcon。
- 地圖方向跟隨是自製的（放大容器 + CSS 旋轉）。**不要引入 leaflet-rotate**：
  它是 GPL-3.0，會讓整個 App 受 GPL 約束。
- AR 標籤字體不要用 `-webkit-text-stroke`（中文會描成鏤空鋸齒），用膠囊底色。

## 天際線（山體輪廓）
- 仰角用可見光的等效地球半徑 `Elevation.K_OPTICAL`（≈1.13），
  不是無線電的 4/3 —— AR 疊在相機畫面上才對得準。
- 主要做法 `computeSkylineDem`：圖磚依距離環帶（`SKY_RINGS`：≤20km z12、≤60km z10、
  ≤150km z8）一次抓好，720 條射線在本地逐像素掃描。環帶與 zoom 是用真值比對
  實測選的（台中平均差 0.008°），**不要為了省流量改回稀疏取樣**——舊版稜線頂
  常落在取樣點之間，遠山整排畫矮約 1°。
- 掃描邏輯 `prepareMarch`/`marchRay`（`marchSkyline` 為同步純函式）與取資料分開，
  高程由 `sample(sinLat, lng, ring)` 注入，改動時請用合成地形補測試。
  `computeSkylineSparse`（舊稀疏法、走 open-meteo）只是 DEM 不可用時的備援。
- 每條射線另存遮擋斷點 `bp`，AR 用 `Elevation.skylineHides` 判斷目標是否被
  更近的稜線擋住；比較時目標仰角要用 `skyline.obsAlt` 重算（同一基準）。
- 方位一律等間隔（第 i 筆 = i × `step`），查值用 `skylineElevAt`（索引內插），
  不要再線性搜尋。
- 輪廓存在獨立的 localStorage key `vrmap.skyline.v2`（約 100–200 KB），
  只在算完/清除/換位置時寫，**不要塞回主狀態**（主狀態每次改設定都會重寫）。

## 用語
- 一律使用「**站臺**」（不用「站台」）。
- 應用程式名稱：**塔臺對準儀**（不加副標）。

## 目標高度規則
- 目標有效高度 = `trueAlt`（目標真實高度，絕對海拔）若有填則**優先覆蓋**；
  否則為 `alt`（地面海拔）+ `antenna`（塔臺/天線高）。站臺沒填天線才套預設天線，
  山峰與標註不加（加了每座山都會高 6 m）。
- 一律透過 `Geo.targetTopAlt(t, 預設天線)` 取得，勿自行相加。

## 協作偏好（使用者指定）
- **該做就做，不要一直問確認。** 合理且可逆的下一步（含合併已審好的 PR、
  推送修正、部署設定等）直接執行，不必逐項徵求同意；完成後回報即可。
- 只有在真正無法自行判斷、或動作難以復原且影響重大時才詢問。
