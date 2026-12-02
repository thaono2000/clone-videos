# AI Video Studio v1.0.0 — Local workspace

Ứng dụng local cho nội dung bạn có quyền tải và xử lý. Bản v1.0 nâng cấp trực tiếp từ Video Downloader v0.3.0; giữ nguyên thư mục video, cơ sở dữ liệu download và CLI. Web UI + API + persistent queue + AI subtitle + export.

## Yêu cầu (Mac Apple Silicon)

- macOS arm64, Node.js >=22.13, FFmpeg/FFprobe, Chromium Playwright.
- Python 3.12 để chạy MLX Whisper; Ollama chạy tại `127.0.0.1:11434` với model đã cài local. Không bắt buộc nếu chỉ download.
- RAM 18 GB: mặc định Whisper small + Qwen3 8B; một tác vụ AI tại một thời điểm. Model lớn sẽ dùng nhiều RAM hơn. Cần dung lượng cho model, video, file xuất và audio tạm.

## 1. Cài đặt lần đầu

Tắt bản cũ bằng Ctrl+C. Giải nén ZIP vào thư mục mới; không xóa thư mục `~/Downloads/video-downloader` chứa dữ liệu thật.

```bash
cd ~/Downloads
unzip ai-video-studio-v1.0.0.zip -d ai-video-studio-v1
cd ai-video-studio-v1/video-downloader
node -v
ffmpeg -version
npm install
npm run setup
```

Nếu thiếu Node hoặc FFmpeg: `brew install node ffmpeg`. Lệnh `npm run setup` cài Chromium tương ứng với version Playwright. Không copy `node_modules` từ bản cũ.

### Bật chức năng AI (tùy chọn)

```bash
brew install python@3.12
npm run setup:ai
brew install ollama
```

Mở Terminal riêng để chạy Ollama (nếu app Ollama đã chạy thì không cần chạy thêm server):

```bash
ollama serve
```

Mở Terminal khác:

```bash
ollama pull qwen3:8b
ollama list
```

Chọn model đã tải **local**. Ứng dụng chỉ gửi request đến loopback; không chọn cloud model hoặc cấu hình Ollama chuyển tiếp tới cloud nếu cần nội dung luôn ở máy. Lần nhận diện đầu tiên, MLX tải model Whisper từ Hugging Face. Sau khi có dependency và model, nhận diện/dịch local không cần API trả phí. Model không đảm bảo dịch chính xác mọi câu.

## 2. Chạy ứng dụng

```bash
npm run web
```

Mở http://127.0.0.1:4173. Giữ Terminal chạy. `PORT=4174 npm run web` nếu 4173 bị chiếm. Không mở port ra mạng ngoài. Bấm **Thư viện & AI Studio → Kiểm tra AI** để kiểm tra MLX/Ollama.

## 3. Dán link → tải → dịch → xuất

1. Tab **Tải video**: nhập URL trang video hoặc URL MP4/M3U8 được cung cấp hợp lệ.
2. Xác nhận có quyền tải và lưu. Tùy chọn **Tự động tạo phụ đề tiếng Việt và xuất MP4 sau khi tải** để nối download với AI Studio. Auto mode cố định tiếng Trung → tiếng Việt, Whisper small, Qwen3 8B, soft subtitle; bỏ chọn nếu muốn dùng cấu hình khác.
3. Chọn **Phân tích & tải tất cả** hoặc **Phân tích URL** rồi chọn tập. Nếu thiếu tập, hệ thống yêu cầu xác nhận danh sách trước khi tải.
4. Theo dõi download. Video thành công tự vào thư viện; nếu bật auto AI, tác vụ pipeline được tạo trên server (không cần giữ tab UI mở). AI chạy tuần tự, download có thể chạy song song.
5. Chuyển sang tab **Thư viện & AI Studio** để xem tiến độ, file SRT và MP4 đã xuất. Có thể hủy/thử lại tác vụ AI.

Download engine giữ nguyên cơ chế kiểm tra nguồn v0.3.0: không tự chọn playlist ngẫu nhiên, dừng khi bị từ chối quyền truy cập/DRM. Chưa xác minh end-to-end trên website thực tế của bạn; nếu báo AMBIGUOUS thì cần nguồn tải hợp lệ được cung cấp hoặc selector phù hợp, không cố vượt giới hạn. Tùy chọn auto không bỏ qua điều kiện kiểm tra này.

## 4. Video đã có sẵn / làm từng bước

Tab **Thư viện & AI Studio** liệt kê tối đa 1500 file video từ thư mục lưu (bỏ qua symlink, file part, file export).

- **Nhập file**: nhập đường dẫn tuyệt đối, ví dụ `/Users/you/Downloads/video.mp4`, xác nhận quyền xử lý. Tool kiểm tra video bằng ffprobe rồi copy vào `Imported/`.
- Cấu hình ngôn ngữ nguồn/đích, model Whisper, model Ollama, batch dịch và chế độ xuất.
- **Nhận diện**: FFmpeg tách WAV 16 kHz mono → MLX Whisper → SRT gốc. ASR chỉ hiển thị giai đoạn, không giả lập phần trăm chính xác.
- **Dịch**: Ollama dịch SRT gốc theo lô, giữ ID và timestamp, thêm ngữ cảnh từ các câu trước, xác thực đủ ID. Model có thể trả lỗi; retry chạy lại tác vụ. `auto` để ASR tự nhận diện; dịch dựa vào lời thoại và ngữ cảnh.
- **Xem / sửa SRT**: xem video (codec trình duyệt phải hỗ trợ), mở SRT gốc/đã dịch, nhập SRT từ file, sửa văn bản/timestamp, lưu và tải SRT. Có thể dùng SRT tự có để bỏ qua ASR. Preview track WebVTT tạo từ SRT.
- **Xuất MP4**: ưu tiên SRT đã dịch, nếu chưa có dùng SRT gốc. Soft subtitle có thể bật/tắt, copy video stream, audio AAC. Burn-in gắn cứng phụ đề, encode video bằng libx264, cần FFmpeg có filter `subtitles`/libass và font phù hợp.
- **Toàn bộ AI**: nhận diện → dịch → xuất; nếu output đã tồn tại, pipeline bỏ qua bước đó. **Xử lý tất cả kết quả** xếp hàng các video đang được lọc.
- Không tự ghi đè output. Nếu muốn đổi ngôn ngữ/model hoặc xuất lại sau khi sửa, di chuyển/đổi tên file SRT đã dịch và/hoặc file MP4 export cũ trước khi chạy lại bước tương ứng. Luôn giữ bản gốc. Chỉnh SRT không tự cập nhật MP4 đã xuất.

## 5. Thư mục dữ liệu

```text
~/Downloads/video-downloader/
├── Series-name-hash/
│   ├── episode-01.mp4
│   ├── episode-01.mp4.original.srt
│   ├── episode-01.mp4.translated.srt
│   ├── episode-01.mp4.studio-soft.mp4
│   └── episode-01.mp4.studio-burn.mp4   # nếu chọn burn
├── Imported/
└── .download-state/
    ├── history.sqlite       # lịch sử và download workspace v0.3
    └── studio.sqlite        # hàng đợi AI v1.0
```

`open ~/Downloads/video-downloader` để xem file. Khi mở lại, các download/AI chưa hoàn tất được khôi phục ở trạng thái chờ/thử lại; không tự khởi động tác vụ khi chưa xác nhận quyền. Khi Ctrl+C, download đang chạy được phép hoàn tất; AI đang chạy bị hủy, các tác vụ chờ có thể thử lại. Không chạy hai phiên bản cùng một thư mục dữ liệu đồng thời.

## 6. Xử lý lỗi

| Lỗi | Khắc phục |
|---|---|
| Chromium executable missing | `npm run setup` hoặc `npx playwright install chromium` |
| FFmpeg/ffprobe thiếu | `brew install ffmpeg` |
| MLX Whisper chưa cài | `brew install python@3.12` rồi `npm run setup:ai` |
| Ollama không kết nối | mở Ollama hoặc `ollama serve` |
| Ollama HTTP lỗi model | `ollama pull qwen3:8b`, kiểm tra `ollama list`, chọn đúng model local |
| Model trả sai ID / thiếu cue | giảm batch size hoặc đổi model, bấm thử lại |
| Không có âm thanh/không nhận diện được lời thoại | dùng SRT tự có; không tạo phụ đề giả |
| FFmpeg soft subtitle thất bại do codec | thử burn-in hoặc chuyển video nguồn sang H.264/AAC MP4 hợp lệ |
| Burn-in thiếu filter | `ffmpeg -filters | grep subtitles`; dùng bản FFmpeg có libass hoặc chọn soft |
| File tồn tại | không ghi đè; di chuyển output cũ nếu muốn tạo bản mới |
| AMBIGUOUS / RESTRICTED | kiểm tra trình phát hợp lệ hoặc phương thức tải chính thức; không vượt DRM/quyền truy cập |

## 7. Kiến trúc, kiểm thử và phạm vi

- `src/adapters`, `browser.js`, `download.js`: engine tải kế thừa v0.3.0.
- `src/web-service.js`: download manager + hook AI sau khi tải.
- `src/studio-service.js`: thư viện, hàng đợi AI và SQLite; `src/studio-engine.js`: ASR/dịch/xuất; `src/subtitles.js`: parser SRT, VTT, validate JSON dịch; `scripts/transcribe.py`: MLX Whisper.
- `src/web-server.js`: HTTP localhost, kiểm tra Host + token cho POST, range streaming video; `web/`: Web UI và AI Studio.
- `npm test`: test Node, FFmpeg thật và AI giả lập; browser tests tùy chọn: `VDL_BROWSER_TEST=1 npm test`. Xem `TEST-RESULTS.txt` và `BROWSER-TEST-NOTES.md`.
- Bản này **giữ Node HTTP + HTML/CSS/JS** để không phát sinh migration/build; không chuyển sang Vue/Vuetify/NestJS/TypeScript. Cập nhật tiến độ qua polling; không có SSE. Thư viện chưa có content hash dedup toàn bộ video, không có ASS editor chuyên sâu, OCR phụ đề cứng, voice dubbing hoặc resume download theo byte. Không có adapter riêng được chứng nhận cho từng website.
- ASR MLX và Ollama inference thật chưa được chạy trên môi trường kiểm thử Linux; cần smoke test trên Mac. FFmpeg export và logic queue được kiểm thử với video mẫu, không dùng phim thực tế.
- Chỉ xử lý nội dung hợp pháp mà bạn có quyền sử dụng. Không vượt xác thực/DRM, không cung cấp bảo đảm model bỏ qua mọi giới hạn nội dung.

Tham chiếu tích hợp: https://github.com/ml-explore/mlx-examples/tree/main/whisper ; https://docs.ollama.com/api/chat ; https://huggingface.co/mlx-community/whisper-small-mlx
