'use strict';

/**
 * RsiCalculator (v3.17.17)
 * ========================
 * 为 dump-sniper 量身定制的抗噪音 RSI 计算器。
 *
 * 为什么不直接用通用 RSI?
 *   1. Solana memecoin 1 秒内可能 10+ 笔交易,价格剧烈波动,单点采样污染 RSI
 *   2. 没成交的秒为 null,普通 RSI 库不知道怎么处理
 *   3. 池子小(< 50 SOL)时单笔 0.5 SOL 买入推价 +1%,RSI 完全失真
 *   4. 反弹起点 RSI 还在 20-30,等它到 50 反弹已经走完一半 — 关键看「上拐」而非「低位」
 *
 * 解决方案 4 件套:
 *   A) Volume-weighted aggregation: 1 秒内所有交易按 SOL volume 加权平均
 *   B) Forward fill: 没成交的秒沿用上一秒价格(不是 null)
 *   C) Wilder's smoothing: 用 α=1/period 平均涨跌幅,而非简单 SMA
 *   D) 多时间尺度: 同时维护 1s + 5s 两套 RSI,联合判断
 *
 * 使用:
 *   const rsi = new RsiCalculator();
 *   priceTracker.on('update', ({mint, price}) => rsi.feedTick(mint, price));
 *   dumpDetector.on('sellAnalyzed', (s) => rsi.feedTrade(s.mint, s.priceAfter, s.sellSol, 'sell'));
 *
 *   // 在 SignalEngine 里查询:
 *   const r = rsi.snapshot(mint);
 *   // r = {
 *   //   rsi1s: 35.2, rsi5s: 42.1,
 *   //   rsi1sSlope: +8.5,   // 上拐:正数表示 RSI 在涨
 *   //   poolHealthy: true,   // 池子 ≥ 50 SOL,RSI 可信
 *   //   bucketCount: 14,     // 有效 1s 样本数
 *   // }
 *
 * 推荐用法 — 不是「RSI < 30 就买」:
 *   if (r.poolHealthy && r.rsi1sSlope < -3) return reject;  // RSI 还在跌不买
 *   if (r.rsi5s > 75) return reject;                          // 5s 已经超买不追
 *   // 其他情况让砸盘信号直接通过
 */

class RsiCalculator {
  /**
   * @param {object} opts
   * @param {number} [opts.period1=14]  1s 桶 RSI period(14 秒数据)
   * @param {number} [opts.period5=7]   5s 桶 RSI period(35 秒数据,更早可用)
   * @param {number} [opts.bucketMs1=1000]
   * @param {number} [opts.bucketMs5=5000]
   * @param {number} [opts.maxBuckets=120]  最多保留 120 桶
   */
  constructor({ period1 = 14, period5 = 7, bucketMs1 = 1000, bucketMs5 = 5000, maxBuckets = 120 } = {}) {
    this.period1 = period1;
    this.period5 = period5;
    // 向后兼容:旧代码用 this.period
    this.period = period1;
    this.bucketMs1 = bucketMs1;
    this.bucketMs5 = bucketMs5;
    this.maxBuckets = maxBuckets;

    // mint → { buckets1s: [...], buckets5s: [...], lastPrice }
    this.state = new Map();
  }

  /**
   * 价格 tick (来自 PriceTracker.update 或 DumpDetector.priceTick)
   * 不带 volume 信息,只用来 forward-fill 空桶
   */
  feedTick(mint, price, ts = Date.now()) {
    if (!Number.isFinite(price) || price <= 0) return;
    const s = this._stateOf(mint);
    s.lastPrice = price;
    this._touchBucket(s.buckets1s, price, 0, ts, this.bucketMs1);
    this._touchBucket(s.buckets5s, price, 0, ts, this.bucketMs5);
    this._trim(s);
  }

  /**
   * 一笔实际交易 (来自 DumpDetector.sellAnalyzed 或 BUY 解析)
   * @param {string} side 'buy' | 'sell'
   * @param {number} solVolume 这笔交易的 SOL 体积 — 作为加权权重
   * @param {number} poolQuoteSol 池子当前 SOL 余额 — 用于判断 poolHealthy
   */
  feedTrade(mint, price, solVolume, side, ts = Date.now(), poolQuoteSol = null) {
    if (!Number.isFinite(price) || price <= 0) return;
    if (!Number.isFinite(solVolume) || solVolume <= 0) solVolume = 0.001; // 给最低权重避免被 forward-fill 覆盖
    const s = this._stateOf(mint);
    s.lastPrice = price;
    if (poolQuoteSol !== null && Number.isFinite(poolQuoteSol)) {
      s.lastPoolQuoteSol = poolQuoteSol;
    }
    this._touchBucket(s.buckets1s, price, solVolume, ts, this.bucketMs1);
    this._touchBucket(s.buckets5s, price, solVolume, ts, this.bucketMs5);
    this._trim(s);
  }

  _stateOf(mint) {
    let s = this.state.get(mint);
    if (!s) {
      s = {
        buckets1s: [],
        buckets5s: [],
        lastPrice: null,
        lastPoolQuoteSol: null,
      };
      this.state.set(mint, s);
    }
    return s;
  }

  /**
   * 桶聚合: 当前 tick 落到哪个桶 (按 bucketMs 对齐), 用 volume 加权累加
   * 如果跳过了若干桶, forward-fill 用上一笔价 (volume=0 表示 "占位")
   */
  _touchBucket(buckets, price, solVolume, ts, bucketMs) {
    const idx = Math.floor(ts / bucketMs);
    if (buckets.length === 0) {
      buckets.push({ idx, sumPriceVolume: price * (solVolume || 1), sumVolume: solVolume || 1, lastPrice: price });
      return;
    }
    const last = buckets[buckets.length - 1];
    if (idx === last.idx) {
      // 同桶累加
      last.sumPriceVolume += price * (solVolume || 0);
      last.sumVolume += solVolume || 0;
      last.lastPrice = price;
      return;
    }
    if (idx < last.idx) return; // 时间回退,忽略

    // forward fill 中间空桶
    let fillPrice = last.sumVolume > 0 ? last.sumPriceVolume / last.sumVolume : last.lastPrice;
    for (let i = last.idx + 1; i < idx; i++) {
      buckets.push({ idx: i, sumPriceVolume: 0, sumVolume: 0, lastPrice: fillPrice });
    }
    // 新桶
    buckets.push({
      idx,
      sumPriceVolume: price * (solVolume || 1),
      sumVolume: solVolume || 1,
      lastPrice: price,
    });
  }

  _trim(s) {
    if (s.buckets1s.length > this.maxBuckets) {
      s.buckets1s.splice(0, s.buckets1s.length - this.maxBuckets);
    }
    if (s.buckets5s.length > this.maxBuckets) {
      s.buckets5s.splice(0, s.buckets5s.length - this.maxBuckets);
    }
  }

  /**
   * 把桶序列转成价格序列 (vw 平均或 forward-fill)
   */
  _bucketsToPrices(buckets) {
    const prices = [];
    let lastVW = null;
    for (const b of buckets) {
      let p;
      if (b.sumVolume > 0) {
        p = b.sumPriceVolume / b.sumVolume; // volume-weighted price
        lastVW = p;
      } else {
        p = lastVW != null ? lastVW : b.lastPrice; // forward-fill
      }
      prices.push(p);
    }
    return prices;
  }

  /**
   * Wilder's RSI: 用 EMA 平均涨跌幅
   * @param {number[]} prices
   * @param {number} period 默认 this.period(向后兼容)
   */
  _wildersRsi(prices, period = this.period) {
    const n = prices.length;
    if (n < period + 1) return null;

    // 初始化: 前 period 笔的简单平均
    let gain = 0, loss = 0;
    for (let i = 1; i <= period; i++) {
      const d = prices[i] - prices[i - 1];
      if (d > 0) gain += d;
      else loss -= d;
    }
    let avgGain = gain / period;
    let avgLoss = loss / period;

    // 后续用 Wilder's smoothing
    for (let i = period + 1; i < n; i++) {
      const d = prices[i] - prices[i - 1];
      const up = d > 0 ? d : 0;
      const dn = d < 0 ? -d : 0;
      avgGain = (avgGain * (period - 1) + up) / period;
      avgLoss = (avgLoss * (period - 1) + dn) / period;
    }

    if (avgLoss === 0) {
      if (avgGain === 0) return 50;
      return 100;
    }
    const rs = avgGain / avgLoss;
    return 100 - 100 / (1 + rs);
  }

  /**
   * 当前 RSI snapshot (供 SignalEngine 查询)
   * @returns {object|null} null 表示数据还不够
   */
  snapshot(mint, poolHealthyMinSol = 50) {
    const s = this.state.get(mint);
    if (!s) return null;
    const prices1s = this._bucketsToPrices(s.buckets1s);
    const prices5s = this._bucketsToPrices(s.buckets5s);
    const rsi1s = this._wildersRsi(prices1s, this.period1);
    const rsi5s = this._wildersRsi(prices5s, this.period5);
    if (rsi1s == null && rsi5s == null) return null;

    // RSI 上拐: 当前 RSI vs 3 秒前 RSI 的差(正数 = RSI 在涨 = 反弹起点)
    let rsi1sSlope = null;
    if (prices1s.length >= this.period1 + 4) {
      const olderRsi = this._wildersRsi(prices1s.slice(0, prices1s.length - 3), this.period1);
      if (olderRsi != null && rsi1s != null) {
        rsi1sSlope = rsi1s - olderRsi;
      }
    }

    return {
      rsi1s,
      rsi5s,
      rsi1sSlope,
      bucketCount1s: s.buckets1s.length,
      bucketCount5s: s.buckets5s.length,
      lastPrice: s.lastPrice,
      lastPoolQuoteSol: s.lastPoolQuoteSol,
      poolHealthy: s.lastPoolQuoteSol == null
        ? false  // 没数据 → 不信 RSI
        : s.lastPoolQuoteSol >= poolHealthyMinSol,
    };
  }

  /**
   * 清理某个 mint 的状态 (代币被移除时调用)
   */
  reset(mint) {
    this.state.delete(mint);
  }

  /**
   * 全局清理:删除超过 5 分钟没新数据的 mint
   */
  cleanup(staleMs = 5 * 60 * 1000) {
    const cutoffIdx1s = Math.floor((Date.now() - staleMs) / this.bucketMs1);
    for (const [mint, s] of this.state) {
      const lastBucket = s.buckets1s[s.buckets1s.length - 1];
      if (!lastBucket || lastBucket.idx < cutoffIdx1s) {
        this.state.delete(mint);
      }
    }
  }
}

module.exports = RsiCalculator;
