/*
 * attitude.js — 手機姿態（羅盤 + 陀螺儀）
 * ------------------------------------------------------------------
 * 把 DeviceOrientation 事件換算成「鏡頭正對著哪裡」：方位、仰角、傾斜。
 *
 * 為什麼不能直接用 webkitCompassHeading 與 beta−90：
 *   1. webkitCompassHeading 量的是「手機頂端（y 軸）」的水平方位。平拿時沒問題，
 *      但看 AR 時手機是直立的，頂端指向天空，它的水平方位不穩定；手機往後仰
 *      （抬頭看山、看星星）時還會突然反轉 180°。
 *   2. alpha/beta/gamma 是有先後順序的歐拉角，直立附近是萬向鎖：手機稍微歪一點，
 *      三個值就一起大跳，單獨拿 beta 當仰角是錯的。
 *
 * 做法：三個角先合成旋轉矩陣，取出鏡頭/螢幕的方向向量（這在任何姿勢都連續）。
 * iOS 的 alpha 由陀螺儀融合而來，順暢但「北」是任意的，所以只把羅盤當成
 * 「北在哪裡」的校正量：只在手機角度可信時取樣，慢慢修正，不直接拿來轉畫面。
 *
 * 世界座標一律為 [東, 北, 上]；方位為順時針、北 = 0。
 */
(function (global) {
  'use strict';

  const RAD = Math.PI / 180;
  const norm360 = (a) => ((a % 360) + 360) % 360;
  const norm180 = (a) => norm360(a + 180) - 180;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = (a) => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  const azOf = (v) => norm360(Math.atan2(v[0], v[1]) / RAD);
  const horiz = (v) => Math.hypot(v[0], v[1]);
  const isNum = (v) => typeof v === 'number' && isFinite(v);

  /** 羅盤誤差超過這個度數就提醒使用者校正 */
  const POOR_ACC = 30;

  /**
   * W3C 的 Z-X'-Y'' 歐拉角 → 裝置三軸在世界座標的方向。
   * x = 螢幕右方、y = 手機頂端、z = 螢幕朝外（鏡頭朝 −z）。
   */
  function deviceAxes(alpha, beta, gamma) {
    const cZ = Math.cos(alpha * RAD), sZ = Math.sin(alpha * RAD);
    const cX = Math.cos(beta * RAD), sX = Math.sin(beta * RAD);
    const cY = Math.cos(gamma * RAD), sY = Math.sin(gamma * RAD);
    return {
      x: [cZ * cY - sZ * sX * sY, cY * sZ + cZ * sX * sY, -cX * sY],
      y: [-cX * sZ, cZ * cX, sX],
      z: [cY * sZ * sX + cZ * sY, sZ * sY - cZ * cY * sX, cX * cY],
    };
  }

  /** 裝置軸 → 鏡頭方向 f 與「畫面上方」u。畫面轉橫時上方不再是手機頂端。 */
  function cameraAxes(ax, screenAngle) {
    const o = (screenAngle || 0) * RAD, s = Math.sin(o), c = Math.cos(o);
    return {
      f: [-ax.z[0], -ax.z[1], -ax.z[2]],
      u: [0, 1, 2].map((i) => ax.x[i] * s + ax.y[i] * c),
    };
  }

  /** 繞鉛直軸把方位增加 deg（順時針） */
  function yaw(v, deg) {
    const s = Math.sin(deg * RAD), c = Math.cos(deg * RAD);
    return [v[0] * c + v[1] * s, v[1] * c - v[0] * s, v[2]];
  }

  /**
   * 鏡頭方向 + 畫面上方 → 方位、仰角、傾斜、地圖方位。
   *   roll       正 = 手機順時針歪
   *   mapHeading 地圖用的朝向：手機平放時是「畫面上方」指的方向，直立時與鏡頭
   *              方位相同，中間連續變化。平放時鏡頭朝地，鏡頭方位沒有意義。
   */
  function toAngles(f, u) {
    const pitch = Math.asin(Math.max(-1, Math.min(1, f[2]))) / RAD;
    const r = cross(f, u);
    const level = [-r[1], r[0], 0];
    const heading = horiz(f) > 0.02 ? azOf(f) : azOf(level);
    const h = heading * RAD, p = pitch * RAD;
    const R0 = [Math.cos(h), -Math.sin(h), 0];
    const U0 = [-Math.sin(h) * Math.sin(p), -Math.cos(h) * Math.sin(p), Math.cos(p)];
    return {
      heading, pitch,
      roll: Math.atan2(dot(u, R0), dot(u, U0)) / RAD,
      mapHeading: horiz(r) > 0.3 ? azOf(level) : heading,
    };
  }

  /**
   * 目前這個姿勢下，羅盤讀數對應到「姿態座標」裡的哪個方位？可信度多高？
   *   level 2 手機頂端明確指向某個水平方向（平拿、前傾、橫拿）
   *   level 1 接近垂直：頂端的水平分量很小，歪個幾度讀數就可能差二三十度，
   *           也可能反轉 180°，只拿來慢慢修正
   *   level 0 後仰：很可能已經反轉，只在完全沒有參考時暫用
   * 回傳 null 表示這個姿勢無法使用（例如直立時又歪得很厲害）。
   */
  function compassRef(ax) {
    const y = ax.y, f = [-ax.z[0], -ax.z[1], -ax.z[2]];
    const yh = horiz(y), fh = horiz(f);
    const along = yh > 1e-6 && fh > 1e-6 ? (y[0] * f[0] + y[1] * f[1]) / (yh * fh) : 0;
    const tilt = Math.abs(ax.x[2]);                 // 左右歪斜 = sin(角度)
    if (yh >= 0.5) {
      if (fh < 0.2) return f[2] < 0 ? { az: azOf(y), level: 2 } : null;   // 平放 / 螢幕朝下
      if (along > -0.5) return f[2] < 0.7 ? { az: azOf(y), level: 2 } : null;
      return tilt < 0.3 ? { az: azOf([-ax.x[1], ax.x[0], 0]), level: 0 } : null;
    }
    if (tilt > 0.2) return null;
    // 略前傾、又沒有歪：頂端方位與鏡頭方位一致，一樣可信
    const agree = f[2] < -0.1 && Math.abs(norm180(azOf(y) - azOf(f))) < 10;
    return { az: azOf(f), level: agree ? 2 : f[2] <= 0.35 ? 1 : 0 };
  }

  /** 事件裡的羅盤讀數；無效（iOS 以 −1 表示）時回傳 null */
  function compassOf(e) {
    const h = e.webkitCompassHeading;
    if (!isNum(h) || h < 0) return null;
    const acc = e.webkitCompassAccuracy;
    if (isNum(acc) && acc < 0) return null;
    return { heading: h, accuracy: isNum(acc) ? acc : null };
  }

  class Tracker {
    constructor() { this.reset(); }

    reset() {
      this.offset = null;        // 姿態座標的方位 + offset = 磁北方位
      this.level = -1;           // 目前 offset 來自多可信的姿勢
      this.accuracy = null;      // 羅盤誤差（度），未知為 null
      this.poor = false;         // 羅盤誤差持續偏大
      this._f = this._u = null;  // 平滑後的方向向量
      this._src = null;
      this._t = null;
      this._tFast = -Infinity;   // 快速收斂期的起點
      this._tOff = null;         // 從何時起持續偏離
      this._tPoor = null;
      this._prevF = null;
      this._hold = null;         // 尚未取得「北」之前暫用的偏移
    }

    /** 是否已經知道北在哪（沒有的話方位只是暫用值） */
    get calibrated() { return this.offset != null; }

    /**
     * @param e    DeviceOrientationEvent
     * @param opt  { now(ms), screenAngle, declination, absolute, heading }
     *             heading = 目前畫面的方位；還沒取得北之前以它為起點
     * @returns {heading, pitch, roll, mapHeading, calibrated, relative} 或 null（事件是空的）
     */
    update(e, opt) {
      if (!isNum(e.beta)) return null;
      const o = opt || {};
      const now = isNum(o.now) ? o.now : Date.now();
      const dt = this._t == null ? 0 : Math.max(0, Math.min(0.25, (now - this._t) / 1000));
      const gap = this._t != null && now - this._t > 500;
      this._t = now;

      const isIOS = isNum(e.webkitCompassHeading);
      const hasAlpha = isNum(e.alpha);
      const src = isIOS ? 'compass' : hasAlpha ? (o.absolute || e.absolute === true ? 'absolute' : 'relative') : 'tilt';
      const changed = src !== this._src;
      if (changed) { this._src = src; this.offset = null; this.level = -1; this._f = null; }

      const ax = deviceAxes(hasAlpha ? e.alpha : 0, e.beta, isNum(e.gamma) ? e.gamma : 0);
      const cam = cameraAxes(ax, o.screenAngle);

      if (src === 'compass') this._calibrate(compassOf(e), ax, now, dt, hasAlpha);
      else if (src !== 'tilt') this.offset = 0;    // alpha 本身就以北為準

      // 還不知道北在哪：從目前畫面的方位接著轉，至少轉動方向是對的
      if (this.offset == null && this._hold == null) {
        this._hold = isNum(o.heading) ? o.heading - toAngles(cam.f, cam.u).heading - (o.declination || 0) : 0;
      }
      const off = (this.offset != null ? this.offset : this._hold) + (o.declination || 0);
      const f = yaw(cam.f, off), u = yaw(cam.u, off);

      // 平滑的是方向向量而不是角度，所以跨過正北、天頂都不會亂跳。
      // iOS 的姿態本來就很穩，少濾一點反應才快；Android 的絕對方位較吵。
      if (!this._f || gap || dot(f, this._f) < 0) { this._f = f; this._u = u; }
      else {
        const k = 1 - Math.exp(-dt / (src === 'compass' && hasAlpha ? 0.05 : 0.15));
        this._f = unit(f.map((v, i) => this._f[i] + (v - this._f[i]) * k));
        const mu = u.map((v, i) => this._u[i] + (v - this._u[i]) * k);
        const d = dot(mu, this._f);
        this._u = unit(mu.map((v, i) => v - d * this._f[i]));
      }
      const out = toAngles(this._f, this._u);
      out.calibrated = this.calibrated;
      out.relative = src === 'relative' && e.absolute === false;   // 裝置沒有磁力計，北是任意的
      return out;
    }

    /** 用羅盤讀數修正「北在哪」 */
    _calibrate(c, ax, now, dt, hasAlpha) {
      this._trackAccuracy(c, now);
      // 轉動中不校正：羅盤比陀螺儀慢半拍，邊轉邊校正會被拖著跑
      const f = ax.z;
      const turn = this._prevF ? Math.acos(Math.max(-1, Math.min(1, dot(f, this._prevF)))) / RAD : 0;
      this._prevF = f;
      if (!c) return;
      const ref = compassRef(ax);
      if (!ref) return;
      const want = c.heading - ref.az;

      if (!hasAlpha) { this.offset = want; this.level = ref.level; return; }  // 沒有陀螺儀方位，只能直接用
      if (this.offset == null) {
        this.offset = want; this.level = ref.level; this._tFast = now;
        return;
      }
      if (dt > 0 && turn / dt > 60) return;

      let diff = norm180(want - this.offset);
      if (ref.level < this.level) {
        if (ref.level === 0) return;               // 後仰時的讀數不拿來改已經可信的校正
      } else if (ref.level > this.level) {
        this.level = ref.level;                    // 之前是將就用的，換成可信的
        this._tFast = now; this._tOff = null;
        if (Math.abs(diff) > 15) { this.offset += diff; return; }
      }
      // 接近垂直時的 180° 反轉：軸線仍是對的，只是前後顛倒
      if (ref.level < 2 && Math.abs(diff) > 120) diff = norm180(diff + 180);

      // 可信度較低的讀數只慢慢修正（夠抵銷陀螺儀每分鐘一兩度的漂移就好）
      if (ref.level < this.level) {
        this.offset += diff * (1 - Math.exp(-dt / 20));
        return;
      }

      // 持續偏離（例如剛離開鐵門旁邊）→ 重新快速收斂，不要慢慢爬好幾十秒
      if (Math.abs(diff) > 15) {
        if (this._tOff == null) this._tOff = now;
        else if (now - this._tOff > 1500) { this._tFast = now; this._tOff = null; }
      } else this._tOff = null;

      const acc = c.accuracy == null ? 15 : c.accuracy;
      const tau = now - this._tFast < 1500 ? 0.3 : acc <= 15 ? 3 : acc <= POOR_ACC ? 6 : 12;
      this.offset += diff * (1 - Math.exp(-dt / tau));
    }

    /** 羅盤誤差連續 3 秒偏大才算「不準」，避免提示忽隱忽現 */
    _trackAccuracy(c, now) {
      this.accuracy = c ? c.accuracy : null;
      const bad = !c || (c.accuracy != null && c.accuracy > POOR_ACC);
      if (bad) {
        if (this._tPoor == null) this._tPoor = now;
        if (now - this._tPoor > 3000) this.poor = true;
      } else if (c.accuracy == null || c.accuracy <= POOR_ACC - 5) { this._tPoor = null; this.poor = false; }
    }
  }

  global.Attitude = { Tracker, deviceAxes, cameraAxes, toAngles, compassRef, compassOf, norm180, norm360 };
})(typeof window !== 'undefined' ? window : globalThis);
