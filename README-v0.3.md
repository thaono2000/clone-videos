# Video Downloader v0.3.0 — Smart Detection

## Cài đặt mới (macOS)

1. Dừng server bản cũ với Ctrl+C. Không xóa thư mục `~/Downloads/video-downloader` (chứa video và SQLite). Giải nén bản mới vào thư mục riêng.
2. Mở Terminal trong thư mục `video-downloader` đã giải nén. Node.js >=22.13, FFmpeg/FFprobe và Chromium cần được cài. Nếu thiếu Node hoặc FFmpeg: `brew install node ffmpeg`.
3. Chạy:

```bash
npm install
npm run setup
npm run web
```

4. Mở http://127.0.0.1:4173. Giữ Terminal chạy. Kiểm tra dòng trạng thái môi trường. Nếu báo thiếu Chromium headless shell, chạy lại `npx playwright install chromium`.

## Cách dùng

- Nhập URL trang có video mà bạn được phép tải. Xác nhận quyền tải.
- Bấm **Phân tích & tải tất cả** để phân tích và tự khởi động hàng đợi nếu danh sách không có cảnh báo. Hoặc bấm **Phân tích URL** để chọn tập trước khi tải.
- Nếu danh sách báo thiếu tập, không tự tải tất cả. Kiểm tra trang gốc, thử cấu hình `Episode selector` trỏ tới nhóm nút/link tập hoặc chọn **Chỉ tập hiện tại**. Chỉ xác nhận tải danh sách thiếu nếu thực sự muốn tải các tập đã nhận diện.
- Nếu `AMBIGUOUS`, ứng dụng không chọn ngẫu nhiên một playlist. Có thể dùng `Video selector` để chỉ rõ phần tử video đang hoạt động, tắt headless để xem trạng thái, hoặc nhập URL tải MP4/M3U8 chính thức được cung cấp cho tập đó qua nút Đặt URL tải chính thức. Sau đó Thử lại. Không hỗ trợ lấy khóa DRM, vượt paywall, hoặc bỏ qua hạn chế truy cập.
- `Tạm dừng` chỉ tạm ngừng lấy tác vụ mới; các tác vụ đã bắt đầu vẫn tiếp tục. `Hủy` chỉ dành cho tập đang chờ. `Dừng hàng đợi` không khởi động tập mới; chờ tập đang xử lý kết thúc.
- `Thử lại tập lỗi` hoặc `Thử lại` từng dòng; phải xác nhận quyền tải. Khi bị chặn do DRM hoặc HTTP 401/403/429/451, tool không tự thử lại.
- File đầu ra: `~/Downloads/video-downloader/`. Tiến độ phần trăm chỉ hiện khi trình phát báo thời lượng hợp lệ; nếu không có, hiển thị thời lượng đã xử lý.
- Hàng đợi dùng URL trang không có query được lưu trong SQLite; khi khởi động lại cần xác nhận quyền tải và bấm thử lại. URL media ký số, URL tải trực tiếp và URL gán thủ công không được lưu để khôi phục. Không tự tiếp tục các lượt tải sau khởi động lại. Một số danh sách mới (ví dụ nút JS) có thể tạo thư mục đầu ra khác với v0.2; dữ liệu cũ không bị xóa hoặc ghi đè.

## Kiểm thử

```bash
npm test
VDL_BROWSER_TEST=1 npm test
```

Lệnh thứ hai chạy thêm hai test Chromium, cần đã cài Playwright/Chromium. Test dùng nội dung video tổng hợp; không kiểm tra website bên thứ ba. `TEST-RESULTS.txt` là kết quả bộ test mặc định; `BROWSER-TEST-NOTES.md` ghi kết quả kiểm thử browser thực tế.

## Phạm vi bản này

- Giữ Node HTTP server và HTML/CSS/JS từ v0.2 để cập nhật trực tiếp, không cần migration framework.
- Adapter registry: direct và generic; không có adapter đặc thù đã được xác minh cho website cụ thể. Generic phát hiện link và button có ngữ cảnh danh sách tập, hỗ trợ DOM động, so sánh tổng số tập, nguồn media của player và nguồn chính thức.
- SQLite lưu history và workspace có điều kiện; queue có pause/resume, cancel waiting, retry, progress polling, mã lỗi, phát hiện trùng nguồn theo đường dẫn (không phải hash nội dung file). API chỉ bind loopback.
- Chưa triển khai Vue/NestJS, SSE, hủy ngay tiến trình FFmpeg đang chạy, quản lý thư viện nâng cao, AI phụ đề/dịch, tự động xử lý mọi loại player. Với MSE/blob không có URL tải rõ ràng, kết quả có thể vẫn là AMBIGUOUS.
- Không có package-lock được tạo trong môi trường này; npm install sẽ tạo trên máy bạn.
