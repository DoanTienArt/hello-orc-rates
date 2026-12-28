import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseRuNumber, parseEnNumber, parseCbr, parseVcb, parseVcbDateTime, parseRapiraRates, parseRapiraBook,
  vwapBuy, normalizeBinanceAds, pickBinanceSell5k, parseVrb,
} from '../src/parsers.mjs';
import { main, deriveCross } from '../src/fetch.mjs';

const fx = (f) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url), 'utf8');
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('số kiểu Nga và kiểu VCB', () => {
  assert.equal(parseRuNumber('32,6208'), 32.6208);
  assert.equal(parseEnNumber('28,913.83'), 28913.83);
  assert.equal(parseEnNumber('25,790'), 25790);
  assert.equal(parseEnNumber('254.82'), 254.82);
  assert.equal(parseEnNumber('-'), null);
  assert.throws(() => parseEnNumber('28.913,83'));
});

test('CBR: VND/RUB = 10000 / 32,6208, không coi Nominal VND = 1', () => {
  const p = parseCbr(fx('cbr.xml'));
  assert.equal(p.effective_date, '2026-12-09');
  close(p.VND_PER_RUB, 10000 / 32.6208);
  assert.equal(p.VND_PER_RUB.toFixed(6), '306.552874');
  assert.equal(p.RUB_PER_USD, 83.7995);
  assert.equal(p.RUB_PER_EUR, 91.0482);
});

test('VCB: đọc thuộc tính Sell, không lấy Transfer', () => {
  const p = parseVcb(fx('vcb.xml'));
  assert.equal(p.USD.SELL, 26140);
  assert.equal(p.EUR.SELL, 28913.83);
  assert.equal(p.USD.BUY_TRANSFER, 25760);
  assert.equal(p.effective_at, '2026-12-09T21:09:18+07:00');
  assert.equal(parseVcbDateTime('12/9/2026 7:38:01 AM'), '2026-12-09T07:38:01+07:00');
  assert.equal(parseVcbDateTime('12/9/2026 12:05:47 PM'), '2026-12-09T12:05:47+07:00');
});

test('VCB: XML đã mất thuộc tính (text scrape) -> lỗi, không ra giá', () => {
  assert.throws(() => parseVcb('<DateTime>12/9/2026 9:09:18 PM</DateTime><Exrate></Exrate>'));
});

test('Rapira: chỉ lấy USDT/RUB askPrice', () => {
  assert.equal(parseRapiraRates(JSON.parse(fx('rapira_rates.json'))).best_ask, 87.07);
});

test('Rapira VWAP 5.000 USDT từ sổ lệnh thật 13:52 UTC = 87,05938124', () => {
  const v = vwapBuy(parseRapiraBook(JSON.parse(fx('rapira_book.json'))));
  assert.ok(v.ok);
  close(v.vwap, (309.38 * 87.05 + 4690.62 * 87.06) / 5000);
  assert.equal(v.vwap.toFixed(8), '87.05938124');
});

test('Rapira: không đủ thanh khoản -> không ra giá', () => {
  const v = vwapBuy([{ price: 87, amount: 1000 }, { price: 88, amount: 2000 }]);
  assert.equal(v.ok, false);
  assert.equal(v.filled, 3000);
});

test('Rapira: sổ lệnh sai chiều bị từ chối', () => {
  assert.throws(() => parseRapiraBook({ ask: { direction: 'BUY', symbol: 'USDT/RUB', items: [] } }));
});

const ad = (price, avail, min, max, tradeType = 'BUY', pay = ['BANK']) => ({
  adv: { advNo: `${price}-${min}-${max}`, tradeType, fiatUnit: 'VND', price: String(price), tradableQuantity: String(avail),
    minSingleTransAmount: String(min), maxSingleTransAmount: String(max), tradeMethods: pay.map((identifier) => ({ identifier })) },
  advertiser: { nickName: `ad${price}`, userType: 'merchant', monthOrderCount: 5000, monthFinishRate: 0.995, positiveRate: 0.97 },
});
const withAdv = (x, adv) => ({ ...x, advertiser: { ...x.advertiser, ...adv } });
const resp = (...ads) => ({ code: '000000', data: ads });

test('Binance: quảng cáo sai chiều (SELL) bị từ chối', () => {
  assert.throws(() => normalizeBinanceAds(resp(ad(26000, 9999, 1e6, 1e9, 'SELL'))), /sai chiều/);
});

test('Binance: bỏ quảng cáo nhỏ giá cao, chọn giá cao nhất nhận đủ 5K (số thật 13:53 UTC)', () => {
  const ads = normalizeBinanceAds(resp(
    ad(26463, 1207, 200000, 300000),          // giá cao nhưng chỉ nhận ≤ 300.000 VND
    ad(26226, 960813.49, 10000000, 868686868), // BabySharkBTC
    ad(26225, 946646, 20000000, 200000000),
    ad(26300, 3000, 1000000, 900000000),       // thiếu lượng USDT
    ad(26400, 99999, 1000000, 900000000, 'BUY', ['MoMoNew']), // không phải ngân hàng
  ));
  const p = pickBinanceSell5k(ads);
  assert.equal(p.kind, 'EXACT');
  assert.equal(p.price, 26226);
  assert.equal(p.eligible_count, 2);
});

test('Binance: không có quảng cáo 5K -> trung bình 2 mức gần nhất dưới/trên', () => {
  const ads = normalizeBinanceAds(resp(
    ad(26200, 4000, 1000000, 26200 * 4000),  // tối đa 4.000 USDT
    ad(26150, 2000, 1000000, 26150 * 2000),  // xa hơn
    ad(26100, 99999, 26100 * 6000, 1e10),   // tối thiểu 6.000 USDT
    ad(26050, 99999, 26050 * 9000, 1e10),
  ));
  const p = pickBinanceSell5k(ads);
  assert.equal(p.kind, 'BRACKET');
  assert.equal(p.price, (26200 + 26100) / 2);
});

test('Binance: thiếu một phía -> không ra giá', () => {
  const ads = normalizeBinanceAds(resp(ad(26200, 4000, 1000000, 26200 * 4000)));
  assert.equal(pickBinanceSell5k(ads).kind, 'NONE');
});

test('Binance: lọc uy tín (số thật 15:30 UTC): bỏ tài khoản 2 lệnh và merchant đánh giá thấp', () => {
  const ads = normalizeBinanceAds(resp(
    withAdv(ad(26238, 99999, 1000000, 1e9), { nickName: 'Giao dịch nhanh _2p2', userType: 'user', monthOrderCount: 2, monthFinishRate: 1, positiveRate: 1 }),
    withAdv(ad(26231, 99999, 1000000, 1e9), { nickName: 'VipTraderPRO', monthOrderCount: 19281, monthFinishRate: 0.994, positiveRate: 0.94681197 }),
    withAdv(ad(26231.5, 99999, 1000000, 1e9), { nickName: 'NHANH_SIEU_TOC', monthOrderCount: 9866, monthFinishRate: 0.995, positiveRate: 0.821 }),
    withAdv(ad(26233, 99999, 1000000, 1e9), { nickName: 'BabySharkBTC', monthOrderCount: 2226, monthFinishRate: 0.995, positiveRate: 0.96581673 }),
    withAdv(ad(26212, 99999, 1000000, 1e9), { nickName: 'KhangDang', monthOrderCount: 9184, monthFinishRate: 0.999, positiveRate: 0.999 }),
    withAdv(ad(26300, 99999, 1000000, 1e9), { nickName: 'it_lenh', monthOrderCount: 786, monthFinishRate: 0.994, positiveRate: 0.99 }),
  ));
  const p = pickBinanceSell5k(ads);
  assert.equal(p.ad.advertiser, 'BabySharkBTC');
  assert.equal(p.price, 26233);
  assert.equal(p.eligible_count, 2);
});

test('Binance: không ai đạt uy tín -> không ra giá (không lấy quảng cáo kém uy tín thay thế)', () => {
  const ads = normalizeBinanceAds(resp(withAdv(ad(26238, 99999, 1000000, 1e9), { userType: 'user', monthOrderCount: 2 })));
  assert.equal(pickBinanceSell5k(ads).kind, 'NONE');
});

test('VRB: 3 giá RUB và thời điểm', () => {
  const p = parseVrb(JSON.parse(fx('vrb.json')));
  assert.deepEqual(p, { effective_at: '2026-12-09T09:00:00+07:00', RUB_BUY_CASH: 254.82, RUB_BUY_TRANSFER: 298.04, RUB_SELL: 332.31 });
});

test('Chéo R/B chỉ khi đủ cả hai giá 5K', () => {
  assert.equal(deriveCross({ binance_5k: { status: 'LIVE_VERIFIED', values: { SELL_5K: 26226 } }, rapira_5k: { status: 'UNAVAILABLE', values: null } }).VND_PER_RUB, null);
  const c = deriveCross({ binance_5k: { status: 'LIVE_VERIFIED', values: { SELL_5K: 26226 } }, rapira_5k: { status: 'LIVE_VERIFIED', values: { ASK_VWAP_5K: 87.05938124 } } });
  close(c.VND_PER_RUB, 26226 / 87.05938124);
});

test('Một nguồn lỗi không làm trắng các nguồn khác; giá cũ chỉ nằm trong last_good', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rates-'));
  const out = join(dir, 'rates.json');
  const binanceOk = resp(ad(26226, 960813.49, 10000000, 868686868));
  const handlers = (vrbDown) => async (url, init) => {
    const u = String(url);
    const ok = (body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
    if (u.includes('cbr.ru')) return ok(fx('cbr.xml'));
    if (u.includes('vietcombank')) return ok(fx('vcb.xml'));
    if (u.includes('open/market/rates')) return ok(fx('rapira_rates.json'));
    if (u.includes('exchange-plate-mini')) return ok(fx('rapira_book.json'));
    if (u.includes('binance')) return ok(binanceOk);
    if (u.includes('vrbank')) return vrbDown ? new Response('denied', { status: 403 }) : ok(fx('vrb.json'));
    throw new Error(`unexpected ${u}`);
  };
  const realFetch = globalThis.fetch;
  const log = console.log; console.log = () => {};
  try {
    globalThis.fetch = handlers(false);
    const a = await main(out);
    assert.equal(a.sources.vrb.status, 'LIVE_VERIFIED');
    globalThis.fetch = handlers(true);
    const b = await main(out);
    assert.equal(b.sources.vrb.status, 'ACCESS_DENIED');
    assert.equal(b.sources.vrb.values, null);
    assert.equal(b.sources.vrb.last_good.status, 'HISTORICAL');
    assert.equal(b.sources.vrb.last_good.values.RUB_SELL, 332.31);
    assert.equal(b.sources.cbr.status, 'LIVE_VERIFIED');
    assert.equal(b.sources.vcb.values.USD_SELL, 26140);
    assert.equal(b.derived.cross_rb.status, 'LIVE_VERIFIED');
    const hist = readFileSync(join(dir, 'history.jsonl'), 'utf8').trim().split('\n');
    assert.equal(hist.length, 1); // lần 2 không có giá đổi -> không ghi lịch sử
  } finally { globalThis.fetch = realFetch; console.log = log; }
});

test('VRB chỉ niêm yết mua tiền mặt -> giá thiếu là null, không ném lỗi', async () => {
  const { parseVrb } = await import('../src/parsers.mjs');
  const j = { data: { data: { time_update: '09:00', date_update: '28/12/2026', attached: [{ CurrencyCode: 'RUB', Buy: '258.89', Transfer: '-', Sell: '-' }] } } };
  const p = parseVrb(j);
  assert.equal(p.RUB_BUY_CASH, 258.89); assert.equal(p.RUB_SELL, null); assert.equal(p.RUB_BUY_TRANSFER, null);
});
