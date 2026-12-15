# AI Video Studio v1.0.0 — Local workspace

Ứng dụng local cho nội dung bạn có quyền tải và xử lý. Bản v1.0 nâng cấp trực tiếp từ Video Downloader v0.3.0; giữ nguyên thư mục video, cơ sở dữ liệu download và CLI. Web UI + API + persistent queue + AI subtitle + export + lồng tiếng local.

## Ubuntu x86_64

Dùng Node.js từ 22.13 và Python 3.11–3.13. Các lệnh dưới đây dành cho Ubuntu 24.04 với Python 3.12. Chạy ở thư mục repo. Nếu muốn dùng NVIDIA, kiểm tra `nvidia-smi` và `nvcc --version` trước khi cài. Bộ cài không thay driver hệ thống.

```bash
sudo apt update
sudo apt install -y build-essential git curl ffmpeg libsndfile1 python3-venv python3-dev
npm install
npm run setup:ubuntu
npm run web:fast
```

Mở [Studio](http://127.0.0.1:4173). Cài thêm trình duyệt bằng `npm run setup` nếu cần tải video từ web. Nếu dùng bản Python riêng, chạy `PYTHON_BIN=python3.12 npm run setup:ubuntu`. Có thể cài lại từng phần bằng `setup:ai`, `setup:dubbing`, `setup:speakers` hoặc `setup:voxcpm` qua npm.

### Khi cần tự động phân vai và dịch

- Để phân vai, chấp nhận điều khoản [Pyannote Community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) rồi chạy `.speaker-venv/bin/hf auth login`. Không ghi token vào repo. Nếu đã có SRT tiếng Việt và chỉ cần lồng một giọng thì có thể bỏ qua bước phân vai.
- Để dịch, cài và khởi động [Ollama](https://ollama.com/download/linux) rồi chạy `npm run setup:ollama` để tải Qwen3 8B. Bỏ qua nếu đã có phụ đề dịch.
- Chọn mẫu giọng bạn có quyền sử dụng và nhập đúng lời trong mẫu. Kiểm tra vai, thời gian và lời thoại trước khi xuất. Với dự án từ Mac, chuyển các nhân vật đã cố định MLX 4-bit sang Auto hoặc 8-bit.

### GPU 6 GB và kiểm thử

- Bắt đầu với Whisper small, VoxCPM2 Fast (GGUF Q8, 5 bước) và `npm run web:fast`. Mỗi bước AI dùng một tiến trình riêng. Khi xuất, worker giữ model cho các câu trong cùng lượt và lưu tối đa tám mẫu đã mã hóa trong RAM. Tránh `web:warm` khi VRAM hạn chế.
- Bộ cài chọn Torch CUDA 12.6 khi `nvidia-smi` thấy GPU. Để tăng tốc VoxCPM2 cần thêm CUDA Toolkit có `nvcc`. Nếu thiếu, bộ cài tự động build VoxCPM2 cho CPU. Sau khi cài Toolkit, chạy `STUDIO_DEVICE=cuda npm run setup:voxcpm` để yêu cầu build GPU và kiểm tra runtime. Hai file [GGUF](https://huggingface.co/DennisHuang648/VoxCPM2-GGUF) khoảng 3,55 GB được xác minh SHA-256. Repo dùng [llama.cpp-omni](https://github.com/tc-mb/llama.cpp-omni) ở bản cố định và biên dịch cục bộ.
- Bấm **Kiểm tra AI** để xem thiết bị của Whisper và VoxCPM2. Nếu thiếu VRAM, thử `STUDIO_GPU_LAYERS=8 npm run web:fast` (mặc định 16 lớp BaseLM) hoặc `STUDIO_TTS_DEVICE=cpu npm run web:fast`. Để chạy hoàn toàn trên CPU, đặt `STUDIO_DEVICE=cpu` trước cả lệnh cài và lệnh chạy. Chế độ tự động có thể thử lại trên CPU khi CUDA lỗi. Khi yêu cầu `cuda` rõ ràng, lỗi sẽ được báo.
- `npm run test:ubuntu` dùng dữ liệu tổng hợp để kiểm tra Demucs, Whisper, ECAPA, VoxCPM2, việc dùng lại mẫu giọng và MP4 H.264/AAC. Cần FFmpeg có bộ lọc `flite`. Lần đầu có thể mất vài phút để tải model và chạy thử. Kiểm tra này không đánh giá chất lượng giọng, phân vai hay bản dịch.
- `npm run check:ai` đọc trạng thái mà không khởi động lại hàng đợi. Lệnh có thể trả mã 1 nếu chưa chạy suy luận thật cho đủ engine, chưa có Ollama hoặc chưa đăng nhập Pyannote. Dùng `npm run test:voxcpm` để kiểm tra riêng quá trình tạo giọng và ghép MP4.

## Yêu cầu (Mac Apple Silicon)

- macOS arm64, Node.js >=22.13, FFmpeg/FFprobe, Chromium Playwright.
- Python 3.12 để chạy MLX Whisper; Ollama chạy tại `127.0.0.1:11434` với model đã cài local. Không bắt buộc nếu chỉ download.
- RAM 18 GB: mặc định Whisper small + Qwen3 8B; một tác vụ AI tại một thời điểm. Model lớn sẽ dùng nhiều RAM hơn. Cần dung lượng cho model, video, file xuất và audio tạm.

## Tăng tốc xuất MP4 trên Mac

Sau khi cài môi trường AI, dừng server cũ rồi chạy một trong hai lệnh tại thư mục repo.

- `npm run web` tự dùng NumPy khi có, kiểm tra định dạng WAV trước khi gọi FFmpeg và căn thời lượng trong lúc tạo câu tiếp theo.
- `npm run web:fast` bật thêm ba tối ưu cho lồng tiếng nhiều nhân vật. Tập sau có thể bắt đầu tạo giọng khi tập trước đã kiểm tra xong và đang ghép MP4. VoxCPM2 có thể dùng lại đặc trưng của cùng một mẫu giọng trong một lượt chạy. Whisper lưu kết quả theo đúng đoạn PCM và phiên bản model để hỗ trợ xuất lại.

Cả hai lệnh giữ nguyên model, số bước tạo giọng, ngưỡng kiểm tra và bước giải mã đầu ra. Mặc định hệ thống ghi các câu cần nghe lại vào báo cáo. Để ngăn xuất khi kiểm tra giọng lỗi hoặc còn câu cần duyệt, chạy `STUDIO_POSTCLONE_STRICT=1 npm run web:fast`. Không chạy hai server trên cùng dữ liệu SQLite.

Sau khi hoàn tất ba tập, chạy `npm run dub:timings` để đọc kết quả ba lần xuất gần nhất từ cơ sở dữ liệu mặc định. Dùng `npm run dub:timings -- --batch <ID> --count 3` để giới hạn trong một lô. Trường `elapsedSeconds` tính từ lúc bắt đầu xuất đến khi tạo xong MP4 cuối, bao gồm khoảng chờ. `activeSeconds` loại các khoảng không có tập nào đang xuất và chỉ tính một lần phần chạy song song. Báo cáo không tính thời gian tạo phụ đề, phân tích và duyệt trước khi xuất. Với dữ liệu cũ thiếu mốc thời gian hoặc lô chưa đủ số tập, trường `totals` sẽ là `null`.

Có thể chạy `npm run dub:benchmark:audio` để đo riêng bước căn thời lượng và trộn WAV bằng âm thử trong thư mục tạm. Xem [cách đo và các tùy chọn thử nghiệm](native/README.md#measuring-exports) trước khi bật thêm tính năng.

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

### Cài toàn bộ môi trường AI local

```bash
brew install python@3.12
npm run setup:all
```

Lệnh này cài MLX Whisper, Demucs, Pyannote + SpeechBrain, VoxCPM2 MLX và Ollama; đồng thời tải Qwen3 8B chạy local. Model Whisper, Demucs và VoxCPM2 tải trọng số ở lần dùng đầu. Không có API AI trả phí.

Pyannote Community-1 yêu cầu bạn chấp nhận điều khoản model trên Hugging Face. Sau đó đăng nhập tại Terminal, không dán token vào giao diện hoặc chat:

```bash
hf auth login
```

Ollama được khởi động thành service bởi setup. Để kiểm tra trạng thái package, model, runtime và inference riêng biệt:

```bash
npm run check:ai
```

Nếu cần cài riêng: `npm run setup:ai`, `setup:dubbing`, `setup:speakers`, `setup:voxcpm`, hoặc `setup:ollama`. Chỉ model Ollama local được dùng; ứng dụng gọi `127.0.0.1`.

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
- **Tự động lồng tiếng nhiều speaker**: chọn video hoặc đánh dấu nhiều video rồi bấm **Tự động lồng tiếng tất cả**. Khi không đánh dấu video, nút chạy trên danh sách đang lọc. Hệ thống tách lời/nhạc bằng Demucs, dùng Pyannote Community-1 (gồm exclusive diarization) và MLX Whisper word timestamps để căn lời thoại, rồi giữ tối đa năm mẫu ứng viên mỗi speaker. Điểm mẫu xét thời lượng, VAD, chồng lấn, nhiễu, clipping, transcript, ngôn ngữ và độ dài lời. Timeline phân biệt HIGH, MEDIUM và LOW; MEDIUM cần xác nhận, LOW/overlap cần xem lại. Khóa transcript ứng viên gồm speaker ID và candidate ID để `c00` ở các speaker khác nhau không dùng nhầm transcript. Hàng đợi batch hiển thị tiến độ theo từng video; có thể tạm dừng sau job đang chạy rồi tiếp tục, còn từng tập vẫn qua bước review riêng.
- Khi có từ hai mẫu sạch trở lên, bấm **So sánh tối đa 3 mẫu tốt nhất** để tạo preview trong một lượt nạp VoxCPM2, chấm ECAPA theo lô và nhận diện lại tiếng Việt bằng Whisper. Gợi ý kết hợp chất lượng mẫu, độ khớp transcript và cosine; nó chưa được hiệu chuẩn và không đánh giá độ tự nhiên, nên nghe cả mẫu gốc lẫn clone trước khi duyệt. Mẫu có cảnh báo chỉ được thử sau khi xác nhận đã nghe và chấp nhận cảnh báo.
- Chỉ sau khi xác nhận quyền phù hợp cho các giọng được chọn mới bấm **Tiếp tục tạo video**. VoxCPM2 được load một lần trong tiến trình và nhận cả reference audio lẫn transcript chính xác; cache phân biệt profile, audio mẫu, transcript và câu đích. Preview clone có đối chiếu ECAPA xuyên ngôn ngữ để tham khảo và vẫn cần nghe xác nhận. Ollama được unload sau dịch để giảm áp lực RAM. Bản Việt được căn timestamp, xử lý chồng câu, trộn với nhạc nền đã tách, chuẩn hóa mức âm và ghép video. File mới có hậu tố `.studio-dub.mp4`; video gốc không bị sửa.
- Nếu chọn **Giọng tổng hợp macOS (không clone)** trước khi xếp job, tất cả câu sẽ dùng chung một giọng máy. Đây là lựa chọn tường minh; lỗi VoxCPM2 không tự chuyển sang giọng này.
- **Thư viện giọng** thuộc nhóm video trong cùng thư mục. ECAPA chỉ gợi ý độ tương đồng; nó không tự coi speaker ID ở tập khác là cùng người. Ghép profile cần bạn xác nhận. Có thể nghe thử giọng clone, đổi tên nhân vật, thu hồi quyền (xóa mẫu/cache), hoặc mở timeline của video đã hoàn tất để sửa và tạo lại riêng một câu.
- **Clone một giọng** vẫn còn cho quy trình thủ công cũ: cung cấp một mẫu giọng và transcript. Đây là lựa chọn riêng, không ảnh hưởng chế độ tự động multi-speaker.
- Với câu dịch quá dài, hãy rút gọn nội dung trong timeline trước khi tiếp tục. Engine không tăng tốc quá 1.5x trong chế độ tự động.
- MLX-Audio 0.6.8 dùng đồng thời `ref_audio` và `ref_text` trong chế độ voice cloning. Ứng dụng ghi lại hash và xác nhận hai trường đã được truyền vào model; điểm ECAPA chỉ mang tính chẩn đoán và không thay thế việc nghe thử.
- **Chọn model clone**: Fast dùng 4-bit/5 bước; Quality dùng 8-bit/7 bước; Adaptive mặc định 4-bit/7 bước. Có thể đặt 4-bit hoặc 8-bit riêng cho speaker ở màn hình duyệt. Một worker chạy tuần tự từng model và giải phóng model trước khi nạp model tiếp theo. Cache audio bao gồm ID model, hash reference audio, transcript và tham số inference; cache không dùng chung giữa 4-bit và 8-bit. Không tự chuyển model khi inference lỗi.
- **Hybrid speaker alignment**: pipeline vẫn lấy subtitle làm trục chính. Các câu không có lượt nói hoặc độ phủ thấp được Whisper chạy lại trên audio gốc và vocals đã tách; timeline dùng word overlap, transcript similarity, diarization, ECAPA và energy-based VAD làm bằng chứng bổ sung. Mọi mâu thuẫn hạ xuống LOW và không tự xác nhận. VAD năng lượng chỉ là tín hiệu hỗ trợ, không thay thế nghe review. Các đề xuất MEDIUM đều được phân tích; ECAPA bỏ qua đoạn dưới 0,8 giây.
- **Ground truth thủ công**: từng cue có nhãn riêng `speaker`, `overlap`, `no_speech`, `unclear` hoặc `untracked`, độc lập với mapping sản xuất. Nghe audio gốc, gán nhãn và đánh dấu đã review; HIGH cũng cần nhãn thủ công. Cue `no_speech` đã được người duyệt xác nhận sẽ không sinh lời thoại. Xuất JSON chỉ bật khi mọi cue đã được phân loại. Accuracy là exact match trên cue một-speaker; các nhãn overlap/không rõ được thống kê riêng, không tính như speaker đúng.
- **Nhất quán giữa tập**: profile thuộc series theo thư mục. Khi có ít nhất hai profile đã duyệt, cùng tên nhân vật và chất lượng từ 50/100, ứng dụng tính centroid ECAPA làm gợi ý. Local speaker ID không được dùng làm ID series; đối chiếu centroid hoặc embedding chỉ điền lựa chọn đề xuất và vẫn cần người dùng bấm ghép profile.
- **Giới hạn nghiệm thu**: báo cáo HIGH/MEDIUM/LOW là confidence nội bộ, không phải độ chính xác trên nhãn thủ công. Chỉ công bố accuracy sau khi có timeline được người gán nhãn và chạy đánh giá đối chiếu. Chưa coi lồng tiếng toàn tập là hoàn tất nếu câu nào còn chưa xác nhận, chất lượng giọng chưa được nghe, hoặc kiểm tra audio/video chưa đạt.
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
│   ├── episode-01.mp4.studio-burn.mp4   # nếu chọn burn
│   └── episode-01.mp4.studio-dub.mp4    # nếu lồng tiếng Việt
├── Imported/
└── .download-state/
    ├── history.sqlite       # lịch sử và download workspace v0.3
    ├── studio.sqlite        # queue, checkpoint, voice profiles, consent và engine checks
    ├── dubbing/jobs/        # intermediate audio và speaker review assets
    └── voice-library/       # mẫu giọng, preview đã clone
```

Đặt các tập cùng một series vào cùng thư mục để thư viện profile được dùng làm gợi ý giữa các tập. Mỗi profile vẫn cần người dùng ghép/xác nhận. `open ~/Downloads/video-downloader` để xem video. Khi mở lại, các tác vụ AI dở dang có thể thử lại từ file trung gian còn tồn tại; không tự khởi động. Khi thu hồi profile, mẫu tham chiếu và cache audio theo profile bị xóa. Các video gốc và video đã xuất không bị xóa. Không chạy hai phiên bản cùng một thư mục dữ liệu đồng thời.

## 6. Xử lý lỗi

| Lỗi | Khắc phục |
|---|---|
| Chromium executable missing | `npm run setup` hoặc `npx playwright install chromium` |
| FFmpeg/ffprobe thiếu | `brew install ffmpeg` |
| MLX Whisper chưa cài | `brew install python@3.12` rồi `npm run setup:ai` |
| Ollama không kết nối | mở Ollama hoặc `ollama serve` |
| Ollama HTTP lỗi model | `ollama pull qwen3:8b`, kiểm tra `ollama list`, chọn đúng model local |
| Demucs chưa cài | chạy `npm run setup:dubbing` theo hệ điều hành |
| VoxCPM2 chưa cài | `brew install python@3.12` rồi `npm run setup:voxcpm`; cần Apple Silicon |
| Pyannote / ECAPA chưa cài | `npm run setup:speakers` |
| Pyannote báo chưa đăng nhập | chấp nhận model terms rồi chạy `hf auth login`; token được đọc từ local Hugging Face cache |
| Model hiển thị chưa download / chưa inference | `npm run check:ai`; Whisper, Demucs và VoxCPM2 tải model khi lần đầu chạy; READY chỉ sau inference thành công |
| Không tìm được mẫu speaker sạch | dùng timeline ghép speaker với profile đã duyệt hoặc xử lý video thủ công; không có mẫu 5 giây sạch thì hệ thống không tự clone |
| Chưa có mẫu giọng | chọn **Giọng Linh**, hoặc nhập file sạch 5–15 giây và lời thoại mẫu chính xác |
| Không thấy giọng Linh | kiểm tra giọng tiếng Việt trong System Settings → Accessibility → Spoken Content / System Voice |
| Lồng tiếng báo cue quá dài | rút gọn câu dịch trong SRT để khớp thời lượng cue rồi thử lại |
| Model trả sai ID / thiếu cue | giảm batch size hoặc đổi model, bấm thử lại |
| Không có âm thanh/không nhận diện được lời thoại | dùng SRT tự có; không tạo phụ đề giả |
| FFmpeg soft subtitle thất bại do codec | thử burn-in hoặc chuyển video nguồn sang H.264/AAC MP4 hợp lệ |
| Burn-in thiếu filter | `ffmpeg -filters | grep subtitles`; dùng bản FFmpeg có libass hoặc chọn soft |
| File tồn tại | không ghi đè; di chuyển output cũ nếu muốn tạo bản mới |
| AMBIGUOUS / RESTRICTED | kiểm tra trình phát hợp lệ hoặc phương thức tải chính thức; không vượt DRM/quyền truy cập |

## 7. Kiến trúc, kiểm thử và phạm vi

- `src/adapters`, `browser.js`, `download.js`: engine tải kế thừa v0.3.0.
- `src/web-service.js`: download manager + hook AI sau khi tải.
- `src/studio-service.js`: SQLite queue, checkpoint, profile/consent và phục hồi; `src/auto-dub.js`: điều phối Demucs → Pyannote/ECAPA → Whisper/Ollama → review → VoxCPM2 → mux; `src/speakers.js`: mapping, overlap, ECAPA ranking và cache key.
- `scripts/speaker_pipeline.py`: diarization, chọn mẫu và embedding; `scripts/create_dub_audio.py`: worker VoxCPM2 dùng một model cho mỗi batch job, cue cache, time-fit và crossfade; `src/ai-health.js`: phân biệt package, model cache, runtime và inference đã chạy.
- `src/web-server.js`: HTTP localhost, kiểm tra Host + token cho POST, range streaming video; `web/`: Web UI và AI Studio.
- `npm test`: unit/integration với AI worker giả và FFmpeg thật; Python helpers: `npm run test:python`; real Qwen, Demucs, Whisper, ECAPA và FFmpeg với fixture tổng hợp: `npm run test:ai-local`; VoxCPM2 zero-shot riêng: `npm run test:voxcpm`; browser tests: `VDL_BROWSER_TEST=1 npm test`.
- Active Speaker Detection tùy chọn: `npm run setup:asd`, sau đó `.venv/bin/python scripts/run_active_speaker.py --video <video-được-phép.mp4> --start 300 --duration 60`. Kết quả là face track ẩn danh; ánh xạ track sang nhân vật vẫn cần xác nhận bằng hình ảnh và âm thanh.
- Bộ công cụ thử nghiệm dubbing: `npm run dub:diagnose -- --job <JOB_ID> --out /tmp/review.json` đọc checkpoint để phân tích lý do MEDIUM/LOW; `npm run dub:speaker-first -- --job <JOB_ID> --language zh --audio source --authorized --out /tmp/speaker-first.json` chạy ASR thử nghiệm theo speaker; `npm run dub:benchmark -- --reference <WAV> --transcript-file <TXT> --target-file <TXT> --out /tmp/clone-ab --authorized` so sánh VoxCPM2 4-bit/8-bit; `npm run dub:score -- ...` đo ECAPA và Whisper. Dữ liệu report/audio có thể chứa nội dung riêng tư, nên giữ ngoài repo. Speaker-first chưa tham gia dịch/xuất video và không tự duyệt ánh xạ. Xem cách chạy và kết quả đo tại [docs/DUBBING-LAB.md](docs/DUBBING-LAB.md) và [docs/BENCHMARKS.md](docs/BENCHMARKS.md).
- Bản này **giữ Node HTTP + HTML/CSS/JS**; Node quản lý hàng đợi, Python child process chạy inference local. Cập nhật tiến độ qua polling; không có SSE. Cả lồng tiếng thủ công một giọng và chế độ automatic multi-speaker đều có sẵn.
- `docs/MULTI-SPEAKER-DUBBING.md` ghi rõ kiến trúc, migration, model lifecycle, quyền và giới hạn. `docs/BENCHMARKS.md` ghi kết quả đã đo riêng cho Qwen, Demucs, Whisper, ECAPA, VoxCPM2 zero-shot và FFmpeg trên M3.
- Kiểm thử hybrid mới nhất trên episode được phép xử lý: Pyannote exclusive trả 3 speaker/138 turns; Whisper tạo 548 word timestamps. Trong 137 câu, kết quả là 49 HIGH, 62 MEDIUM và 26 LOW; đây là confidence nội bộ, chưa phải accuracy đối chiếu nhãn người. Pipeline chạy lại 25 câu yếu trên audio gốc và vocals, phân tích VAD trên 86 câu review và bổ sung ECAPA cho các đoạn đủ dài; không tự xác nhận câu nào. Worker clone production tạo 4 câu tiếng Việt theo reference có transcript, 2 bằng 4-bit và 2 bằng 8-bit; Whisper khớp 4/4 câu. Bản preview 36 giây có H.264/AAC và giải mã FFmpeg không lỗi. Đây chưa phải bản lồng tiếng toàn tập: 88 câu MEDIUM/LOW cần người duyệt, và chất lượng clone chưa có điểm nghe người. Xem số đo cùng giới hạn tại `docs/BENCHMARKS.md`.
- Trạng thái tập 1 sau `episode-quality-v2`: job `d3cad060-ccd9-4ae1-b738-eaa2b8123d43` có 111 cue, 27 HIGH / 27 MEDIUM / 57 LOW, 52 quality review đang chờ và 15 speaker chưa gán. So sánh 137→111 cue không chứng minh mất 26 câu. TalkNet-ASD đã chạy MPS trên đoạn 20–75 giây để tạo track ẩn danh; chưa có mapping người thật và chưa xuất MP4 lồng tiếng toàn tập. Báo cáo và SRT review cục bộ nằm trong `asr-translation-fix-test/` (thư mục bị ignore); xem `docs/BENCHMARKS.md` để biết kết quả thực đo.
- Chỉ xử lý nội dung hợp pháp mà bạn có quyền sử dụng. Không vượt xác thực/DRM, không cung cấp bảo đảm model bỏ qua mọi giới hạn nội dung.

Tham chiếu tích hợp: https://github.com/ml-explore/mlx-examples/tree/main/whisper ; https://docs.ollama.com/api/chat ; https://huggingface.co/mlx-community/whisper-small-mlx
