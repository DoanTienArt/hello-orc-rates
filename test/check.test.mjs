import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check } from '../src/check.mjs';

const base = () => JSON.parse(readFileSync(new URL('./fixtures/rates-ok.json', import.meta.url)));
const NOW = new Date('2026-12-10T04:07:00Z'); // 11:07 VN

test('đủ 8 giá đúng ngày -> không lỗi', () => {
  assert.deepEqual(check(base(), NOW).errors, []);
});
test('Binance lỗi -> 1 lỗi', () => {
  const d = base(); d.sources.binance_5k.status = 'UNAVAILABLE'; d.sources.binance_5k.values = null;
  assert.deepEqual(check(d, NOW).errors, ['Binance lỗi (UNAVAILABLE)']);
});
test('VCB giá hôm qua -> lỗi ngày', () => {
  const d = base(); d.sources.vcb.effective_at = '2026-12-09T22:16:24+07:00';
  assert.equal(check(d, NOW).errors.length, 2);
});
test('CBR hiệu lực hôm qua -> lỗi; ngày mai -> ok', () => {
  const d = base(); d.sources.cbr.effective_at = '2026-12-09';
  assert.ok(check(d, NOW).errors.some((e) => e.startsWith('CBR')));
  d.sources.cbr.effective_at = '2026-12-11';
  assert.deepEqual(check(d, NOW).errors, []);
});
test('file quá 2 giờ -> lỗi file cũ', () => {
  assert.ok(check(base(), new Date('2026-12-10T07:00:00Z')).errors[0].startsWith('File giá cũ'));
});
test('không có file -> lỗi', () => {
  assert.ok(check(null, NOW).errors.length > 0);
});

test('CBR: thứ Bảy dùng cho CN và T2, T3 phải có giá mới', () => {
  const d = base(); d.sources.cbr.effective_at = '2026-12-26'; // thứ Bảy
  const cbrErr = (t) => check(d, new Date(t)).errors.filter((e) => e.startsWith('CBR'));
  // giữ các nguồn khác hợp lệ: chỉ xét lỗi CBR
  assert.deepEqual(cbrErr('2026-12-27T03:00:00Z'), []); // CN 27/12
  assert.deepEqual(cbrErr('2026-12-28T03:00:00Z'), []); // T2 28/12
  assert.equal(cbrErr('2026-12-29T03:00:00Z').length, 3); // T3 29/12
});

test('VRB không niêm yết giá bán (not_listed) -> không lỗi', () => {
  const d = base(); delete d.sources.vrb.values.RUB_SELL; d.sources.vrb.not_listed = ['RUB_SELL'];
  assert.deepEqual(check(d, NOW).errors, []);
  delete d.sources.vrb.not_listed; // thiếu giá mà không ghi not_listed -> vẫn là lỗi
  assert.equal(check(d, NOW).errors.length, 1);
});
