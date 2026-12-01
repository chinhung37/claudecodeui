'use strict';

// 避震軟硬分析核心：純運算，不碰 DOM，瀏覽器與 Node 測試共用。
//
// 座標系（車身）：X 向前、Y 向左、Z 向上（右手系）。
//   p = 繞 X 的角速度（正值 = 左側上升、車身向右傾）
//   q = 繞 Y 的角速度（正值 = 車頭下沉）
//   r = 繞 Z 的角速度（正值 = 向左轉）
// 手機原始資料（W3C DeviceMotionEvent）：
//   accelerationIncludingGravity：m/s²，靜止時指向「上」（平放螢幕朝上 = z +9.8）
//   rotationRate：deg/s，規範上 alpha=繞 z、beta=繞 x、gamma=繞 y
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SuspAnalysis = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const G = 9.80665;
  const RAD = Math.PI / 180;
  const DEG = 180 / Math.PI;

  // 錄製資料每筆 7 個數：時間(ms)、加速度含重力 x,y,z、rotationRate alpha,beta,gamma
  const STRIDE = 7;

  // 判定「穩定煞車 / 加速 / 過彎」的門檻（單位 g）
  const GATE = {
    neutral: 0.05,
    longMin: 0.15,
    longCrossMax: 0.1,
    latMin: 0.2,
    latCrossMax: 0.15,
  };

  const CORNERS = ['FL', 'FR', 'RL', 'RR'];

  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function cross(a, b) {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  }
  function norm(a) { return Math.sqrt(dot(a, a)); }
  function scale(a, k) { return [a[0] * k, a[1] * k, a[2] * k]; }
  function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
  function unit(a) {
    const n = norm(a);
    return n > 1e-9 ? scale(a, 1 / n) : null;
  }

  // 由「靜止重力向量」與「前進方向提示」(皆為手機座標) 建立 手機→車身 旋轉矩陣。
  // 回傳 3 列：車身 X、Y、Z 軸在手機座標下的單位向量。
  function buildFrame(gravity, forwardHint) {
    const up = unit(gravity);
    if (!up) throw new Error('重力向量無效');
    const horiz = sub(forwardHint, scale(up, dot(forwardHint, up)));
    const hn = norm(horiz);
    if (hn < 0.3 * norm(forwardHint) || hn < 1e-6) {
      throw new Error('前進方向和重力方向太接近，無法判定前方');
    }
    const fwd = scale(horiz, 1 / hn);
    return [fwd, cross(up, fwd), up];
  }

  function toCar(R, v) { return [dot(R[0], v), dot(R[1], v), dot(R[2], v)]; }

  // rotationRate(alpha,beta,gamma deg/s) → 手機座標角速度 (x,y,z rad/s)
  function gyroDevice(alpha, beta, gamma, mapping) {
    if (mapping === 'alt') return [alpha * RAD, beta * RAD, gamma * RAD];
    return [beta * RAD, gamma * RAD, alpha * RAD];
  }

  // 前進方向預設（手機座標）。螢幕朝駕駛時，不論直放或橫放，前方都是 -z。
  const FORWARD_PRESETS = {
    facingDriver: [0, 0, -1],
    flatTopForward: [0, 1, 0],
  };

  // 二階 Butterworth（RBJ biquad）
  class Biquad {
    // type：'lp' 低通、'hp' 高通（Butterworth）、'notch' 帶阻（q = 中心頻率 ÷ 頻寬）
    constructor(type, fc, fs, q = Math.SQRT1_2) {
      const f = Math.min(fc, fs * 0.45);
      const w0 = 2 * Math.PI * f / fs;
      const cw = Math.cos(w0);
      const alpha = Math.sin(w0) / (2 * q);
      let b0, b1, b2;
      if (type === 'lp') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; }
      else if (type === 'notch') { b0 = 1; b1 = -2 * cw; b2 = 1; }
      else { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; }
      const a0 = 1 + alpha;
      this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
      this.a1 = -2 * cw / a0; this.a2 = (1 - alpha) / a0;
      this.x1 = this.x2 = this.y1 = this.y2 = 0;
    }
    step(x) {
      const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
      return y;
    }
  }

  class Band {
    constructor(lo, hi, fs) { this.hp = new Biquad('hp', lo, fs); this.lp = new Biquad('lp', hi, fs); }
    step(x) { return this.lp.step(this.hp.step(x)); }
  }

  // 過原點的線性回歸：角度 = 斜率 × g，斜率即 deg/g
  class Gradient {
    constructor() { this.sxx = 0; this.sxy = 0; this.syy = 0; this.n = 0; this.xMax = 0; }
    add(x, y) { this.sxx += x * x; this.sxy += x * y; this.syy += y * y; this.n++; this.xMax = Math.max(this.xMax, x); }
    value(minN) { return this.n >= minN && this.sxx > 0 ? this.sxy / this.sxx : null; }
    // 過原點回歸的 R²：角度有多少比例能用「G 值 × 斜率」解釋
    r2() { return this.sxx > 0 && this.syy > 0 ? (this.sxy * this.sxy) / (this.sxx * this.syy) : null; }
  }

  // 低頻 0.5–3 Hz（車身起伏）與高頻 4–15 Hz（路面傳入的硬度）
  const RIDE_LO = [0.5, 3];
  const RIDE_HI = [4, 15];
  // 四輪投影用的低通（Hz）：涵蓋車身擺動，避開手機在支架上的晃動
  const PROJ_HZ = 3.5;
  // deg/g 回歸的 R² 低於這個值，代表角度大多不是 G 值造成的（路面起伏、雜訊），不予判讀
  const MIN_R2 = 0.5;

  // 四輪相對手機的位置（公尺，車身座標）
  function cornerOffsets(s) {
    const wb = s.wheelbase / 1000, tf = s.trackF / 2000, tr = s.trackR / 2000;
    const px = -s.phoneX / 1000, py = s.phoneY / 1000;
    return {
      FL: [0 - px, tf - py],
      FR: [0 - px, -tf - py],
      RL: [-wb - px, tr - py],
      RR: [-wb - px, -tr - py],
    };
  }

  // 路感比依時速分段統計（km/h）：車速越快路面高頻輸入越多，跨車速比較會失真
  const SPEED_BANDS = [
    { label: '0–30', from: 0, to: 30 },
    { label: '30–60', from: 30, to: 60 },
    { label: '60 以上', from: 60, to: Infinity },
  ];
  // GPS 超過這麼久沒更新就當作不知道時速
  const GPS_STALE_MS = 3000;
  const GPS_STRIDE = 2; // 錄製的 GPS 軌跡每筆：時間(ms，與感測資料同一時間軸)、時速(m/s)

  function speedBand(kmh) {
    if (kmh == null || !isFinite(kmh)) return -1;
    return SPEED_BANDS.findIndex((b) => kmh >= b.from && kmh < b.to);
  }

  function emptyRide() {
    const o = {};
    for (const c of CORNERS) o[c] = { lo2: 0, hi2: 0, n: 0, wLo2: 0, wHi2: 0 };
    return o;
  }

  // 依時間取 GPS 時速（沿用最近一筆；太舊就回 null）。時間需遞增查詢。
  class SpeedTrack {
    constructor(gps) {
      this.g = gps && gps.length >= GPS_STRIDE ? gps : null;
      this.i = -1;
    }
    at(t) {
      const g = this.g;
      if (!g) return null;
      while (this.i + 1 < g.length / GPS_STRIDE && g[(this.i + 1) * GPS_STRIDE] <= t) this.i++;
      if (this.i < 0) return null;
      const o = this.i * GPS_STRIDE;
      return t - g[o] <= GPS_STALE_MS ? g[o + 1] : null;
    }
  }

  // 車身俯仰/側傾超過這個角度不合理（一般車輛過彎、煞車都在 6–7° 以內），代表陀螺儀積分出錯，直接歸零
  const MAX_BODY_DEG = 8;
  // GPS 時速低於這個值且持續 0.5 秒，視為停車：車身傾角直接歸零
  const STILL_KMH = 2;
  // 側傾 deg/g 只用這個時速以下的彎道（有 GPS 時）
  const ROLL_MAX_KMH = 50;

  // 皮爾森相關係數的累加器
  class Corr {
    constructor() { this.n = 0; this.sx = 0; this.sy = 0; this.sxx = 0; this.syy = 0; this.sxy = 0; }
    add(x, y) {
      this.n++; this.sx += x; this.sy += y; this.sxx += x * x; this.syy += y * y; this.sxy += x * y;
    }
    value() {
      const n = this.n;
      if (n < 2) return null;
      const cov = this.sxy - this.sx * this.sy / n, vx = this.sxx - this.sx * this.sx / n, vy = this.syy - this.sy * this.sy / n;
      return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
    }
  }

  // 陀螺儀軸對應投票：各瀏覽器 rotationRate 的 alpha/beta/gamma 對應不一致。
  // 過彎時偏航角速度與側向 G 必定同步變化（a_y = v·r），用相關係數判斷哪一種對應正確。
  // 只接受正相關：實車資料（替代軸序的手機）裡，標準對應的相關是 −0.78，
  // 若允許「正負號相反」，錯的對應反而會被選中。
  const AXES_CANDIDATES = ['spec', 'alt'];
  class AxesVote {
    constructor(R, fs) {
      this.R = R;
      this.fs = fs;
      this.lpA = new Biquad('lp', 1, fs);
      this.lpR = {};
      this.corr = {};
      for (const m of AXES_CANDIDATES) { this.lpR[m] = new Biquad('lp', 1, fs); this.corr[m] = new Corr(); }
      this.count = 0;
    }
    // lat：未修正的側向加速度 m/s²；d：已扣零點的 rotationRate（deg/s）
    add(lat, d) {
      this.count++;
      const a = this.lpA.step(lat);
      const use = this.count > this.fs * 2 && Math.abs(a) >= 0.08 * G;
      for (const m of AXES_CANDIDATES) {
        const yaw = this.lpR[m].step(dot(this.R[2], gyroDevice(d[0], d[1], d[2], m)));
        if (use) this.corr[m].add(yaw, a);
      }
    }
    // 過彎資料夠多且結果明確時回傳 { mapping, sign, corr }，否則 null
    decide() {
      const n = this.corr.spec.n;
      if (n < this.fs * 3) return null;
      const scored = AXES_CANDIDATES.map((m) => ({ m, c: this.corr[m].value() }))
        .filter((x) => x.c != null)
        .sort((a, b) => b.c - a.c);
      if (!scored.length || scored[0].c < 0.6) return null;
      if (scored[1] && scored[1].c > scored[0].c - 0.3) return null;
      return { mapping: scored[0].m, sign: 1, corr: scored[0].c };
    }
  }

  // 支架共振偵測：行駛中把陀螺儀與垂直加速度切成約 4 秒一段做頻譜（Welch 平均），
  // 找 4–15 Hz 內陀螺儀能量的尖峰。實車資料（中華 J SPACE、支架裝前方）行駛中陀螺儀三軸
  // 與垂直加速度都在 12–14 Hz 出現同一個尖峰，車身本身不會三個方向同頻轉動，判斷是手機＋支架的共振。
  const MOUNT_BAND = [4, 15];
  const MOUNT_MIN_SEGS = 6; // 至少 6 段（約 13 秒行駛）才下判斷
  const MOUNT_MIN_PROM = 4; // 尖峰能量 ≥ 4 倍中位數才算明顯共振
  // 支架晃動（陀螺儀 4–15 Hz）至少要跟車身擺動（0.5–3 Hz）一樣大才算支架問題。
  // 實車：手機平放時晃動比 0.43，頻譜在 4.1 Hz（頻段最底端）出現的「尖峰」其實是車身擺動的尾巴。
  const MOUNT_MIN_RATIO = 1;
  const NOTCH_WIDTH = 3; // 避開共振時排除的頻寬（Hz），約 ±1.5 Hz

  class MountMeter {
    constructor(fs) {
      this.fs = fs;
      this.N = Math.max(64, Math.round(fs * 4));
      this.hop = Math.round(this.N / 2);
      this.df = fs / this.N;
      const kLo = Math.max(1, Math.ceil(3 / this.df));
      const kHi = Math.min(Math.floor(this.N / 2) - 1, Math.floor(Math.min(16, fs * 0.45) / this.df));
      this.ks = [];
      for (let k = kLo; k <= kHi; k++) this.ks.push(k);
      // 預先算好 Hann 窗與各頻率的 cos/sin
      this.win = Float64Array.from({ length: this.N }, (_, t) => 0.5 - 0.5 * Math.cos(2 * Math.PI * t / (this.N - 1)));
      this.cos = this.ks.map((k) => Float64Array.from({ length: this.N }, (_, t) => Math.cos(2 * Math.PI * k * t / this.N)));
      this.sin = this.ks.map((k) => Float64Array.from({ length: this.N }, (_, t) => Math.sin(2 * Math.PI * k * t / this.N)));
      this.buf = [0, 1, 2, 3].map(() => new Float64Array(this.N)); // 垂直加速度、陀螺儀三軸
      this.pos = 0;
      this.run = 0;
      this.sinceHop = 0;
      this.psdZ = new Float64Array(this.ks.length);
      this.psdG = new Float64Array(this.ks.length);
      this.segs = 0;
      // 時域：陀螺儀高頻（支架晃動）與低頻（車身擺動）的 RMS
      this.hiF = [0, 1, 2].map(() => new Band(MOUNT_BAND[0], MOUNT_BAND[1], fs));
      this.loF = [0, 1, 2].map(() => new Band(RIDE_LO[0], RIDE_LO[1], fs));
      this.hi2 = 0; this.lo2 = 0; this.n = 0;
    }

    // z：垂直加速度 m/s²；d：陀螺儀三軸 deg/s（已扣零點）；moving：是否在行駛。
    // 剛分析完一段時回傳 true。
    add(z, d, moving) {
      let hi = 0, lo = 0;
      for (let k = 0; k < 3; k++) {
        hi += this.hiF[k].step(d[k]) ** 2;
        lo += this.loF[k].step(d[k]) ** 2;
      }
      if (!moving) { this.run = 0; return false; }
      this.hi2 += hi; this.lo2 += lo; this.n++;
      this.buf[0][this.pos] = z;
      for (let k = 0; k < 3; k++) this.buf[k + 1][this.pos] = d[k];
      this.pos = (this.pos + 1) % this.N;
      this.run++;
      this.sinceHop++;
      if (this.run < this.N || this.sinceHop < this.hop) return false;
      this.sinceHop = 0;
      this.analyze();
      return true;
    }

    analyze() {
      const N = this.N;
      for (let c = 0; c < 4; c++) {
        // 依時間順序取出這一段，扣平均
        const seg = new Float64Array(N);
        let mean = 0;
        for (let t = 0; t < N; t++) { seg[t] = this.buf[c][(this.pos + t) % N]; mean += seg[t]; }
        mean /= N;
        for (let t = 0; t < N; t++) seg[t] = (seg[t] - mean) * this.win[t];
        const out = c === 0 ? this.psdZ : this.psdG;
        for (let i = 0; i < this.ks.length; i++) {
          let re = 0, im = 0;
          const cs = this.cos[i], sn = this.sin[i];
          for (let t = 0; t < N; t++) { re += seg[t] * cs[t]; im -= seg[t] * sn[t]; }
          out[i] += re * re + im * im;
        }
      }
      this.segs++;
    }

    result() {
      const f = this.ks.map((k) => k * this.df);
      const idx = f.map((x, i) => i).filter((i) => f[i] >= MOUNT_BAND[0] && f[i] <= MOUNT_BAND[1]);
      let peak = null;
      if (this.segs > 0 && idx.length >= 3) {
        let best = idx[0];
        for (const i of idx) if (this.psdG[i] > this.psdG[best]) best = i;
        // 尖峰必須在頻段中間、兩側都比較低；卡在邊緣代表只是頻段外的能量漏進來
        const interior = best !== idx[0] && best !== idx[idx.length - 1];
        const sorted = idx.map((i) => this.psdG[i]).sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        // 拋物線內插讓尖峰頻率比格點更準
        let hz = f[best];
        if (best > 0 && best < f.length - 1) {
          const a = this.psdG[best - 1], b = this.psdG[best], c = this.psdG[best + 1];
          const den = a - 2 * b + c;
          if (den !== 0) hz += Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) * this.df;
        }
        peak = { hz, prominence: median > 0 ? this.psdG[best] / median : null, interior };
      }
      const wobble = this.n ? Math.sqrt(this.hi2 / this.n) : null;
      const body = this.n ? Math.sqrt(this.lo2 / this.n) : null;
      return {
        segs: this.segs,
        seconds: this.n / this.fs,
        peakHz: peak ? peak.hz : null,
        prominence: peak ? peak.prominence : null,
        detected: !!peak && peak.interior && this.segs >= MOUNT_MIN_SEGS && peak.prominence >= MOUNT_MIN_PROM
          && wobble != null && body > 0 && wobble / body >= MOUNT_MIN_RATIO,
        wobble, // 陀螺儀 4–15 Hz RMS（deg/s）＝支架晃動
        body, // 陀螺儀 0.5–3 Hz RMS（deg/s）＝車身擺動
        ratio: wobble != null && body > 0 ? wobble / body : null,
        // 畫圖用：各頻率的陀螺儀與垂直加速度能量（平均）
        spectrum: f.map((hz, i) => ({ hz, gyro: this.segs ? this.psdG[i] / this.segs : 0, z: this.segs ? this.psdZ[i] / this.segs : 0 })),
      };
    }
  }

  class Processor {
    // calib: { R, gMag, gyroBias:[alpha,beta,gamma], hasGyro }
    // settings: 幾何、翻轉、陀螺儀軸對應、rideGate…
    constructor(calib, settings, fs) {
      this.calib = calib;
      this.s = settings;
      this.fs = fs;
      this.minN = Math.max(10, Math.round(fs * 1));
      // deg/g 至少要 2 秒符合條件的資料才算（1 秒的彎道太容易被單一路況帶偏）
      this.gradMinN = Math.max(10, Math.round(fs * 2));
      this.offsets = cornerOffsets(settings);
      this.signs = {
        long: settings.flipLong ? -1 : 1,
        lat: settings.flipLat ? -1 : 1,
        pitch: settings.flipPitch ? -1 : 1,
        roll: settings.flipRoll ? -1 : 1,
      };
      this.lpAx = new Biquad('lp', 2, fs);
      this.lpAy = new Biquad('lp', 2, fs);
      // 判斷「車身回到中立」用未經姿態修正的加速度，避免姿態算錯時自己卡住
      this.lpFx = new Biquad('lp', 2, fs);
      this.lpFy = new Biquad('lp', 2, fs);
      // 陀螺儀軸對應：auto 先用標準對應，過彎資料夠了再自動判斷
      const axes = settings.gyroAxes || 'auto';
      this.axesAuto = axes === 'auto';
      // 自動模式的起始對應：上次判斷出的結果（gyroAxesHint）或標準；過彎後仍會再確認
      const hint = settings.gyroAxesHint === 'alt' || settings.gyroAxesHint === 'spec' ? settings.gyroAxesHint : 'spec';
      this.axes = { mapping: this.axesAuto ? hint : axes, sign: 1, decided: !this.axesAuto, corr: null };
      this.vote = this.axesAuto && calib.hasGyro ? new AxesVote(calib.R, fs) : null;
      // 四輪投影只用低頻：實車資料裡陀螺儀 4–15 Hz 主要是手機在支架上晃（比車身擺動大好幾倍），
      // 拿去推算 1 公尺外的輪子會被放大成假的震動。垂直加速度與角速度走同一個低通，相位才對得上。
      this.lpP = new Biquad('lp', PROJ_HZ, fs);
      this.lpQ = new Biquad('lp', PROJ_HZ, fs);
      this.lpZ = new Biquad('lp', PROJ_HZ, fs);
      this.bands = {};
      for (const c of CORNERS) this.bands[c] = new Band(RIDE_LO[0], RIDE_LO[1], fs);
      // 高頻（路面傳入）用手機位置的實測值，四輪共用
      this.hiBand = new Band(RIDE_HI[0], RIDE_HI[1], fs);
      // 支架共振：偵測後在路面震動裡排除共振頻段（settings.avoidResonance，預設開）。
      // settings.notchHz：沒給（undefined）= 即時模式，邊走邊偵測；
      // 數字 = 回放時整段掃出的共振頻率，從頭就用；null = 掃過確定沒有共振，不再偵測。
      this.mount = new MountMeter(fs);
      this.notchAuto = settings.avoidResonance !== false;
      this.liveNotch = settings.notchHz === undefined;
      this.fixedNotch = settings.notchHz || null;
      this.notch = null;
      this.notchHz = null;
      this.lastMoving = false;
      if (this.notchAuto && this.fixedNotch) this.setNotch(this.fixedNotch);
      this.reset();
    }

    reset() {
      this.tPrev = null;
      this.rollInt = 0; this.pitchInt = 0;
      this.refRoll = 0; this.refPitch = 0;
      this.roll = 0; this.pitch = 0;
      this.axF = 0; this.ayF = 0;
      this.pPrev = 0; this.qPrev = 0; this.zPrev = 0;
      this.gateMs = 0;
      this.grad = { dive: new Gradient(), squat: new Gradient(), rollL: new Gradient(), rollR: new Gradient() };
      this.ride = emptyRide();
      this.rideBands = SPEED_BANDS.map(emptyRide);
      this.speedMax = null;
      this.count = 0;
      this.duration = 0;
      this.still = 0;
      this.anomalies = 0;
    }

    // 姿態積分歸零（換軸對應或角度不合理時）
    resetAttitude() {
      this.rollInt = 0; this.pitchInt = 0;
      this.refRoll = 0; this.refPitch = 0;
      this.roll = 0; this.pitch = 0;
    }

    // 只清統計，保留濾波器/角度狀態（給「重設統計」按鈕用）
    setNotch(hz) {
      this.notchHz = hz;
      this.notch = new Biquad('notch', hz, this.fs, hz / NOTCH_WIDTH);
    }

    resetStats() {
      for (const k of Object.keys(this.grad)) this.grad[k] = new Gradient();
      this.ride = emptyRide();
      this.rideBands = SPEED_BANDS.map(emptyRide);
      this.speedMax = null;
      this.duration = 0;
    }

    // speed：GPS 時速 m/s，不知道就給 null
    step(t, ax, ay, az, ra, rb, rg, speed) {
      const dt = this.tPrev == null ? 1 / this.fs : Math.min(0.1, Math.max(0.001, (t - this.tPrev) / 1000));
      this.tPrev = t;
      this.count++;
      this.duration += dt;
      const { R, gMag, gyroBias, hasGyro } = this.calib;
      const sg = this.signs;

      const f = toCar(R, [ax, ay, az]);
      const fx = f[0] * sg.long;
      const fy = f[1] * sg.lat;
      const fz = f[2] - gMag;

      let p = 0, q = 0, r = 0;
      if (hasGyro) {
        const d = [ra - gyroBias[0], rb - gyroBias[1], rg - gyroBias[2]];
        if (this.vote) {
          this.vote.add(f[1], d);
          const v = this.vote.decide();
          if (v) {
            const changed = v.mapping !== this.axes.mapping || v.sign !== this.axes.sign;
            this.axes = { mapping: v.mapping, sign: v.sign, decided: true, corr: v.corr };
            this.vote = null;
            // 之前用錯的對應算出來的姿態與統計都不可信，清掉重來
            if (changed) { this.resetAttitude(); this.resetStats(); }
          }
        }
        const sgn = this.axes.sign;
        const w = toCar(R, gyroDevice(d[0] * sgn, d[1] * sgn, d[2] * sgn, this.axes.mapping));
        p = w[0] * sg.roll; q = w[1] * sg.pitch; r = w[2];
        // 支架共振偵測（行駛中才算；用上一步的行駛判斷）
        if (this.mount.add(fz, d, this.lastMoving) && this.notchAuto && this.liveNotch) {
          const m = this.mount.result();
          // 第一次偵測到、或共振頻率移動超過 1 Hz：換濾波器，之前混了共振的路感統計清掉重來
          if (m.detected && (this.notchHz == null || Math.abs(m.peakHz - this.notchHz) > 1)) {
            this.setNotch(m.peakHz);
            this.ride = emptyRide();
            this.rideBands = SPEED_BANDS.map(emptyRide);
          }
        }
      }

      // 姿態：陀螺儀積分；車身回到「無加減速、無側向 G」時把參考點拉回，消除漂移
      this.rollInt += p * dt;
      this.pitchInt += q * dt;
      const fxF = this.lpFx.step(fx), fyF = this.lpFy.step(fy);
      const neutral = Math.abs(fxF) < GATE.neutral * G && Math.abs(fyF) < GATE.neutral * G;

      // 停車：GPS 時速接近 0 而且沒有加減速，持續 0.5 秒，傾角直接拉回 0。
      // GPS 約一秒才更新一次，起步的頭一秒還會是 0，所以一定要同時看 G 值。
      const kmhNow = speed != null && isFinite(speed) && speed >= 0 ? speed * 3.6 : null;
      this.still = kmhNow != null && kmhNow < STILL_KMH && neutral ? this.still + dt : 0;
      const stopped = this.still > 0.5;
      const k = stopped ? Math.min(1, dt / 0.2) : neutral ? Math.min(1, dt / 0.5) : Math.min(1, dt / 30);
      this.refRoll += (this.rollInt - this.refRoll) * k;
      this.refPitch += (this.pitchInt - this.refPitch) * k;
      this.roll = this.rollInt - this.refRoll;
      this.pitch = this.pitchInt - this.refPitch;
      if (Math.abs(this.roll) > MAX_BODY_DEG / DEG || Math.abs(this.pitch) > MAX_BODY_DEG / DEG) {
        this.anomalies++;
        this.refRoll = this.rollInt; this.refPitch = this.pitchInt;
        this.roll = 0; this.pitch = 0;
      }

      // 車身傾斜會讓重力分量混進縱/橫向 G，用姿態扣掉
      const axTrue = fx + G * Math.sin(this.pitch);
      const ayTrue = fy - G * Math.sin(this.roll);
      this.axF = this.lpAx.step(axTrue);
      this.ayF = this.lpAy.step(ayTrue);
      const axg = this.axF / G, ayg = this.ayF / G;
      const pitchDeg = this.pitch * DEG, rollDeg = this.roll * DEG;

      if (hasGyro && !stopped) {
        if (Math.abs(axg) >= GATE.longMin && Math.abs(ayg) < GATE.longCrossMax) {
          if (axg < 0) this.grad.dive.add(-axg, pitchDeg);
          else this.grad.squat.add(axg, -pitchDeg);
        }
        // 側傾只取低速彎道：快速道路的彎道路面有超高（往彎內斜），車子跟著路面往內傾，
        // 實車在 75–80 km/h 的彎道量到「往彎內傾」，會把側傾 deg/g 算反
        const flatTurn = kmhNow == null || kmhNow <= ROLL_MAX_KMH;
        if (flatTurn && Math.abs(ayg) >= GATE.latMin && Math.abs(axg) < GATE.latCrossMax) {
          if (ayg > 0) this.grad.rollL.add(ayg, rollDeg);
          else this.grad.rollR.add(-ayg, -rollDeg);
        }
      }

      // 四輪低頻垂直加速度：剛體投影 a_z + ṗ·dy − q̇·dx
      // 後向差分落在兩個取樣中間，垂直加速度也取前後平均對齊這半個取樣
      const pF = this.lpP.step(p), qF = this.lpQ.step(q), zF = this.lpZ.step(fz);
      const dp = (pF - this.pPrev) / dt, dq = (qF - this.qPrev) / dt;
      const zMid = (zF + this.zPrev) / 2;
      this.pPrev = pF; this.qPrev = qF; this.zPrev = zF;
      const hi = this.hiBand.step(this.notch ? this.notch.step(fz) : fz);
      const warm = this.count > this.fs * 2;
      let gateSum = 0;
      const vals = {};
      for (const c of CORNERS) {
        const [dx, dy] = this.offsets[c];
        const lo = this.bands[c].step(zMid + dp * dy - dq * dx);
        vals[c] = [lo, hi];
        gateSum += lo * lo + hi * hi;
      }
      this.gateMs += (gateSum / 4 - this.gateMs) * Math.min(1, dt / 1);
      const moving = warm && Math.sqrt(this.gateMs) > this.s.rideGate;
      this.lastMoving = moving;
      const kw = Math.min(1, dt / 4);
      const kmh = speed != null && isFinite(speed) && speed >= 0 ? speed * 3.6 : null;
      if (kmh != null) this.speedMax = Math.max(this.speedMax || 0, kmh);
      const band = speedBand(kmh);
      for (const c of CORNERS) {
        if (!moving) continue;
        const [lo, hi] = vals[c];
        const st = this.ride[c];
        st.lo2 += lo * lo; st.hi2 += hi * hi; st.n++;
        st.wLo2 += (lo * lo - st.wLo2) * kw;
        st.wHi2 += (hi * hi - st.wHi2) * kw;
        if (band >= 0) {
          const sb = this.rideBands[band][c];
          sb.lo2 += lo * lo; sb.hi2 += hi * hi; sb.n++;
        }
      }

      return {
        t, axg, ayg, pitchDeg, rollDeg,
        yawDeg: r * DEG,
        speedKmh: kmh,
        moving,
        stopped,
        hasGyro,
        axes: this.axes,
      };
    }

    rideRatio(st) {
      return st.n >= this.minN && st.lo2 > 0 ? Math.sqrt(st.hi2 / st.lo2) : null;
    }

    metrics() {
      const ride = {};
      for (const c of CORNERS) {
        const st = this.ride[c];
        ride[c] = {
          lo: st.n ? Math.sqrt(st.lo2 / st.n) : null,
          hi: st.n ? Math.sqrt(st.hi2 / st.n) : null,
          ratio: this.rideRatio(st),
          live: st.wLo2 > 0 ? Math.sqrt(st.wHi2 / st.wLo2) : null,
          seconds: st.n / this.fs,
        };
      }
      const rideBands = SPEED_BANDS.map((b, i) => {
        const corners = {};
        for (const c of CORNERS) {
          const st = this.rideBands[i][c];
          corners[c] = { ratio: this.rideRatio(st), seconds: st.n / this.fs };
        }
        return { label: b.label, from: b.from, to: b.to, corners };
      });
      const g = this.grad;
      return {
        dive: g.dive.value(this.gradMinN),
        squat: g.squat.value(this.gradMinN),
        rollL: g.rollL.value(this.gradMinN),
        rollR: g.rollR.value(this.gradMinN),
        seconds: {
          dive: g.dive.n / this.fs, squat: g.squat.n / this.fs,
          rollL: g.rollL.n / this.fs, rollR: g.rollR.n / this.fs,
        },
        r2: { dive: g.dive.r2(), squat: g.squat.r2(), rollL: g.rollL.r2(), rollR: g.rollR.r2() },
        // 用到的最大 G 值：太小（溫和駕駛）時角度跟路面起伏分不開
        gMax: { dive: g.dive.xMax, squat: g.squat.xMax, rollL: g.rollL.xMax, rollR: g.rollR.xMax },
        ride,
        rideBands,
        speedMax: this.speedMax,
        duration: this.duration,
        axes: this.calib.hasGyro ? this.axes : null,
        anomalies: this.anomalies,
        mount: this.calib.hasGyro ? { ...this.mount.result(), notchHz: this.notchHz } : null,
      };
    }
  }

  // 路感比與基準比較：兩邊都有 GPS 時，只比同一時速段，再依這次各段的秒數加權；
  // 沒有共同時速段時退回整體比值（matched = false）。回傳「變硬多少 %」。
  function compareRide(cur, base, corner) {
    if (!cur || !base) return null;
    if (cur.rideBands && base.rideBands) {
      let wSum = 0, pSum = 0;
      cur.rideBands.forEach((b, i) => {
        const a = b.corners[corner], z = base.rideBands[i] && base.rideBands[i].corners[corner];
        if (!a || !z || a.ratio == null || z.ratio == null || z.ratio === 0) return;
        wSum += a.seconds;
        pSum += a.seconds * (a.ratio / z.ratio - 1) * 100;
      });
      if (wSum > 0) return { pct: pSum / wSum, matched: true };
    }
    const a = cur.ride && cur.ride[corner], z = base.ride && base.ride[corner];
    const pct = vsBaseline(a && a.ratio, z && z.ratio, false);
    return pct == null ? null : { pct, matched: false };
  }

  // 依「越小越硬」或「越大越硬」換成 0(軟)…1(硬)
  function hardness(value, softAt, hardAt) {
    if (value == null || !isFinite(value) || softAt === hardAt) return null;
    const s = (value - softAt) / (hardAt - softAt);
    return Math.max(0, Math.min(1, s));
  }

  // 與基準比較：回傳「變硬多少 %」。lowerIsHarder = true 表示數值越小越硬（deg/g）
  function vsBaseline(value, base, lowerIsHarder) {
    if (value == null || base == null || base === 0) return null;
    const ratio = lowerIsHarder ? base / value : value / base;
    return (ratio - 1) * 100;
  }

  // 陀螺儀軸對應檢查：正確的對應下，偏航角速度與側向 G 應強烈正相關（a_y = v·r）
  function gyroCheck(samples, calib, fs) {
    const out = {};
    for (const mapping of ['spec', 'alt']) {
      const lpR = new Biquad('lp', 1, fs), lpA = new Biquad('lp', 1, fs);
      let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let i = 0; i + STRIDE <= samples.length; i += STRIDE) {
        const f = toCar(calib.R, [samples[i + 1], samples[i + 2], samples[i + 3]]);
        const w = toCar(calib.R, gyroDevice(samples[i + 4] - calib.gyroBias[0],
          samples[i + 5] - calib.gyroBias[1], samples[i + 6] - calib.gyroBias[2], mapping));
        const r = lpR.step(w[2]);
        const a = lpA.step(f[1]);
        if (i < STRIDE * fs * 2 || Math.abs(a) < 0.08 * G) continue;
        n++; sx += r; sy += a; sxx += r * r; syy += a * a; sxy += r * a;
      }
      const cov = sxy - sx * sy / n, vx = sxx - sx * sx / n, vy = syy - sy * sy / n;
      out[mapping] = n > fs * 2 && vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
    }
    return out;
  }

  // 跑完整段錄製，回傳最終統計與每點的時間序列（給回放圖表）
  // gps：錄製的時速軌跡（GPS_STRIDE 一筆），沒有就給 null
  // 回放時整段資料都看得到，先掃一次：找出支架共振頻率與陀螺儀軸序，
  // 第二輪從頭就用對的（即時量測只能邊走邊判斷，判斷之前的資料會被清掉）
  function prescan(samples, calib, settings, fs, gps) {
    if (!calib.hasGyro) return { notchHz: null, gyroAxesHint: null };
    const proc = new Processor(calib, { ...settings, avoidResonance: false, notchHz: null }, fs);
    const speeds = new SpeedTrack(gps);
    for (let o = 0; o + STRIDE <= samples.length; o += STRIDE) {
      proc.step(samples[o], samples[o + 1], samples[o + 2], samples[o + 3],
        samples[o + 4], samples[o + 5], samples[o + 6], speeds.at(samples[o]));
    }
    const m = proc.mount.result();
    return {
      notchHz: settings.avoidResonance !== false && m.detected ? m.peakHz : null,
      gyroAxesHint: proc.axesAuto && proc.axes.decided ? proc.axes.mapping : null,
    };
  }

  function analyzeRecording(samples, calib, settings, fs, gps) {
    if (settings.notchHz === undefined) {
      const pre = prescan(samples, calib, settings, fs, gps);
      settings = { ...settings, notchHz: pre.notchHz, gyroAxesHint: pre.gyroAxesHint || settings.gyroAxesHint };
    }
    const proc = new Processor(calib, settings, fs);
    const speeds = new SpeedTrack(gps);
    const n = Math.floor(samples.length / STRIDE);
    const series = {
      t: new Float32Array(n), axg: new Float32Array(n), ayg: new Float32Array(n),
      pitch: new Float32Array(n), roll: new Float32Array(n), speed: new Float32Array(n),
    };
    for (let i = 0; i < n; i++) {
      const o = i * STRIDE;
      const st = proc.step(samples[o], samples[o + 1], samples[o + 2], samples[o + 3],
        samples[o + 4], samples[o + 5], samples[o + 6], speeds.at(samples[o]));
      series.t[i] = samples[o];
      series.axg[i] = st.axg; series.ayg[i] = st.ayg;
      series.pitch[i] = st.pitchDeg; series.roll[i] = st.rollDeg;
      series.speed[i] = st.speedKmh == null ? NaN : st.speedKmh;
    }
    return { metrics: proc.metrics(), series, notchHz: settings.notchHz, gyroAxesHint: settings.gyroAxesHint || null };
  }

  function estimateFs(times) {
    if (times.length < 3) return 60;
    const d = [];
    for (let i = 1; i < times.length; i++) {
      const v = times[i] - times[i - 1];
      if (v > 0) d.push(v);
    }
    d.sort((a, b) => a - b);
    const med = d[Math.floor(d.length / 2)] || 16.7;
    return Math.max(10, Math.min(500, 1000 / med));
  }

  // 校正第一步：靜止取樣 → 重力方向、陀螺儀零點、取樣率
  function staticCalibration(samples) {
    const n = Math.floor(samples.length / STRIDE);
    if (n < 20) throw new Error('樣本太少，請再試一次');
    const sum = [0, 0, 0], bias = [0, 0, 0], times = [];
    let gyroSeen = false;
    for (let i = 0; i < n; i++) {
      const o = i * STRIDE;
      times.push(samples[o]);
      for (let k = 0; k < 3; k++) { sum[k] += samples[o + 1 + k]; bias[k] += samples[o + 4 + k]; }
      if (samples[o + 4] || samples[o + 5] || samples[o + 6]) gyroSeen = true;
    }
    const gravity = scale(sum, 1 / n);
    const gMag = norm(gravity);
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const o = i * STRIDE;
      const m = norm([samples[o + 1], samples[o + 2], samples[o + 3]]);
      varSum += (m - gMag) * (m - gMag);
    }
    const std = Math.sqrt(varSum / n);
    if (gMag < 7 || gMag > 12.5) throw new Error('重力讀值異常（' + gMag.toFixed(2) + ' m/s²）');
    return {
      gravity, gMag, std,
      gyroBias: scale(bias, 1 / n),
      hasGyro: gyroSeen,
      fs: estimateFs(times),
    };
  }

  // 校正第二步（自動）：從靜止起步直線加速，第一段持續的水平加速度方向就是前方
  class ForwardDetector {
    constructor(gravity, fs) {
      this.g = gravity;
      this.up = unit(gravity);
      this.fs = fs;
      this.lp = [new Biquad('lp', 2, fs), new Biquad('lp', 2, fs), new Biquad('lp', 2, fs)];
      this.sum = [0, 0, 0];
      this.n = 0;
      this.need = Math.round(fs * 1.0);
    }
    add(ax, ay, az) {
      const raw = sub([ax, ay, az], this.g);
      const lin = [this.lp[0].step(raw[0]), this.lp[1].step(raw[1]), this.lp[2].step(raw[2])];
      const h = sub(lin, scale(this.up, dot(lin, this.up)));
      const hn = norm(h);
      if (hn < 0.8) return false;
      if (this.n > 5 && dot(unit(this.sum), scale(h, 1 / hn)) < 0.8) return false;
      this.sum = [this.sum[0] + h[0], this.sum[1] + h[1], this.sum[2] + h[2]];
      this.n++;
      return this.n >= this.need;
    }
    progress() { return Math.min(1, this.n / this.need); }
    forward() { return unit(this.sum); }
  }

  return {
    G, STRIDE, GATE, CORNERS, FORWARD_PRESETS, RIDE_LO, RIDE_HI,
    SPEED_BANDS, GPS_STALE_MS, GPS_STRIDE, MAX_BODY_DEG, STILL_KMH, ROLL_MAX_KMH, PROJ_HZ, MIN_R2, MOUNT_MIN_RATIO,
    MOUNT_BAND, MOUNT_MIN_SEGS, MOUNT_MIN_PROM, NOTCH_WIDTH, MountMeter, prescan,
    buildFrame, toCar, gyroDevice, cornerOffsets,
    Biquad, Processor, ForwardDetector, SpeedTrack,
    hardness, vsBaseline, compareRide, speedBand,
    gyroCheck, analyzeRecording, staticCalibration, estimateFs,
  };
});
