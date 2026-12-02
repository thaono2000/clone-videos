# Video Downloader v0.2 — Web UI

Ứng dụng quản lý tải video local cho macOS. Chỉ sử dụng với nội dung bạn có quyền lưu; không vượt DRM, CAPTCHA, paywall hay giới hạn truy cập. Không chuyển cookie đăng nhập sang FFmpeg.

## Cài đặt

1. Giải nén ZIP vào một thư mục mới để không ghi đè bản CLI cũ.
2. Mở Terminal, `cd` vào thư mục `video-downloader` chứa `package.json`.
3. Kiểm tra `node -v` (>=22.13), `ffmpeg -version`, `ffprobe -version`. Nếu thiếu: `brew install node ffmpeg`.
4. `npm install`
5. `npm run setup` (cài Chromium cho Playwright; có thể bỏ qua nếu dùng Google Chrome đã cài và chọn Chrome trong cấu hình).
6. `npm run web`
7. Mở `http://127.0.0.1:4173` trong Chrome/Safari. Giữ Terminal đang chạy.

Nếu cổng bận: `PORT=4174 npm run web`, mở `http://127.0.0.1:4174`.

## Sử dụng

- Nhập URL trang video hoặc URL MP4/M3U8 được phép tải. Xác nhận quyền tải, bấm **Phân tích URL**.
- Chọn tập từ danh sách. Nếu website không có liên kết tập phù hợp, tool chỉ nhận diện trang hiện tại; thử bỏ chọn chạy trình duyệt ẩn và cấu hình selector phù hợp rồi phân tích lại.
- Chọn 1–4 luồng tải (khuyến nghị 2), chọn số lần retry (mặc định 2). Bấm **Tải tập đã chọn**.
- Theo dõi trạng thái và thời lượng video đã xử lý. Thanh tổng là số tập hoàn tất / số tập đã chọn, không phải phần trăm byte.
- **Dừng hàng đợi** ngừng bắt đầu lượt mới; lượt đang chạy được phép hoàn tất. Chọn lại các tập chưa tải để chạy tiếp. Không tự nối lại file đang dở.
- Mở mục **Lịch sử tải** để xem file và kết quả; file đã tải thành công sẽ được bỏ qua khi chạy lại cùng nguồn và đường dẫn. Không ghi đè file khác.
- File mặc định ở `~/Downloads/video-downloader/<tên-series>-<hash>/episode-XX.mp4`. Mở Finder: `open ~/Downloads/video-downloader`.
- Ctrl+C để dừng máy chủ (đợi các lượt tải đang chạy hoàn tất).

## Cấu hình nâng cao

- Browser: Chromium hoặc Google Chrome đã cài; mỗi lần phân tích/tải mở phiên trình duyệt mới, không dùng cookie/profile cá nhân.
- Chờ media: 20 giây mặc định; tối đa 120 giây. Timeout tải: 900 giây mặc định.
- Episode selector: selector CSS của thẻ link từng tập. Mặc định engine nhận link `/drama/video/<id>/` cùng origin có nhãn tập; tùy website cần cấu hình.
- Open list selector: nút mở danh sách tập; Play selector: nút phát; Video selector: mặc định `video`.
- Nhiều playlist không xác định được tập đang phát: tool báo lỗi thay vì đoán. Không tự vượt giới hạn truy cập. Trình duyệt được tạo mới khi tải nên phân tích thành công không bảo đảm download thành công.
- Thay đổi URL hay cấu hình phân tích thì nhấn **Phân tích URL** lần nữa.

## Kiến trúc và kiểm thử

- `web/`: HTML/CSS/JavaScript thuần, không cần build frontend.
- `src/web-server.js`: HTTP server chỉ bind loopback, kiểm tra host và token cho POST.
- `src/web-service.js`: quản lý phân tích, danh sách tập, queue, retry, trạng thái, SQLite.
- `src/browser.js`, `core.js`, `download.js`: engine v0.1 tái sử dụng. `npm start` vẫn là CLI.
- `npm test`: chạy bộ test (bao gồm FFmpeg thực tế trên HLS tự tạo, API và queue). Node 22 có thể in ExperimentalWarning cho SQLite; không phải lỗi.

Giới hạn xác minh: đã kiểm thử backend và engine trên media local tự tạo; các bài test phát hiện tập dùng browser giả lập. Môi trường thử nghiệm chặn Chromium truy cập localhost theo chính sách quản trị, nên chưa kiểm thử giao diện end-to-end hoặc website thật. Node dependency Playwright cần được cài trên máy bạn. Không có Web UI public/server deployment, không có login hoặc đa người dùng. Chỉ chạy local và không proxy ra Internet. Khi website thay đổi cấu trúc hoặc nguồn không hỗ trợ tải, tool có thể cần cấu hình hoặc không hoạt động.
