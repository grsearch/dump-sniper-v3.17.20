'use strict';

/**
 * TickStream (v3.17: 多 region 订阅)
 * ===================================
 * 同时订阅多个 Helius LaserStream gRPC region（例如 FRA + AMS + EWR），
 * 谁先收到砸单 tx 就触发下游 — 用 signature LRU 去重。
 *
 * 为什么多 region：
 *   实测 LaserStream 推送延迟 116ms ~ 1528ms（13x 差异），其中 1.2~1.8s 的尾延迟主要来自
 *   "砸单方 tx 发到了离你订阅 region 远的 leader" → shred 传播 + Helius 节点接收都要时间。
 *   多 region 订阅取最快到达的那一份，能把那部分尾延迟压平。
 *
 * 关键设计：
 *   - 每个 region 独立一个 Client/stream，各自重连，互不影响
 *   - 监控列表变化时重建**所有** stream（保持简单，频次不高 — 一般添 token 是稀疏事件）
 *   - LRU signature 去重：最多 2000 项，5 分钟 TTL（覆盖最慢 region 的延迟范围）
 *   - 向后兼容：env 只配单一 endpoint 时退化成单 region 行为
 *
 * v1.1 历史修复保留：
 *   - 监控列表为空时不订阅（避免误订全网 Pump 流量）
 *   - accountInclude=[mints] + accountRequired=[PUMP_AMM_PROGRAM]
 *   - 监控列表变化时重建 stream
 *   - 自动重连 + 指数退避
 */

const Client = require('@triton-one/yellowstone-grpc').default;
const yellowstoneGrpc = require('@triton-one/yellowstone-grpc');
const { CommitmentLevel } = yellowstoneGrpc;
// v3.17.12: ShredStream UDP 数据源
let ShredListener;
try {
  ShredListener = require('shredstream').ShredListener;
} catch (_) {
  ShredListener = null; // SDK not installed → ShredStream disabled
}
// v3.17.6: @triton-one/yellowstone-grpc v1.4+ 要求 stream.write 收到 protobuf message
// 实例，而不是 plain JS object。新 napi-rs 路径下 plain object 会被静默拒收
// （TCP 连接 OK、subscribe 调用不报错、stream.write 不报错，但 server 端拒绝
//  序列化 → 永远收不到 data → "NEVER_BEAT" 告警）。
// SubscribeRequest.create() / SubscribeRequestFilterTransactions.create() 能把
// plain object 转成正确的 protobuf message。我们 defensive 导入：
//   - 优先用 .create()（新版 SDK）
//   - fallback 到 plain object（老版 SDK 兼容）
const SubscribeRequest = yellowstoneGrpc.SubscribeRequest || null;
const SubscribeRequestFilterTransactions =
  yellowstoneGrpc.SubscribeRequestFilterTransactions || null;
const EventEmitter = require('events');
const bs58Lib = require('bs58');
const bs58 = bs58Lib.default || bs58Lib;
const { config } = require('../config');
const { getMonitor } = require('../monitor/HealthMonitor');

const PUMP_AMM_PROGRAM_ID = config.programs.pumpAmm; // string

const monitor = getMonitor();
monitor.registerModule('TickStream', { staleMs: 90_000, label: 'LaserStream gRPC' });

// LRU + TTL signature 去重
// - 容量 2000：每秒砸盘信号数通常 < 10/s，5 分钟 = 300s → 最多 3000 项，2000 已经够
// - TTL 5 分钟：覆盖最慢 region 的尾延迟（实测 < 2s）+ 余量
const DEDUP_TTL_MS = 5 * 60_000;
const DEDUP_MAX = 2000;

class SignatureDedup {
  constructor() {
    this.map = new Map(); // signature → expireAt
  }
  /** 第一次见返回 true（应处理），重复返回 false（应丢弃） */
  shouldProcess(sig) {
    if (!sig) return true; // 没 signature 时不去重（保守）
    const now = Date.now();
    const existing = this.map.get(sig);
    if (existing && existing > now) {
      return false; // 重复
    }
    this.map.set(sig, now + DEDUP_TTL_MS);
    if (this.map.size > DEDUP_MAX) {
      this._evict(now);
    }
    return true;
  }
  _evict(now) {
    // 先清过期
    for (const [k, exp] of this.map) {
      if (exp <= now) this.map.delete(k);
      if (this.map.size <= DEDUP_MAX * 0.9) return;
    }
    // 还超容量 → 删最早写入的（Map 按插入顺序）
    while (this.map.size > DEDUP_MAX * 0.9) {
      const firstKey = this.map.keys().next().value;
      if (firstKey === undefined) break;
      this.map.delete(firstKey);
    }
  }
  size() {
    return this.map.size;
  }
}

/**
 * 单个 region 的连接实例。
 * 内部管理重连、订阅、生命周期。tx 来了上抛给 TickStream 由 dedup 统一过滤。
 */
class RegionStream {
  constructor({ endpoint, token, label, onTx, onConnected }) {
    this.endpoint = endpoint;
    this.token = token;
    this.label = label;
    this.onTx = onTx;
    this.onConnected = onConnected;

    this.client = null;
    this.stream = null;
    this.connected = false;
    this.reconnectAttempts = 0;
    this.shouldRun = false;
    this._currentMints = [];
  }

  async start(mints) {
    this.shouldRun = true;
    this._currentMints = Array.from(mints);
    if (this._currentMints.length === 0) {
      console.log(`[TickStream:${this.label}] no mints to watch, idle`);
      return;
    }
    await this._connect();
  }

  async stop() {
    this.shouldRun = false;
    await this._closeStream();
  }

  async rebuild(mints) {
    this._currentMints = Array.from(mints);
    await this._closeStream();
    await new Promise((r) => setTimeout(r, 500));
    if (this.shouldRun && this._currentMints.length > 0) {
      await this._connect();
    }
  }

  async _closeStream() {
    console.log('[TickStream:undefined] _closeStream called, stream=false, client=false');
    if (this.stream) {
      try { this.stream.end(); } catch (_) { /* ignore */ }
      this.stream = null;
    }
    if (this.client) {
      try {
        // v5: try to close the underlying gRPC client
        if (typeof this.client._connectedGrpcClient === 'object' && this.client._connectedGrpcClient !== null) {
          const grpcClient = this.client._connectedGrpcClient;
          if (typeof grpcClient.close === 'function') grpcClient.close();
        }
      } catch (_) { /* ignore */ }
      this.client = null;
    }
    this.connected = false;
  }

  async _connect() {
    if (this._currentMints.length === 0) return;
    try {
      this.client = new Client(
        this.endpoint,
        this.token,
        { 'grpc.max_receive_message_length': 64 * 1024 * 1024 },
      );
      // v5 API: must call connect() before subscribe()
      if (typeof this.client.connect === 'function') {
        await this.client.connect();
      }
      console.log(`[TickStream:${this.label}] connect() done, calling subscribe()...`);
      this.stream = await this.client.subscribe();
      console.log(`[TickStream:${this.label}] subscribe() returned, setting up handlers...`);

      this.stream.on('data', (msg) => this._handleMessage(msg));
      this.stream.on('error', (err) => this._handleError(err));
      this.stream.on('end', () => this._handleEnd());
      this.stream.on('close', () => this._handleEnd());

      await this._sendSubscribeRequest();
      this.connected = true;
      this.reconnectAttempts = 0;
      monitor.inc(`TickStream.${this.label}.connectsTotal`, 1, 'TickStream');
      monitor.beat('TickStream', `${this.label}:connected:${this._currentMints.length}_mints`);
      console.log(
        `[TickStream:${this.label}] connected, watching ${this._currentMints.length} mints`,
      );
      if (this.onConnected) this.onConnected(this.label);
    } catch (err) {
      monitor.recordError('TickStream', err, { phase: 'connect', region: this.label });
      console.error(`[TickStream:${this.label}] connect failed: ${err.message}`);
      this._scheduleReconnect();
    }
  }

  async _sendSubscribeRequest() {
    const mints = this._currentMints;
    if (mints.length === 0) return;

    // v3.17.6 兼容修复：新版 SDK 要求 protobuf message 实例
    // 先建 filter，再建 request；如果 .create 可用就用，否则 fallback plain object
    const filterPlain = {
      vote: false,
      failed: false,
      accountInclude: mints,
      accountExclude: [],
      accountRequired: [PUMP_AMM_PROGRAM_ID],
    };
    const filter = SubscribeRequestFilterTransactions
      ? SubscribeRequestFilterTransactions.create(filterPlain)
      : filterPlain;

    const requestPlain = {
      transactions: { pumpAmmTrades: filter },
      slots: {},
      accounts: {},
      blocks: {},
      blocksMeta: {},
      entry: {},
      transactionsStatus: {},
      accountsDataSlice: [],
      commitment: CommitmentLevel.PROCESSED,
    };
    const request = SubscribeRequest
      ? SubscribeRequest.create(requestPlain)
      : requestPlain;

    return new Promise((resolve, reject) => {
      this.stream.write(request, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  _handleMessage(msg) {
    if (!msg.transaction) return;
    monitor.inc(`TickStream.${this.label}.txReceived`, 1, 'TickStream');
    monitor.beat('TickStream', `${this.label}:tx`);
    this.onTx(msg.transaction, this.label);
  }

  _handleError(err) {
    monitor.inc(`TickStream.${this.label}.streamErrors`, 1, 'TickStream');
    monitor.recordError('TickStream', err, { phase: 'stream', region: this.label });
    console.error(`[TickStream:${this.label}] stream error: ${err.message || err}`);
    this.connected = false;
    this._scheduleReconnect();
  }

  _handleEnd() {
    if (!this.shouldRun) return;
    monitor.inc(`TickStream.${this.label}.streamEnded`, 1, 'TickStream');
    console.warn(`[TickStream:${this.label}] stream ended`);
    this.connected = false;
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this.shouldRun || this._currentMints.length === 0) return;
    monitor.inc(`TickStream.${this.label}.reconnects`, 1, 'TickStream');
    const delay = Math.min(30_000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    console.log(
      `[TickStream:${this.label}] reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`,
    );
    setTimeout(() => {
      if (!this.shouldRun) return;
      this._connect();
    }, delay);
  }
}

/** 提取 tx signature（base58）—— 用于多 region 去重。 */
function extractSignature(txMessage) {
  try {
    // LaserStream gRPC: txMessage = {transaction: {signature, isVote, transaction, meta, index}, slot}
    // ShredStream: txMessage = {slot, transaction: {signatures: [Buffer]}}
    // 优先从 LaserStream 的 transaction.signature 取，然后 fallback 到 transaction.signatures[0]
    let sig = txMessage?.transaction?.signature;
    if (!sig) sig = txMessage?.transaction?.signatures?.[0];
    if (!sig) sig = txMessage?.signature; // 兜底
    if (!sig) return null;
    if (typeof sig === 'string') return sig;
    if (Buffer.isBuffer(sig)) return bs58.encode(sig);
    if (sig instanceof Uint8Array) return bs58.encode(Buffer.from(sig));
    // protobuf 对象兜底
    try {
      const buf = Buffer.from(sig);
      if (buf.length > 0) return bs58.encode(buf);
    } catch (_) {}
    return null;
  } catch (_) {
    return null;
  }
}

class TickStream extends EventEmitter {
  constructor() {
    super();
    this.watchedMints = new Set();
    this.shouldRun = false;
    // v3.17.7: 最新观察到的 slot（任何 region 都更新，dedup 去重不影响）
    //   用于 SignalEngine 判断"砸盘信号 vs 当前最新 slot"差距，过滤陈旧信号
    this._latestSlot = 0;

    this.regions = [];
    this.dedup = new SignatureDedup();
    this._sigFirstRegion = new Map(); // v3.17.12: sig → { region, ts }
    this._rebuildTimer = null;
    this._rebuildInProgress = false;
    this._rebuildQueued = false;

    // v3.17.13: SS 领先速度统计
    this._ssLeadSamples = []; // 最近 N 个样本 (ms, 正数=SS 快)
    this._ssLeadCounters = {
      ssFirstCount: 0,
      lsFirstCount: 0,
      ahFirstCount: 0,
      ssMatchedCount: 0,
      ssOrphanCount: 0,
    };
    this._ssLeadStatsTimer = null;

    // ---- Helius LaserStream regions ----
    const laserEndpoints = config.helius.laserstreamEndpoints || [];
    if (laserEndpoints.length === 0) {
      throw new Error(
        '[TickStream] no LaserStream endpoints configured. ' +
          'Set HELIUS_LASERSTREAM_ENDPOINTS (comma-separated) or HELIUS_LASERSTREAM_ENDPOINT.',
      );
    }
    laserEndpoints.forEach((ep, idx) => {
      const label = this._labelForEndpoint(ep, idx, 'LS');
      this.regions.push(
        new RegionStream({
          endpoint: ep,
          token: config.helius.laserstreamToken,
          label,
          onTx: (txMessage, region) => this._handleRegionTx(txMessage, region),
          onConnected: (region) => this.emit('regionConnected', region),
        }),
      );
    });

    // ---- AllenHark gRPC regions ----
    // AllenHark 也用 Yellowstone Geyser 协议，同 @triton-one/yellowstone-grpc 客户端
    // 作为额外数据源，IP 白名单制（无需 token 或用单独 token）
    const ahEndpoints = config.allenhark.grpcEndpoints || [];
    ahEndpoints.forEach((ep, idx) => {
      const label = this._labelForEndpoint(ep, idx, 'AH');
      this.regions.push(
        new RegionStream({
          endpoint: ep,
          token: config.allenhark.grpcToken || undefined,
          label,
          onTx: (txMessage, region) => this._handleRegionTx(txMessage, region),
          onConnected: (region) => this.emit('regionConnected', region),
        }),
      );
    });

    console.log(
      `[TickStream] initialized with ${this.regions.length} region(s): ` +
        this.regions.map((r) => r.label).join(', '),
    );

    // ---- v3.17.12: ShredStream UDP ----
    // ShredStream 推送的是已解码的完整交易，不经过 gRPC
    // 和 LaserStream 并行跑，谁先到用谁（同 signature dedup）
    this.shredStreamPort = parseInt(process.env.SHREDSTREAM_PORT || '0', 10);
    this._shredListener = null;
    this._shredStreamRunning = false;
    if (this.shredStreamPort > 0 && ShredListener) {
      console.log(`[TickStream:SS] ShredStream enabled on UDP port ${this.shredStreamPort}`);
    } else if (this.shredStreamPort > 0 && !ShredListener) {
      console.warn('[TickStream:SS] SHREDSTREAM_PORT set but shredstream SDK not installed');
    }

    // v3.17.17: 注入 tokenRegistry 用于 SS pre-warm 的 base_vault → mint 反查
    //   不在 constructor 参数里 (保持向后兼容);用 setTokenRegistry() 注入
    this._tokenRegistry = null;
  }

  /** v3.17.17: 注入 tokenRegistry,SS pre-warm 用它做 base_vault 反查 */
  setTokenRegistry(tokenRegistry) {
    this._tokenRegistry = tokenRegistry;
  }

  _labelForEndpoint(endpoint, idx, prefix = '') {
    const m = endpoint.match(/(?:^|[\.\/\:\-])(fra|ams|ewr|slc|tyo|sgp|lax|lon|pitt)\b/i);
    if (m) return (prefix ? prefix + '-' : '') + m[1].toUpperCase();
    try {
      const host = endpoint.replace(/^https?:\/\//, '').split(/[:/]/)[0];
      const first = host.split('.')[0];
      return (prefix ? prefix + '-' : '') + (first || `R${idx}`).toUpperCase().slice(0, 6);
    } catch (_) {
      return (prefix ? prefix + '-' : '') + `R${idx}`;
    }
  }

  async start(initialMints = []) {
    this.shouldRun = true;
    initialMints.forEach((m) => this.watchedMints.add(m));
    if (this.watchedMints.size === 0) {
      console.log('[TickStream] no tokens to watch yet, idle');
      return;
    }
    await Promise.all(this.regions.map((r) => r.start(this.watchedMints)));
    // v3.17.12: Start ShredStream
    this._startShredStream();
    // v3.17.13: 启动 SS lead stats 定时打印（每 60s）+ sigFirstRegion 清理
    this._ssLeadStatsTimer = setInterval(() => {
      this._cleanupSigFirstRegion();
      this._printSsLeadStats();
    }, 60_000);
  }

  async stop() {
    this.shouldRun = false;
    this._stopShredStream();
    if (this._ssLeadStatsTimer) {
      clearInterval(this._ssLeadStatsTimer);
      this._ssLeadStatsTimer = null;
    }
    await Promise.all(this.regions.map((r) => r.stop()));
  }

  async updateSubscription(mints) {
    this.watchedMints = new Set(mints);
    if (this._rebuildTimer) clearTimeout(this._rebuildTimer);
    this._rebuildTimer = setTimeout(() => {
      this._rebuildTimer = null;
      this._performRebuild().catch((err) => {
        monitor.recordError('TickStream', err, { phase: 'rebuild' });
        console.error(`[TickStream] rebuild failed: ${err.message}`);
      });
    }, 2000);
  }

  async _performRebuild() {
    if (this._rebuildInProgress) {
      this._rebuildQueued = true;
      return;
    }
    this._rebuildInProgress = true;
    try {
      do {
        this._rebuildQueued = false;
        const targetMints = new Set(this.watchedMints);
        console.log(
          `[TickStream] subscription change → rebuilding all ${this.regions.length} region(s) ` +
            `(${targetMints.size} mints)`,
        );
        await Promise.all(this.regions.map((r) => r.rebuild(targetMints)));
      } while (this._rebuildQueued);
    } finally {
      this._rebuildInProgress = false;
    }
  }

  /** 任一 region 收到 tx 时调用。signature 去重后才 emit 给下游。 */
  _handleRegionTx(txMessage, region) {
    const sig = extractSignature(txMessage);
    const isFirst = this.dedup.shouldProcess(sig);

    // v3.17.7: 跟踪最新 slot
    const slotRaw = txMessage?.slot;
    if (slotRaw != null) {
      const slot = typeof slotRaw === 'string' ? Number(slotRaw) : slotRaw;
      if (Number.isFinite(slot) && slot > this._latestSlot) {
        this._latestSlot = slot;
      }
    }

    if (!isFirst) {
      monitor.inc(`TickStream.${region}.dedup_dup`, 1, 'TickStream');
      monitor.inc('TickStream.dedupDups', 1, 'TickStream');
      // v3.17.13: dedup 命中,说明这个 sig 之前已经被另一个 region 看到了
      if (sig) {
        const firstInfo = this._sigFirstRegion.get(sig);
        if (firstInfo) {
          const leadMs = Date.now() - firstInfo.ts;
          this._recordRegionPair(firstInfo.region, region, leadMs);
          this._sigFirstRegion.delete(sig);
        }
      }
      return;
    }
    monitor.inc(`TickStream.${region}.dedup_first`, 1, 'TickStream');
    monitor.inc('TickStream.txReceived', 1, 'TickStream');
    monitor.beat('TickStream', `tx_first:${region}`);
    monitor.set('TickStream.dedupSize', this.dedup.size(), 'TickStream');
    monitor.set('TickStream.latestSlot', this._latestSlot, 'TickStream');
    if (sig) {
      this._sigFirstRegion.set(sig, { region, ts: Date.now() });
      if (region === 'SS') this._ssLeadCounters.ssFirstCount++;
      else if (region.startsWith('AH')) this._ssLeadCounters.ahFirstCount++;
      else this._ssLeadCounters.lsFirstCount++;
    } else {
      // sig is null — could not extract signature
    }
    this.emit('transaction', txMessage, { firstRegion: region });
  }

  /**
   * v3.17.13: 记录两个 region 之间的到达时间差
   */
  _recordRegionPair(firstRegion, secondRegion, leadMs) {
    let signedLead = null;
    if (firstRegion === 'SS' && !secondRegion.startsWith('AH') && secondRegion !== 'SS') {
      signedLead = leadMs;
      this._ssLeadCounters.ssMatchedCount++;
    } else if (secondRegion === 'SS' && !firstRegion.startsWith('AH') && firstRegion !== 'SS') {
      signedLead = -leadMs;
      this._ssLeadCounters.ssMatchedCount++;
    }
    if (signedLead !== null) {
      this._ssLeadSamples.push(signedLead);
      if (this._ssLeadSamples.length > 500) {
        this._ssLeadSamples.splice(0, this._ssLeadSamples.length - 500);
      }
      monitor.inc('TickStream.SS_LS_pairs', 1, 'TickStream');
    }
  }

  /**
   * v3.17.13: 清理过老的 _sigFirstRegion 条目
   */
  _cleanupSigFirstRegion() {
    const now = Date.now();
    const cutoff = now - 30_000;
    let orphanCount = 0;
    let ssOrphan = 0;
    for (const [sig, info] of this._sigFirstRegion) {
      if (info.ts < cutoff) {
        if (info.region === 'SS') ssOrphan++;
        this._sigFirstRegion.delete(sig);
        orphanCount++;
      }
    }
    if (ssOrphan > 0) this._ssLeadCounters.ssOrphanCount += ssOrphan;
    if (orphanCount > 0) {
      monitor.inc('TickStream.sigFirstRegion_cleaned', orphanCount, 'TickStream');
    }
  }

  /**
   * v3.17.13: 每 60 秒打印一次 SS lead 统计
   */
  _printSsLeadStats() {
    const samples = this._ssLeadSamples.slice();
    const c = this._ssLeadCounters;
    const totalFirst = c.ssFirstCount + c.lsFirstCount + c.ahFirstCount;

    if (samples.length === 0 && totalFirst === 0) {
      return;
    }

    const sorted = samples.slice().sort((a, b) => a - b);
    const n = sorted.length;
    const median = n > 0 ? sorted[Math.floor(n / 2)] : 0;
    const p95 = n > 0 ? sorted[Math.min(n - 1, Math.floor(n * 0.95))] : 0;
    const p05 = n > 0 ? sorted[Math.max(0, Math.floor(n * 0.05))] : 0;
    const mean = n > 0 ? Math.round(samples.reduce((s, v) => s + v, 0) / n) : 0;
    const ssWinCount = samples.filter((v) => v > 0).length;
    const lsWinCount = samples.filter((v) => v < 0).length;
    const ssWinPct = n > 0 ? Math.round((ssWinCount / n) * 100) : 0;

    monitor.set('TickStream.SS_lead_median_ms', median, 'TickStream');
    monitor.set('TickStream.SS_lead_p95_ms', p95, 'TickStream');
    monitor.set('TickStream.SS_lead_mean_ms', mean, 'TickStream');
    monitor.set('TickStream.SS_win_pct', ssWinPct, 'TickStream');
    monitor.set('TickStream.SS_samples', n, 'TickStream');
    monitor.set('TickStream.SS_first_count', c.ssFirstCount, 'TickStream');
    monitor.set('TickStream.LS_first_count', c.lsFirstCount, 'TickStream');
    monitor.set('TickStream.SS_orphan_count', c.ssOrphanCount, 'TickStream');

    console.log(
      `[TickStream:SS_STATS] over last hour (n=${n}): ` +
      `SS 领先 median=${median}ms p95=${p95}ms p05=${p05}ms mean=${mean}ms | ` +
      `SS 先到=${ssWinCount}/${n} (${ssWinPct}%) | ` +
      `LS 反而先到=${lsWinCount}/${n} | ` +
      `first 计数 SS=${c.ssFirstCount} LS=${c.lsFirstCount} AH=${c.ahFirstCount} | ` +
      `SS 孤儿(LS 漏掉)=${c.ssOrphanCount}`,
    );
  }

  // ─── v3.17.12: ShredStream UDP 数据源 ───────────────────────
  // ShredStream 推送原始交易（serialized VersionedTransaction），
  // 我们需要从中提取 Pump AMM 相关交易，构造和 LaserStream 兼容的 txMessage。
  // 关键：ShredStream 不做 gRPC 过滤，需要我们自己匹配 mint。

  _startShredStream() {
    if (this.shredStreamPort <= 0 || !ShredListener) return;
    if (this._shredStreamRunning) return;

    // v3.17.17: 检查 Linux UDP buffer 是否调够 (默认 256KB,SDK 推荐 25MB)
    // 不调够会在高负载下丢 shred — 实测「时不时漏 1 个 slot」就是这个症状
    this._checkUdpBuffer();

    try {
      this._shredListener = ShredListener.bind(this.shredStreamPort);
      this._shredStreamRunning = true;
      console.log(`[TickStream:SS] bound to UDP ${this.shredStreamPort}`);

      // 启动异步消费循环
      this._shredLoop().catch((err) => {
        if (this._shredStreamRunning) {
          console.error(`[TickStream:SS] loop error: ${err.message}`);
          monitor.recordError('TickStream', err, { phase: 'shredstream_loop' });
        }
      });
    } catch (err) {
      console.error(`[TickStream:SS] bind failed: ${err.message}`);
      monitor.recordError('TickStream', err, { phase: 'shredstream_bind' });
    }
  }

  /**
   * v3.17.17: 检查 Linux UDP rmem_max 是否调够
   * shredstream.com 文档要求 ≥ 25MB,否则在高 shred 流量下丢包
   */
  _checkUdpBuffer() {
    if (process.platform !== 'linux') return; // 只 Linux 有这个问题
    try {
      const fs = require('fs');
      const max = parseInt(fs.readFileSync('/proc/sys/net/core/rmem_max', 'utf8').trim(), 10);
      const REQUIRED = 26_214_400; // 25 MB
      if (max < REQUIRED) {
        console.warn(
          `[TickStream:SS] ⚠️  net.core.rmem_max=${max} (${(max/1024/1024).toFixed(1)} MB) < 25 MB. ` +
          `Will likely drop shreds under load. Fix:\n` +
          `    sudo sysctl -w net.core.rmem_max=26214400\n` +
          `    sudo sysctl -w net.core.rmem_default=26214400\n` +
          `    echo 'net.core.rmem_max=26214400' | sudo tee -a /etc/sysctl.conf\n` +
          `    echo 'net.core.rmem_default=26214400' | sudo tee -a /etc/sysctl.conf`,
        );
      } else {
        console.log(`[TickStream:SS] ✓ net.core.rmem_max=${(max/1024/1024).toFixed(1)} MB (≥ 25 MB required)`);
      }
    } catch (err) {
      // /proc 读取失败 (容器或非 Linux),跳过检查
    }
  }

  _stopShredStream() {
    this._shredStreamRunning = false;
    if (this._shredListener) {
      try {
        this._shredListener.close();
      } catch (_) {}
      this._shredListener = null;
    }
  }

  async _shredLoop() {
    const { VersionedTransaction, PublicKey } = require('@solana/web3.js');
    const PUMP_AMM = new Set([PUMP_AMM_PROGRAM_ID]);

    // v3.17.12: byte scan 预过滤 — 跳过 95%+ 无关交易，省掉昂贵的 deserialize
    const PUMP_AMM_BYTES = new PublicKey(PUMP_AMM_PROGRAM_ID).toBuffer();

    // v3.17.17: Pump AMM sell instruction discriminator (sha256("global:sell")[0..8])
    //   来源: https://deepwiki.com/pump-fun/pump-public-docs/4.2-program-instructions
    //   sell instruction data 布局:
    //     [0..8]   sell discriminator
    //     [8..16]  base_amount_in (u64 LE)   — 卖出的代币数量(base unit)
    //     [16..24] min_quote_amount_out (u64 LE) — 至少收回的 SOL(lamports)
    //   account index 7 = pool_base_token_account (= tokenRegistry 里的 pool_base_vault)
    //   我们用 account[7] 反查 mint(避免依赖 base_mint 在 account[3] 的索引)
    const SELL_DISC = Buffer.from([51, 230, 133, 164, 1, 127, 131, 173]);
    // 用 base_vault 反向查 mint(每次 watchedMints 变化时重建)
    let baseVaultToMint = this._rebuildBaseVaultMap();
    let lastVaultMapBuildTs = Date.now();

    for await (const batch of this._shredListener) {
      if (!this._shredStreamRunning) break;

      const slot = Number(batch.slot);
      if (Number.isFinite(slot) && slot > this._latestSlot) {
        this._latestSlot = slot;
      }

      if (!batch.transactions || batch.transactions.length === 0) continue;

      // 每 5s 重建一次 base_vault → mint 映射(应对新加代币)
      if (Date.now() - lastVaultMapBuildTs > 5000) {
        baseVaultToMint = this._rebuildBaseVaultMap();
        lastVaultMapBuildTs = Date.now();
      }

      let ssMatch = 0;
      for (const rawTx of batch.transactions) {
        try {
          // 快速 byte scan：检查 raw tx 是否包含 Pump AMM program ID
          const buf = Buffer.isBuffer(rawTx) ? rawTx : Buffer.from(rawTx);
          if (!buf.includes(PUMP_AMM_BYTES)) continue;

          const tx = VersionedTransaction.deserialize(new Uint8Array(rawTx));

          // v3.17.12: 快速 mint 过滤 — 跳过不涉及我们监控 mint 的交易
          // 只需检查 accountKeys 是否包含任何 watchedMint
          const accountKeys = tx.message.staticAccountKeys || [];
          let hasWatchedMint = false;
          for (const key of accountKeys) {
            if (this.watchedMints.has(key.toBase58())) {
              hasWatchedMint = true;
              break;
            }
          }
          if (!hasWatchedMint) continue;

          // 二次确认 Pump AMM（防误判）
          let hasPumpAmm = false;
          for (const key of accountKeys) {
            if (PUMP_AMM.has(key.toBase58())) {
              hasPumpAmm = true;
              break;
            }
          }
          if (!hasPumpAmm) continue;

          // 提取 signature
          const sigBytes = tx.signatures[0];
          const sig = sigBytes ? bs58.encode(Buffer.from(sigBytes)) : null;

          // ============================================================
          // v3.17.17: SS Pre-warm — 在 dedup 之前就扫 sell instruction
          // 即使这笔 tx 后来被 LaserStream 也推送(dedup_dup),pre-warm 已经
          // 提前 50-200ms 启动了 pool state RPC,Executor.buy 时 cache 就是 hot 的
          // ============================================================
          this._tryEmitPrewarm(tx, accountKeys, sig, slot, SELL_DISC, baseVaultToMint);

          const isFirst = this.dedup.shouldProcess(sig);

          if (!isFirst) {
            monitor.inc('TickStream.SS.dedup_dup', 1, 'TickStream');
            // v3.17.13: SS 后到,前面有别的 region 先到了。算 lead time
            if (sig) {
              const firstInfo = this._sigFirstRegion.get(sig);
              if (firstInfo) {
                const leadMs = Date.now() - firstInfo.ts;
                this._recordRegionPair(firstInfo.region, 'SS', leadMs);
                this._sigFirstRegion.delete(sig);
              }
            }
            continue;
          }

          ssMatch++;
          monitor.inc('TickStream.SS.dedup_first', 1, 'TickStream');
          this._ssLeadCounters.ssFirstCount++;

          // 构造和 LaserStream 兼容的 txMessage
          const signatureBuffers = tx.signatures.map((s) => Buffer.from(s));
          const accountKeyBuffers = accountKeys.map((k) => k.toBuffer());

          const txMessage = {
            slot,
            transaction: {
              signatures: signatureBuffers,
              message: {
                accountKeys: accountKeyBuffers,
                instructions: tx.message.compiledInstructions?.map((ix) => ({
                  programIdIndex: ix.programIdIndex,
                  accounts: Array.from(ix.accountKeyIndexes),
                  data: Buffer.from(ix.data),
                })) || [],
              },
            },
            meta: {
              err: null,
              logMessages: null,
            },
          };

          monitor.inc('TickStream.txReceived', 1, 'TickStream');
          monitor.beat('TickStream', 'tx_first:SS');
          monitor.set('TickStream.dedupSize', this.dedup.size(), 'TickStream');
          monitor.set('TickStream.latestSlot', this._latestSlot, 'TickStream');
          if (sig) this._sigFirstRegion.set(sig, { region: 'SS', ts: Date.now() });
          this.emit('transaction', txMessage, { firstRegion: 'SS' });
        } catch (_) {
          // deserialize 失败（shred 可能不完整），跳过
        }
      }

      if (ssMatch > 0) {
        monitor.inc('TickStream.SS.pumpTxs', ssMatch, 'TickStream');
      }
    }
  }

  // ─── v3.17.17: SS Pre-warm 支持 ─────────────────────────────────
  //
  // 用 SS 推过来的 raw tx 解析 sell instruction,在 LaserStream 把完整 meta
  // 推过来之前 50-200ms 启动 pool state cache 刷新。这样真正 BUY 触发时,
  // cache 已经是 hot 的,省 80-150ms RPC。
  //
  // 重要约束:
  //   - SS 不走 dedup (即使 LaserStream 也会推同一笔,我们要的就是先抢先 refresh)
  //   - SS 信号本身**不触发买入**,只 pre-warm。真正 BUY 决策仍走 LaserStream + meta
  //   - 解析失败/不是 sell 不 emit。误 emit 的代价是 1 次 RPC,可接受

  /**
   * 用 tokenRegistry 重建 pool_base_vault → mint 的映射
   * SS 收到 sell 指令时用 instruction account[7] (pool_base_token_account) 反查 mint
   */
  _rebuildBaseVaultMap() {
    const map = new Map();
    if (!this._tokenRegistry) return map;
    try {
      for (const t of this._tokenRegistry.listActive()) {
        if (t.pool_base_vault) {
          map.set(t.pool_base_vault, {
            mint: t.mint,
            symbol: t.symbol,
            poolAddress: t.pool_address,
            decimals: t.decimals || 6,
          });
        }
      }
    } catch (_) {}
    return map;
  }

  /**
   * 扫一笔 SS tx 找 Pump AMM sell instruction;若涉及监控 mint,emit prewarmSignal
   *
   * @param {VersionedTransaction} tx
   * @param {PublicKey[]} accountKeys
   * @param {string|null} sig
   * @param {number} slot
   * @param {Buffer} SELL_DISC sell discriminator bytes
   * @param {Map<string, {mint, symbol, poolAddress, decimals}>} baseVaultToMint
   */
  _tryEmitPrewarm(tx, accountKeys, sig, slot, SELL_DISC, baseVaultToMint) {
    try {
      const compiledIxs = tx.message.compiledInstructions || [];
      if (compiledIxs.length === 0) return;

      // 找 Pump AMM program 在 accountKeys 中的索引
      let pumpProgramIdx = -1;
      for (let i = 0; i < accountKeys.length; i++) {
        if (accountKeys[i].toBase58() === PUMP_AMM_PROGRAM_ID) {
          pumpProgramIdx = i;
          break;
        }
      }
      if (pumpProgramIdx < 0) return;

      // 遍历指令找 Pump AMM 的 sell instruction
      for (const ix of compiledIxs) {
        if (ix.programIdIndex !== pumpProgramIdx) continue;
        const data = Buffer.from(ix.data);
        if (data.length < 24) continue; // sell instruction 至少 8(disc) + 8(base_in) + 8(min_quote_out)
        // 比较 discriminator
        let isSell = true;
        for (let i = 0; i < 8; i++) {
          if (data[i] !== SELL_DISC[i]) { isSell = false; break; }
        }
        if (!isSell) continue;

        // 解析 args
        const baseAmountIn = data.readBigUInt64LE(8);
        const minQuoteOut = data.readBigUInt64LE(16);
        const minQuoteOutSol = Number(minQuoteOut) / 1e9; // lamports → SOL

        // sell instruction account 布局(Pump AMM IDL):
        //   [0] pool, [1] user, [2] global_config, [3] base_mint, [4] quote_mint,
        //   [5] user_base_ata, [6] user_quote_ata,
        //   [7] pool_base_token_account, [8] pool_quote_token_account, ...
        // 用 account[7] 反查我们的 tokenRegistry
        const accIdxs = Array.from(ix.accountKeyIndexes);
        if (accIdxs.length < 8) continue;
        const poolBaseAtaIdx = accIdxs[7];
        if (poolBaseAtaIdx >= accountKeys.length) continue;
        const poolBaseAta = accountKeys[poolBaseAtaIdx].toBase58();

        const tokInfo = baseVaultToMint.get(poolBaseAta);
        if (!tokInfo) continue; // 不是我们监控的 mint

        // 阈值:min_quote_out 太小的不 pre-warm(普通小卖单,RPC 不值)
        // 注意 min_quote_out 通常是用户设的滑点下限,真实 quote 会大一些
        // 这里用 0.5 SOL 作为下限(对应至少 ~1-2 SOL 实际卖出)
        const prewarmMinQuoteSol = parseFloat(process.env.SS_PREWARM_MIN_QUOTE_SOL || '0.5');
        if (minQuoteOutSol < prewarmMinQuoteSol) continue;

        monitor.inc('TickStream.SS.prewarmEmitted', 1, 'TickStream');
        // emit prewarm 信号(同步,下游 listener 必须立即响应)
        this.emit('prewarmSignal', {
          source: 'SS',
          slot,
          signature: sig,
          mint: tokInfo.mint,
          symbol: tokInfo.symbol,
          poolAddress: tokInfo.poolAddress,
          minQuoteOutSol,
          baseAmountIn: baseAmountIn.toString(),
          ts: Date.now(),
        });

        if (process.env.SS_PREWARM_DEBUG === 'true') {
          console.log(
            `[TickStream:SS] 🔥 prewarm: ${tokInfo.symbol || tokInfo.mint.slice(0, 6)} ` +
            `min_quote_out=${minQuoteOutSol.toFixed(3)} SOL slot=${slot} sig=${sig?.slice(0, 8)}..`,
          );
        }

        // 一笔 tx 一般只有一个 Pump AMM sell instruction,但保险起见允许多个
      }
    } catch (err) {
      // 解析失败不影响主流程
      monitor.inc('TickStream.SS.prewarmParseFail', 1, 'TickStream');
    }
  }

  /** v3.17.7: 暴露 latestSlot 给 SignalEngine 做过期判断 */
  get latestSlot() {
    return this._latestSlot;
  }
}

module.exports = TickStream;
