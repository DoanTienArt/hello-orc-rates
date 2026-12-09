# Hello ORC — tỷ giá 5 nguồn (dữ liệu công khai)

GitHub Actions lấy giá mỗi giờ (và khi bấm Run workflow), ghi `data/rates.json`. Bảng giá Hello ORC (repo riêng tư) đọc file này qua
`https://raw.githubusercontent.com/DoanTienArt/hello-orc-rates/main/data/rates.json` (cho phép đọc chéo domain, cache ~5 phút).
Repo này chỉ chứa tỷ giá thô của nguồn công khai, không có phí hay cách tính.

| Khóa | Nguồn | Endpoint | Giá dùng |
|---|---|---|---|
| `cbr` | CBR | GET `cbr.ru/scripts/XML_daily.asp` | `VND_PER_RUB = Nominal/Value` (VND Nominal = 10000), `RUB_PER_USD`, `RUB_PER_EUR` |
| `vcb` | Vietcombank | GET raw XML `pXML.aspx` | thuộc tính `Sell` USD/EUR (không dùng `Transfer` = mua CK) |
| `rapira_best_ask` | Rapira | GET `open/market/rates` | ASK đầu sổ, **không phải giá 5K** |
| `rapira_5k` | Rapira | POST `market/exchange-plate-mini`, form `symbol=USDT/RUB` | VWAP mua 5.000 USDT trên sổ ASK |
| `binance_5k` | Binance P2P | POST `bapi/c2c/v2/friendly/c2c/adv/search`, `tradeType=SELL` | giá cao nhất trong các quảng cáo (đối tác BUY) nhận đủ 5.000 USDT qua ngân hàng, **chỉ xét người quảng cáo uy tín** (xem dưới) |
| `vrb` | VRB | GET `vrbank.com.vn/api/v1/exchange-rate` | RUB mua tiền mặt / mua CK / bán |

`derived.cross_rb` = Binance SELL 5K / Rapira VWAP 5K, chỉ có khi cả hai giá 5K hợp lệ.

## Trạng thái từng nguồn
`LIVE_VERIFIED`, `ESTIMATED_BRACKET` (Binance: không có quảng cáo 5K, lấy trung bình hai mức gần nhất dưới/trên 5.000), `UNAVAILABLE`, `PARSER_ERROR`, `ACCESS_DENIED`.
Nguồn lỗi: `values = null`; giá lần thành công trước nằm trong `last_good` (status `HISTORICAL`), không bao giờ được đặt vào `values`. Một nguồn lỗi không ảnh hưởng nguồn khác.
`data/history.jsonl` chỉ thêm dòng khi giá của ít nhất một nguồn thay đổi.

## Lọc uy tín Binance
Chỉ xét quảng cáo của người đạt **tất cả**: là merchant Binance (`userType=merchant`), ≥ 1.000 lệnh trong 30 ngày, tỷ lệ hoàn thành 30 ngày ≥ 99%, tỷ lệ đánh giá tốt ≥ 95%. Sửa ngưỡng ở `REPUTATION` trong `src/parsers.mjs`.
Không ai đạt -> `UNAVAILABLE`, không lấy quảng cáo kém uy tín thay thế. `detail.skipped_higher_price` liệt kê quảng cáo giá cao hơn bị loại và lý do.

## Giả định còn phải xác minh
- Rapira: `amount` trong sổ lệnh tính bằng USDT (suy luận: nếu là RUB thì 24 mức không đủ 5.000 USDT). Sổ "mini" chỉ có ~24 mức.
- Rapira không trả thời điểm giá; dùng giờ lấy (`fetched_at`).
- VCB `DateTime` (tháng/ngày/năm) được hiểu là giờ Việt Nam.

## Chạy
```
npm test            # unit test, dữ liệu mẫu lấy từ lần gọi thật 09/12/2026
npm run fetch       # gọi 5 nguồn, ghi data/rates.json
```
