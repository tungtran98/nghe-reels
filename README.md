# Nghe Reels

Web app (PWA) phát lại phần tiếng của các reels đã tải về: đọc chậm, lặp lại, phát lần lượt, điều khiển từ màn hình khoá và tai nghe. Chạy không cần mạng sau lần mở đầu tiên.

## Cài trên iPhone

1. Mở `https://tungtran98.github.io/nghe-reels/` bằng Safari.
2. Nút Chia sẻ → **Thêm vào Màn hình chính**.
3. Mở app từ biểu tượng trên Màn hình chính (không mở trong Safari) để dữ liệu và chế độ không mạng hoạt động.

## Dùng

- **+ Thêm reels**: chọn video hoặc file âm thanh (`.mp4`, `.mov`, `.m4a`, `.mp3`) từ Ảnh hoặc Tệp (OneDrive, iCloud Drive…). File được lưu trong app, không gửi đi đâu.
- **Chế độ phát**: lần lượt tất cả, lặp 1 reel, lặp cả danh sách.
- **Tốc độ** 0,5x–1x, giữ nguyên cao độ giọng.
- **Mỗi reel phát N lần**, có thể nghỉ vài giây giữa các lần để nói theo; tuỳ chọn lần đầu đọc tốc độ thường.
- **Hẹn giờ tắt** 15–90 phút.
- Màn hình khoá và tai nghe: phát/dừng, reel tiếp, reel trước.

Dữ liệu chỉ nằm trên máy. Xoá app khỏi Màn hình chính sẽ xoá cả danh sách.

## Cấu trúc

| File | Vai trò |
|---|---|
| `index.html`, `style.css` | Giao diện |
| `app.js` | Lưu file vào IndexedDB, danh sách phát, lặp, tốc độ, khoảng nghỉ (clip im lặng), hẹn giờ, Media Session |
| `sw.js` | Service worker cache-first; đổi `CACHE` khi sửa bất kỳ file nào để máy nhận bản mới |
| `manifest.webmanifest`, `icons/` | Thông tin cài lên Màn hình chính |

Không có bước build. Chạy thử trên máy: `npx http-server . -p 8790` rồi mở `http://localhost:8790`.
