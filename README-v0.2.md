# Web UI v0.2.0

Xem [WEB-GUIDE.md](WEB-GUIDE.md) để cài đặt và dùng giao diện web (`npm run web`). Phần CLI v0.1 bên dưới vẫn sử dụng được.

# Local Video Downloader — v0.1.0

CLI local cho macOS (Node.js + Playwright + FFmpeg + SQLite). Chỉ sử dụng với video bạn sở hữu hoặc được phép tải/lưu. Không đăng nhập tự động, không vượt CAPTCHA/paywall/DRM, không lấy cookie, không chuyển header xác thực hoặc tự lấy khóa giải mã. HLS AES-128 tiêu chuẩn chỉ được FFmpeg xử lý nếu tài nguyên và khóa thông thường được máy chủ cung cấp hợp lệ; lỗi truy cập sẽ dừng hàng đợi mới. Không giả định rằng xem được video đồng nghĩa được phép tải.

## 1. Cài đặt macOS

Giải nén, mở Terminal tại thư mục `video-downloader`:

```sh
brew install node ffmpeg
node -v          # >=22.13.0 (Node 24 LTS khuyến nghị)
npm install
npm run setup   # cài Chromium của Playwright
npm test
```

Có thể dùng Chrome có sẵn bằng `--chrome` (không cần cài Chromium nếu chỉ dùng chế độ này). SQLite dùng `node:sqlite`, không cần cài server hoặc module native ngoài. Node 22 có thể in ExperimentalWarning, đây không phải lỗi.

## 2. Sử dụng

Thay URL mẫu bằng URL nội dung được phép lưu. Với trang có các liên kết tập dạng `/drama/video/<id>/` và nhãn `第1集`, `Episode 1` hoặc `Tập 1`, CLI nhận diện tập từ DOM. Dùng `--discover-only` kiểm tra trước khi tải.

```sh
node src/cli.js 'https://example.com/drama/video/123/' --authorized --discover-only --chrome
node src/cli.js 'https://example.com/drama/video/123/' --authorized --chrome --concurrency 2
```

Tải tập hiện tại / chọn khoảng tập:

```sh
node src/cli.js 'https://example.com/drama/video/123/' --authorized --chrome --single
node src/cli.js 'https://example.com/drama/video/123/' --authorized --chrome --from 2 --to 5
```

URL HLS/MP4 trực tiếp được phép tải (không cần browser):

```sh
node src/cli.js 'https://example.com/public/video.m3u8' --authorized --title 'My video'
```

Nếu website có cấu trúc khác, truyền selector CSS cho liên kết tập, nút mở danh sách, nút phát hoặc video. Các selector dưới đây **chỉ là ví dụ**, cần khớp DOM thực tế:

```sh
node src/cli.js 'https://example.com/series/123' --authorized --chrome \
  --open-list '.episodes-toggle' --episode-selector '.episodes a[href]' \
  --play-selector '.play-button' --video-selector 'video.main-player'
```

```sh
node src/cli.js --history
node src/cli.js --help
```

Có thể thay thư mục bằng `--output ~/Movies/my-downloads` (dùng cùng thư mục khi xem lịch sử). `--headless` chạy ẩn; nên dùng chế độ có cửa sổ lần đầu. Mặc định: tải đồng thời 2 tập (tối đa 4), thử lại 2 lần nếu lỗi mạng tạm thời, chờ phát hiện video 20 giây, timeout tải 900 giây/tập/lần.

## 3. Cấu trúc & hoạt động

```text
src/cli.js         CLI, orchestration, retry và tiến độ
src/browser.js     Playwright, DOM tập, xác định URL trình phát
src/core.js        SQLite, queue, chuẩn hóa tên, lựa chọn playlist
src/download.js    kiểm tra HLS, chạy FFmpeg/FFprobe, publish file
 test/              kiểm thử logic và FFmpeg HTTP/HLS local
```

```text
URL -> Discover episodes -> Worker pool (2 mặc định)
                              |-> trang tập -> media URL -> FFmpeg
                              |-> trang tập -> media URL -> FFmpeg
                              +-> SQLite history + MP4 files
```

File lưu ở `~/Downloads/video-downloader/<series>-<hash>/episode-01.mp4`. Hash tránh trùng series. Khi chạy lại cùng chế độ/danh sách và tên/thư mục, file đã hoàn tất và còn tồn tại sẽ được bỏ qua. File tồn tại nhưng thiếu lịch sử thành công sẽ không bị ghi đè. Chế độ `--single` có thể tạo thư mục khác so với tải series nếu bắt đầu từ tập khác tập đầu. URL media chỉ tồn tại trong bộ nhớ; DB không lưu URL có token. Không copy token vào log hoặc gửi cho người khác.

FFmpeg stream copy (không mã hóa lại), chọn video và audio đầu tiên nếu có; không tải phụ đề hoặc audio bổ sung. File tạm được kiểm tra bằng FFprobe trước khi công bố MP4. Tiến độ là thời gian video đã xử lý, chưa phải % tổng dung lượng. Lỗi mạng tạm thời retry với backoff, còn 401/403/429/451 hoặc dấu hiệu DRM sẽ dừng nhận job mới (job đã bắt đầu có thể hoàn tất). Nếu tắt cưỡng bức, có thể còn file `.part.mp4`; chạy lại sẽ bắt đầu từ đầu, không tiếp tục file dở. Không chạy nhiều CLI song song vào cùng thư mục.

## 4. Giới hạn và xử lý sự cố

- Đây là CLI MVP, chưa có GUI, chưa hỗ trợ các trang chỉ chuyển tập qua JavaScript mà không có link. Không hỗ trợ livestream, DASH, DRM hoặc website cần chuyển cookie/authorization từ browser sang FFmpeg.
- Nếu browser tải trước nhiều playlist, tool ưu tiên `currentSrc` của thẻ video, chỉ fallback khi có duy nhất một URL media phù hợp. Nếu player dùng `blob:` và có nhiều playlist, tool dừng thay vì chọn bừa. Cấu hình `--video-selector` hoặc dùng Chrome nếu trình phát native HLS hỗ trợ; không đảm bảo mọi player tương thích.
- Nếu không có danh sách tập, tool chỉ xử lý trang hiện tại. Dùng `--discover-only` kiểm tra danh sách; có thể cần `--open-list` và `--episode-selector`.
- Nếu bị từ chối truy cập, không tự thử cách khác để vượt giới hạn. Chỉ tiếp tục khi website cho phép tải.
- Đã kiểm thử 7 test tự động trên Node 22.16 và FFmpeg 7.1.5, gồm tải HLS VOD tự tạo qua HTTP local, kiểm tra file, SQLite, queue, chặn 403 và nhận diện dấu hiệu DRM trong playlist. Chưa chạy tích hợp Playwright do npm không có dependency trong cache môi trường kiểm thử; chưa xác nhận tải trọn series trên website thật. Không có package-lock vì không thể resolve dependency offline. Khi chạy `npm install`, npm sẽ tạo lockfile; nên commit lockfile sau khi kiểm thử trên máy.
