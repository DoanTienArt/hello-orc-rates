// Parser thuần (không gọi mạng) cho từng nguồn tỷ giá Hello ORC.
// Mọi hàm ném lỗi khi dữ liệu sai cấu trúc: KHÔNG bao giờ trả giá đoán.

export const TARGET_USDT = 5000;

// ---------- số ----------
// CBR: "32,6208" (phẩy thập phân kiểu Nga)
export function parseRuNumber(s) {
  const t = String(s ?? '').trim().replace(/\s/g, '');
  if (!/^\d+(,\d+)?$/.test(t)) throw new Error(`Số CBR không hợp lệ: "${s}"`);
  return Number(t.replace(',', '.'));
}
// VCB / VRB: "28,913.83", "25,790", "254.82" (phẩy ngăn nghìn, chấm thập phân). "-" = không niêm yết.
export function parseEnNumber(s) {
  const t = String(s ?? '').trim();
  if (t === '' || t === '-') return null;
  if (!/^\d{1,3}(,\d{3})*(\.\d+)?$|^\d+(\.\d+)?$/.test(t)) throw new Error(`Số không hợp lệ: "${s}"`);
  return Number(t.replace(/,/g, ''));
}

// ---------- CBR ----------
// VND_PER_RUB = Nominal_VND / Value_VND ; RUB_PER_USD = Value_USD / Nominal_USD
export function parseCbr(xml) {
  const date = (xml.match(/<ValCurs[^>]*\bDate="(\d{2})\.(\d{2})\.(\d{4})"/) || []);
  if (!date[0]) throw new Error('CBR: thiếu ValCurs@Date');
  const pick = (code) => {
    const blocks = xml.match(/<Valute\b[\s\S]*?<\/Valute>/g) || [];
    const b = blocks.find((x) => x.includes(`<CharCode>${code}</CharCode>`));
    if (!b) throw new Error(`CBR: không có ${code}`);
    const nominal = parseRuNumber((b.match(/<Nominal>([^<]+)<\/Nominal>/) || [])[1]);
    const value = parseRuNumber((b.match(/<Value>([^<]+)<\/Value>/) || [])[1]);
    if (!(nominal > 0 && value > 0)) throw new Error(`CBR: ${code} Nominal/Value <= 0`);
    return { nominal, value };
  };
  const VND = pick('VND'), USD = pick('USD'), EUR = pick('EUR');
  return {
    effective_date: `${date[3]}-${date[2]}-${date[1]}`,
    raw: { VND, USD, EUR },
    VND_PER_RUB: VND.nominal / VND.value,
    RUB_PER_USD: USD.value / USD.nominal,
    RUB_PER_EUR: EUR.value / EUR.nominal,
  };
}

// ---------- Vietcombank ----------
// Phải đọc RAW XML: giá nằm trong thuộc tính. Dùng Sell. Transfer = MUA chuyển khoản (không dùng).
// DateTime dạng "12/9/2026 9:09:18 PM" = tháng/ngày/năm. Múi giờ: giả định giờ Việt Nam (chưa được VCB công bố).
export function parseVcbDateTime(s) {
  const m = String(s).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/);
  if (!m) throw new Error(`VCB: DateTime không đúng định dạng: "${s}"`);
  let h = Number(m[4]) % 12; if (m[7] === 'PM') h += 12;
  const p = (n) => String(n).padStart(2, '0');
  return `${m[3]}-${p(m[1])}-${p(m[2])}T${p(h)}:${m[5]}:${m[6]}+07:00`;
}
export function parseVcb(xml) {
  const dt = (xml.match(/<DateTime>([^<]+)<\/DateTime>/) || [])[1];
  if (!dt) throw new Error('VCB: thiếu DateTime');
  const out = { source_datetime_raw: dt.trim(), effective_at: parseVcbDateTime(dt) };
  for (const code of ['USD', 'EUR']) {
    const tag = (xml.match(new RegExp(`<Exrate\\b[^>]*\\bCurrencyCode="${code}"[^>]*>`)) || [])[0];
    if (!tag) throw new Error(`VCB: không có Exrate ${code} (kiểm tra đã đọc raw XML chưa)`);
    const a = (n) => (tag.match(new RegExp(`\\b${n}="([^"]*)"`)) || [])[1];
    const sell = parseEnNumber(a('Sell'));
    if (!(sell > 0)) throw new Error(`VCB: ${code} không có Sell`);
    out[code] = { SELL: sell, BUY_CASH: parseEnNumber(a('Buy')), BUY_TRANSFER: parseEnNumber(a('Transfer')) };
  }
  return out;
}

// ---------- Rapira ----------
export function parseRapiraRates(json) {
  const row = (json?.data || []).find((r) => r.symbol === 'USDT/RUB');
  if (!row) throw new Error('Rapira: không có USDT/RUB');
  if (!(row.askPrice > 0)) throw new Error('Rapira: askPrice không hợp lệ');
  return { best_ask: row.askPrice, best_bid: row.bidPrice, fee: row.fee };
}
// Sổ lệnh: { ask: { direction: "SELL", items: [{price, amount}] } }. amount = USDT (suy luận, xem README).
export function parseRapiraBook(json) {
  const ask = json?.ask;
  if (!ask || ask.symbol !== 'USDT/RUB' || ask.direction !== 'SELL' || !Array.isArray(ask.items)) {
    throw new Error('Rapira: sổ lệnh sai cấu trúc (cần ask.direction=SELL, symbol=USDT/RUB)');
  }
  const levels = ask.items.map((l) => ({ price: Number(l.price), amount: Number(l.amount) }))
    .filter((l) => l.price > 0 && l.amount > 0);
  if (!levels.length) throw new Error('Rapira: sổ ASK rỗng');
  return levels;
}

// Mua đủ `target` USDT, khớp từ giá thấp đến cao. Không đủ thanh khoản -> ok:false.
export function vwapBuy(levels, target = TARGET_USDT) {
  const asks = [...levels].sort((a, b) => a.price - b.price);
  let left = target, cost = 0; const used = [];
  for (const l of asks) {
    if (left <= 1e-9) break;
    const take = Math.min(left, l.amount);
    cost += take * l.price; left -= take;
    used.push({ price: l.price, amount: take });
  }
  if (left > 1e-9) return { ok: false, filled: target - left, depth: target - left };
  return { ok: true, vwap: cost / target, levels_used: used, worst_price: used.at(-1).price };
}

// ---------- Binance P2P ----------
// Gọi search với tradeType=SELL (tab "Bán" của người dùng). Quảng cáo trả về phải có adv.tradeType="BUY"
// (đối tác MUA USDT). min/maxSingleTransAmount là VND nguyên (fiatScale=0); tradableQuantity là USDT.
const VN_BANK = new Set(['BANK', 'BankTransferVietnam', 'SpecificBank']);

// Ngưỡng uy tín: chỉ lấy giá của người quảng cáo vượt TẤT CẢ các ngưỡng này.
export const REPUTATION = {
  merchantOnly: true,        // userType = "merchant" (merchant đã được Binance xác minh)
  minMonthOrders: 1000,      // số lệnh 30 ngày
  minMonthFinishRate: 0.99,  // tỷ lệ hoàn thành 30 ngày
  minPositiveRate: 0.95,     // tỷ lệ đánh giá tốt
};
export function reputationFails(a, r = REPUTATION) {
  const f = [];
  if (r.merchantOnly && a.user_type !== 'merchant') f.push('không phải merchant');
  if (!(a.month_orders >= r.minMonthOrders)) f.push(`lệnh 30 ngày ${a.month_orders} < ${r.minMonthOrders}`);
  if (!(a.month_finish_rate >= r.minMonthFinishRate)) f.push(`hoàn thành ${a.month_finish_rate} < ${r.minMonthFinishRate}`);
  if (!(a.positive_rate >= r.minPositiveRate)) f.push(`đánh giá tốt ${a.positive_rate} < ${r.minPositiveRate}`);
  return f;
}

export function normalizeBinanceAds(json) {
  if (json?.code !== '000000' || !Array.isArray(json.data)) throw new Error(`Binance: phản hồi lỗi code=${json?.code}`);
  return json.data.map((d) => {
    const a = d.adv || {};
    if (a.tradeType !== 'BUY') throw new Error(`Binance: sai chiều, adv.tradeType=${a.tradeType} (cần BUY)`);
    if (a.fiatUnit && a.fiatUnit !== 'VND') throw new Error(`Binance: fiat=${a.fiatUnit}`);
    const price = Number(a.price);
    const avail = Number(a.tradableQuantity ?? a.surplusAmount);
    const minVnd = Number(a.minSingleTransAmount);
    const maxVnd = Number(a.dynamicMaxSingleTransAmount ?? a.maxSingleTransAmount);
    return {
      adv_no: a.advNo, advertiser: d.advertiser?.nickName ?? null,
      user_type: d.advertiser?.userType ?? null,
      user_identity: d.advertiser?.userIdentity || null,
      month_orders: Number(d.advertiser?.monthOrderCount ?? NaN),
      month_finish_rate: Number(d.advertiser?.monthFinishRate ?? NaN),
      positive_rate: Number(d.advertiser?.positiveRate ?? NaN),
      price, avail_usdt: avail, min_vnd: minVnd, max_vnd: maxVnd,
      // khoảng USDT có thể bán cho quảng cáo này
      min_usdt: minVnd / price, max_usdt: Math.min(avail, maxVnd / price),
      pay: (a.tradeMethods || []).map((m) => m.identifier),
    };
  }).filter((x) => x.price > 0);
}

// Giá BÁN 5.000 USDT nhận VND qua ngân hàng, CHỈ trong nhóm người quảng cáo đạt ngưỡng uy tín (REPUTATION).
// 1) Có quảng cáo nhận đúng 5.000 (đủ lượng, 5.000×giá trong [min,max]) -> giá CAO NHẤT trong số đó (LIVE).
// 2) Không có -> trung bình cộng 2 mức gần nhất theo khối lượng: một mức dưới 5.000, một mức trên 5.000 (ESTIMATED_BRACKET).
// 3) Thiếu một phía -> null.
export function pickBinanceSell5k(ads, target = TARGET_USDT, rep = REPUTATION) {
  const bank = ads.filter((a) => a.pay.some((p) => VN_BANK.has(p)) && reputationFails(a, rep).length === 0);
  const eligible = bank.filter((a) => a.min_usdt <= target && a.max_usdt >= target).sort((x, y) => y.price - x.price);
  if (eligible.length) return { kind: 'EXACT', price: eligible[0].price, ad: eligible[0], eligible_count: eligible.length };

  const below = bank.filter((a) => a.max_usdt < target && a.max_usdt >= a.min_usdt);
  const above = bank.filter((a) => a.min_usdt > target && a.max_usdt >= a.min_usdt);
  if (!below.length || !above.length) return { kind: 'NONE', price: null, eligible_count: 0 };
  const near = (list, key, dir) => {
    const best = dir > 0 ? Math.max(...list.map((a) => a[key])) : Math.min(...list.map((a) => a[key]));
    return list.filter((a) => a[key] === best).sort((x, y) => y.price - x.price)[0];
  };
  const lo = near(below, 'max_usdt', +1), hi = near(above, 'min_usdt', -1);
  return { kind: 'BRACKET', price: (lo.price + hi.price) / 2, below: lo, above: hi, eligible_count: 0 };
}

// ---------- VRB ----------
// API: data.data.{date_update "DD/MM/YYYY", time_update "HH:mm", attached[{CurrencyCode, Buy, Transfer, Sell}]}
// RUB: Buy = mua tiền mặt (chỉ tham khảo), Transfer = mua chuyển khoản, Sell = bán.
export function parseVrb(json) {
  const d = json?.data?.data;
  if (!d || !Array.isArray(d.attached)) throw new Error('VRB: sai cấu trúc JSON');
  const r = d.attached.find((x) => x.CurrencyCode === 'RUB');
  if (!r) throw new Error('VRB: không có RUB');
  const dm = String(d.date_update).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const tm = String(d.time_update).match(/^(\d{2}):(\d{2})$/);
  if (!dm || !tm) throw new Error(`VRB: ngày giờ không hợp lệ ${d.date_update} ${d.time_update}`);
  const out = {
    effective_at: `${dm[3]}-${dm[2]}-${dm[1]}T${tm[1]}:${tm[2]}:00+07:00`,
    RUB_BUY_CASH: parseEnNumber(r.Buy),
    RUB_BUY_TRANSFER: parseEnNumber(r.Transfer),
    RUB_SELL: parseEnNumber(r.Sell),
  };
  // Từ 27/12/2026 VRB có lúc chỉ niêm yết mua tiền mặt: trả null cho giá thiếu, nơi gọi tự quyết định.
  for (const k of ['RUB_BUY_CASH', 'RUB_BUY_TRANSFER', 'RUB_SELL']) if (!(out[k] > 0)) out[k] = null;
  if (out.RUB_BUY_CASH == null && out.RUB_BUY_TRANSFER == null && out.RUB_SELL == null) throw new Error('VRB: thiếu giá RUB');
  return out;
}
