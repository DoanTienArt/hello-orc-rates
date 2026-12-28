// Kiểm tra data/rates.json sau mỗi lần lấy giá; quy tắc khớp bảng giá (chốt 10/12/2026).
// Dùng: node src/check.mjs data/rates.json data/alert-state.json
// - In kết quả ra stdout.
// - Gửi Telegram khi DANH SÁCH LỖI THAY ĐỔI (có lỗi mới hoặc đã hết lỗi), để không báo lặp mỗi giờ.
//   Cần secret TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID; thiếu thì bỏ qua.
// - Exit 1 khi có lỗi mới -> lần chạy GitHub Actions báo đỏ (GitHub tự gửi email).
import { readFile, writeFile } from 'node:fs/promises';

const H = 3600e3;
const vnDate = (t) => new Date(new Date(t).getTime() + 7 * H).toISOString().slice(0, 10);
const vnTime = (t) => new Date(new Date(t).getTime() + 7 * H).toISOString().slice(11, 19);

// [tên hiển thị, nguồn, trường, quy tắc thời gian]
const ITEMS = [
  ['Binance', 'binance_5k', 'SELL_5K', 'fresh2h'],
  ['Rapira', 'rapira_5k', 'ASK_VWAP_5K', 'fresh2h'],
  ['VRB', 'vrb', 'RUB_SELL', 'sameDay'],
  ['CBR VND/RUB', 'cbr', 'VND_PER_RUB', 'cbr'],
  ['CBR USD', 'cbr', 'RUB_PER_USD', 'cbr'],
  ['CBR EUR', 'cbr', 'RUB_PER_EUR', 'cbr'],
  ['VCB USD', 'vcb', 'USD_SELL', 'sameDay'],
  ['VCB EUR', 'vcb', 'EUR_SELL', 'sameDay']
];

// CBR đặt tỷ giá cho các ngày thứ Ba..thứ Bảy; tỷ giá thứ Bảy dùng luôn cho Chủ nhật và thứ Hai.
// => ngày hiệu lực tối thiểu hợp lệ: hôm nay (T3..T7), hoặc thứ Bảy vừa rồi (CN, T2).
// (Kỳ nghỉ lễ dài của Nga, vd 1–8/1, vẫn sẽ báo lỗi: chấp nhận, vì khi đó CBR thật sự không cập nhật.)
export function cbrMinDate(today) {
  const d = new Date(today + 'T00:00:00Z');
  const back = { 0: 1, 1: 2 }[d.getUTCDay()] || 0; // CN lùi 1, T2 lùi 2
  return new Date(d.getTime() - back * 24 * H).toISOString().slice(0, 10);
}

export function check(data, now = new Date()) {
  const today = vnDate(now);
  const cbrMin = cbrMinDate(today);
  const errors = [];
  const gen = data && data.generated_at ? new Date(data.generated_at) : null;
  if (!gen || now - gen > 2 * H) errors.push(`File giá cũ (${gen ? vnTime(gen) + ' ' + vnDate(gen) : 'không có'})`);
  for (const [name, key, field, rule] of ITEMS) {
    const s = data && data.sources && data.sources[key];
    const v = s && s.values && s.values[field];
    const notListed = !!(s && s.status === 'LIVE_VERIFIED' && Array.isArray(s.not_listed) && s.not_listed.includes(field));
    if (notListed) continue; // VRB không niêm yết giá này: không phải lỗi (quyết định 28/12/2026)
    if (!s || s.status !== 'LIVE_VERIFIED' || typeof v !== 'number' || !isFinite(v) || v <= 0) {
      errors.push(`${name} lỗi${s && s.status && s.status !== 'LIVE_VERIFIED' ? ' (' + s.status + ')' : ''}`);
      continue;
    }
    if (rule === 'fresh2h' && now - new Date(s.fetched_at) > 2 * H) errors.push(`${name} cũ hơn 2 giờ`);
    if (rule === 'sameDay' && (!s.effective_at || vnDate(s.effective_at) !== today)) errors.push(`${name} không phải giá hôm nay (${s.effective_at ? vnDate(s.effective_at) : '?'})`);
    if (rule === 'cbr' && (!s.effective_at || String(s.effective_at).slice(0, 10) < cbrMin)) errors.push(`${name} hiệu lực ${s.effective_at || '?'} cũ (cần ≥ ${cbrMin})`);
  }
  // gộp lỗi trùng của cùng nguồn CBR
  return { errors: [...new Set(errors)], total: ITEMS.length, today };
}

async function telegram(text) {
  const { TELEGRAM_BOT_TOKEN: t, TELEGRAM_CHAT_ID: c } = process.env;
  if (!t || !c) return false;
  const r = await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: c, text, disable_web_page_preview: true })
  });
  if (!r.ok) console.log('Telegram lỗi HTTP', r.status);
  return r.ok;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file = 'data/rates.json', stateFile = 'data/alert-state.json'] = process.argv.slice(2);
  let data = null;
  try { data = JSON.parse(await readFile(file, 'utf8')); } catch (e) { /* để check báo lỗi */ }
  const now = new Date();
  const { errors, total } = check(data, now);
  const stamp = vnTime(now);
  const msg = errors.length
    ? `⚠️ Error ${errors.length}/${total} · ${errors.join(' · ')} · ${stamp}`
    : `✅ OK ${total}/${total} · ${stamp}`;
  console.log(msg);

  let prev = null;
  try { prev = JSON.parse(await readFile(stateFile, 'utf8')); } catch (e) {}
  const key = errors.join('|');
  if (!prev || prev.key !== key) {
    const sent = await telegram(prev && !errors.length ? '✅ Đã hết lỗi · ' + stamp : msg);
    console.log(sent ? 'Đã gửi Telegram' : 'Không gửi Telegram (chưa cấu hình hoặc lỗi)');
    await writeFile(stateFile, JSON.stringify({ key, at: now.toISOString() }) + '\n');
  }
  // Chỉ báo đỏ (=> GitHub gửi email) khi có lỗi MỚI so với lần trước, tránh email lặp mỗi giờ.
  process.exitCode = errors.length && (!prev || prev.key !== key) ? 1 : 0;
}
