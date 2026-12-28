// Nhận giá VRB do máy Mac (mạng Việt Nam) gửi lên qua input vrb_b64 của workflow_dispatch.
// Ghi data/vrb-relay.json = { received_at, body } nếu body là JSON đúng cấu trúc API VRB.
import { writeFile } from 'node:fs/promises';
import { parseVrb } from './parsers.mjs';

const b64 = (process.env.VRB_B64 || '').trim();
if (!b64) { console.log('Không có giá VRB từ Mac'); process.exit(0); }
try {
  const body = Buffer.from(b64, 'base64').toString('utf8');
  if (body.length > 60000) throw new Error('quá lớn');
  const p = parseVrb(JSON.parse(body)); // ném lỗi nếu sai cấu trúc
  await writeFile('data/vrb-relay.json', JSON.stringify({ received_at: new Date().toISOString(), body }) + '\n');
  console.log(`Đã nhận giá VRB từ Mac: hiệu lực ${p.effective_at}, mua TM ${p.RUB_BUY_CASH}, mua CK ${p.RUB_BUY_TRANSFER}, bán ${p.RUB_SELL}`);
} catch (e) {
  console.log('Bỏ qua giá VRB từ Mac: ' + e.message);
}
