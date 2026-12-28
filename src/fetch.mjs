// Lấy giá từ 5 nguồn (server-side), ghi data/rates.json. Mỗi nguồn độc lập.
// Nguồn lỗi -> giữ giá lần thành công gần nhất trong `last_good`, KHÔNG gắn nhãn hiện hành.
// Chạy: node src/fetch.mjs [đường_dẫn_rates.json]
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  TARGET_USDT, parseCbr, parseVcb, parseRapiraRates, parseRapiraBook, vwapBuy,
  normalizeBinanceAds, pickBinanceSell5k, parseVrb, REPUTATION, reputationFails,
} from './parsers.mjs';

export const STATUS = {
  LIVE_VERIFIED: 'LIVE_VERIFIED', ESTIMATED_BRACKET: 'ESTIMATED_BRACKET', HISTORICAL: 'HISTORICAL',
  UNAVAILABLE: 'UNAVAILABLE', PARSER_ERROR: 'PARSER_ERROR', ACCESS_DENIED: 'ACCESS_DENIED',
};

const URL = {
  cbr: 'https://www.cbr.ru/scripts/XML_daily.asp',
  vcb: 'https://portal.vietcombank.com.vn/Usercontrols/TVPortal.TyGia/pXML.aspx',
  rapiraRates: 'https://api.rapira.net/open/market/rates',
  rapiraBook: 'https://api.rapira.net/market/exchange-plate-mini',
  binance: 'https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search',
  vrb: 'https://www.vrbank.com.vn/api/v1/exchange-rate',
};

export const RELAY_FILE = 'data/vrb-relay.json';
export const RELAY_MAX_AGE_MS = 90 * 60e3;
async function readRelay(now = Date.now()) {
  try {
    const r = JSON.parse(await readFile(RELAY_FILE, 'utf8'));
    if (!r.received_at || !r.body || now - new Date(r.received_at) > RELAY_MAX_AGE_MS) return null;
    return r;
  } catch { return null; }
}

class SourceError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

async function http(url, init = {}) {
  let r;
  try {
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(25000),
      headers: { 'user-agent': 'Mozilla/5.0 (HelloORC rate monitor)', ...(init.headers || {}) } });
  } catch (e) { throw new SourceError(`Mạng: ${e.cause?.code || e.message}`, STATUS.UNAVAILABLE); }
  const text = await r.text();
  if ([401, 403, 451].includes(r.status)) throw new SourceError(`HTTP ${r.status}`, STATUS.ACCESS_DENIED);
  if (!r.ok) throw new SourceError(`HTTP ${r.status}`, STATUS.UNAVAILABLE);
  return text;
}
const json = (t) => { try { return JSON.parse(t); } catch { throw new SourceError('Không phải JSON', STATUS.PARSER_ERROR); } };

// Mỗi nguồn trả { status?, quote_type, effective_at, values, detail }
const SOURCES = {
  cbr: { url: URL.cbr, meta: { label: 'CBR', unit: 'VND/RUB; RUB/USD; RUB/EUR', side: 'chính thức' },
    run: async () => { const p = parseCbr(await http(URL.cbr));
      return { effective_at: p.effective_date, values: { VND_PER_RUB: p.VND_PER_RUB, RUB_PER_USD: p.RUB_PER_USD, RUB_PER_EUR: p.RUB_PER_EUR }, detail: { raw: p.raw } }; } },

  vcb: { url: URL.vcb, meta: { label: 'Vietcombank', unit: 'VND/USD; VND/EUR', side: 'SELL (bán)' },
    run: async () => { const p = parseVcb(await http(URL.vcb));
      return { effective_at: p.effective_at, values: { USD_SELL: p.USD.SELL, EUR_SELL: p.EUR.SELL },
        detail: { source_datetime_raw: p.source_datetime_raw, timezone_note: 'Giờ VCB giả định GMT+7', USD: p.USD, EUR: p.EUR } }; } },

  rapira_best_ask: { url: URL.rapiraRates, meta: { label: 'Rapira (giá đầu sổ)', unit: 'RUB/USDT', side: 'ASK', volume: 'đầu sổ, KHÔNG phải 5K' },
    run: async () => { const p = parseRapiraRates(json(await http(URL.rapiraRates)));
      return { effective_at: null, values: { ASK_TOP: p.best_ask }, detail: { best_bid: p.best_bid, fee: p.fee } }; } },

  rapira_5k: { url: URL.rapiraBook, meta: { label: 'Rapira VWAP 5.000 USDT', unit: 'RUB/USDT', side: 'ASK', volume: `${TARGET_USDT} USDT` },
    run: async () => {
      const levels = parseRapiraBook(json(await http(URL.rapiraBook, { method: 'POST', body: 'symbol=USDT%2FRUB',
        headers: { 'content-type': 'application/x-www-form-urlencoded' } })));
      const v = vwapBuy(levels);
      if (!v.ok) throw new SourceError(`Sổ lệnh chỉ đủ ${v.filled.toFixed(2)} USDT < ${TARGET_USDT}`, STATUS.UNAVAILABLE);
      return { effective_at: null, values: { ASK_VWAP_5K: v.vwap },
        detail: { levels_used: v.levels_used, worst_price: v.worst_price, book_levels: levels.length, amount_unit_note: 'amount = USDT (suy luận)' } };
    } },

  binance_5k: { url: URL.binance, meta: { label: 'Binance P2P bán 5.000 USDT', unit: 'VND/USDT', side: 'Người dùng BÁN USDT (đối tác BUY)', volume: `${TARGET_USDT} USDT` },
    run: async () => {
      const q = (page, transAmount) => http(URL.binance, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fiat: 'VND', asset: 'USDT', tradeType: 'SELL', page, rows: 20, payTypes: [], publisherType: null, ...(transAmount ? { transAmount: String(transAmount) } : {}) }) });
      let ads = [];
      for (let p = 1; p <= 3; p++) ads.push(...normalizeBinanceAds(json(await q(p))));
      const ref = ads.length ? Math.max(...ads.map((a) => a.price)) : null;
      // Truy vấn có lọc 5K giống giao diện, để có quảng cáo lớn nằm sâu trong danh sách
      if (ref) ads.push(...normalizeBinanceAds(json(await q(1, Math.round(TARGET_USDT * ref)))));
      const seen = new Set(); ads = ads.filter((a) => (seen.has(a.adv_no) ? false : seen.add(a.adv_no)));
      const pick = pickBinanceSell5k(ads);
      if (pick.kind === 'NONE') throw new SourceError('Không có quảng cáo uy tín hợp lệ cho 5.000 USDT, thiếu hai mức bao quanh', STATUS.UNAVAILABLE);
      const brief = (a) => a && ({ advertiser: a.advertiser, price: a.price, user_type: a.user_type, user_identity: a.user_identity,
        month_orders: a.month_orders, month_finish_rate: a.month_finish_rate, positive_rate: a.positive_rate,
        min_vnd: a.min_vnd, max_vnd: a.max_vnd, avail_usdt: a.avail_usdt, pay: a.pay });
      // Quảng cáo giá cao hơn bị loại vì uy tín, để thấy chênh lệch
      const skipped = ads.filter((a) => a.price > pick.price && reputationFails(a).length)
        .sort((x, y) => y.price - x.price).slice(0, 3).map((a) => ({ advertiser: a.advertiser, price: a.price, reasons: reputationFails(a) }));
      return { status: pick.kind === 'EXACT' ? STATUS.LIVE_VERIFIED : STATUS.ESTIMATED_BRACKET, effective_at: null,
        values: { SELL_5K: pick.price },
        detail: { method: pick.kind, reputation_rule: REPUTATION, skipped_higher_price: skipped, ad: brief(pick.ad), below: brief(pick.below), above: brief(pick.above), eligible_count: pick.eligible_count, ads_scanned: ads.length } };
    } },

  // VRB chỉ cho IP Việt Nam (từ 27/12/2026). Máy Mac của chủ dự án lấy hộ và gửi qua workflow_dispatch
  // (input vrb_b64) -> data/vrb-relay.json. Gọi thẳng trước; lỗi mạng thì dùng bản chuyển tiếp còn mới.
  vrb: { url: URL.vrb, meta: { label: 'VRB', unit: 'VND/RUB', side: 'mua tiền mặt / mua CK / bán' },
    run: async () => {
      let body, via = 'direct', received_at = null;
      try { body = await http(URL.vrb); } catch (e) {
        const relay = await readRelay();
        if (!relay) throw e;
        ({ body, received_at } = relay); via = 'mac-relay-vn';
      }
      const p = parseVrb(json(body));
      // Quyết định 28/12/2026: giá VRB không niêm yết vẫn là LIVE_VERIFIED (dấu xanh). values CHỈ chứa giá có niêm yết;
      // tên giá không niêm yết nằm ở not_listed (giao diện hiện 0 / "không có", không đem 0 đi tính).
      const keys = ['RUB_BUY_CASH', 'RUB_BUY_TRANSFER', 'RUB_SELL'];
      const not_listed = keys.filter((k) => p[k] == null);
      const values = Object.fromEntries(keys.filter((k) => p[k] != null).map((k) => [k, p[k]]));
      return { effective_at: p.effective_at, values, not_listed, detail: { via, received_at } };
    } },
};

async function runOne(key, def, prev) {
  const fetched_at = new Date().toISOString();
  const base = { key, ...def.meta, url: def.url, fetched_at };
  try {
    const r = await def.run();
    return { ...base, status: r.status || STATUS.LIVE_VERIFIED, effective_at: r.effective_at, values: r.values,
      ...(r.not_listed && r.not_listed.length ? { not_listed: r.not_listed } : {}),
      detail: r.detail || null, last_success_at: fetched_at, error: null, last_good: null };
  } catch (e) {
    const status = e instanceof SourceError ? e.status : STATUS.PARSER_ERROR;
    // Giữ giá cũ nhưng tách riêng, không đặt vào `values`
    const lg = prev?.values ? { values: prev.values, effective_at: prev.effective_at, fetched_at: prev.last_success_at, status: STATUS.HISTORICAL }
      : prev?.last_good || null;
    return { ...base, status, effective_at: null, values: null, detail: null,
      last_success_at: prev?.last_success_at || null, error: e.message, last_good: lg };
  }
}

export function deriveCross(s) {
  const b = s.binance_5k, r = s.rapira_5k;
  const okB = b?.values && [STATUS.LIVE_VERIFIED, STATUS.ESTIMATED_BRACKET].includes(b.status);
  const okR = r?.values && r.status === STATUS.LIVE_VERIFIED;
  if (!okB || !okR) return { status: STATUS.UNAVAILABLE, VND_PER_RUB: null, reason: 'Thiếu giá 5K Binance và/hoặc Rapira' };
  const est = b.status === STATUS.ESTIMATED_BRACKET;
  return { status: est ? STATUS.ESTIMATED_BRACKET : STATUS.LIVE_VERIFIED, VND_PER_RUB: b.values.SELL_5K / r.values.ASK_VWAP_5K,
    formula: 'Binance SELL 5K / Rapira ASK VWAP 5K' };
}

export async function main(outPath = 'data/rates.json') {
  let prev = {};
  try { prev = JSON.parse(await readFile(outPath, 'utf8')).sources || {}; } catch {}
  const keys = Object.keys(SOURCES);
  const results = await Promise.all(keys.map((k) => runOne(k, SOURCES[k], prev[k])));
  const sources = Object.fromEntries(results.map((r) => [r.key, r]));
  const out = { schema: 1, generated_at: new Date().toISOString(), target_usdt: TARGET_USDT, sources, derived: { cross_rb: deriveCross(sources) } };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(out, null, 2) + '\n');

  // Lịch sử: chỉ ghi khi giá thực sự đổi (theo nguồn)
  const changed = keys.filter((k) => sources[k].values && JSON.stringify(sources[k].values) !== JSON.stringify(prev[k]?.values));
  if (changed.length) {
    const line = { at: out.generated_at, changed: Object.fromEntries(changed.map((k) => [k, { values: sources[k].values, effective_at: sources[k].effective_at, status: sources[k].status }])) };
    await appendFile(`${dirname(outPath)}/history.jsonl`, JSON.stringify(line) + '\n');
  }
  for (const r of results) console.log(`${r.key.padEnd(16)} ${r.status.padEnd(18)} ${r.values ? JSON.stringify(r.values) : r.error}`);
  console.log(`cross_rb ${JSON.stringify(out.derived.cross_rb)}`);
  console.log(`changed: ${changed.join(', ') || '(không nguồn nào đổi)'}`);
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv[2]);
