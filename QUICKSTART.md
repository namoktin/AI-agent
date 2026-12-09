# CYBER AGENT PRO v6.1 — QUICKSTART GUIDE

Hướng dẫn khởi chạy nhanh Cyber Agent Pro theo 4 chế độ từ **không cần API key** đến **đầy đủ AI Agent + Google OAuth2 (Gmail/Calendar) + WhatsApp Meta Cloud API**.

---

## 1. Cài đặt & Khởi chạy Trợ lý Cá nhân Cục bộ (KHÔNG CẦN API KEY)

Trợ lý cá nhân cục bộ (Task, Note, Reminder, Morning Briefing) chạy hoàn toàn độc lập với `GEMINI_API_KEY` (`0` LLM token):

```bash
npm install
node server.js
```

Kiểm tra ngay khi **chưa có `.env` hoặc không đặt `GEMINI_API_KEY`**:

```bash
# Thêm việc cần làm
curl -X POST http://127.0.0.1:3000/api/assistant/tasks \
  -H "Content-Type: application/json" \
  -d '{"title":"Review v6.1 release","priority":"high"}'

# Tạo ghi chú
curl -X POST http://127.0.0.1:3000/api/assistant/notes \
  -H "Content-Type: application/json" \
  -d '{"title":"Checklist","content":"Backup before deploy"}'

# Tạo nhắc nhở
curl -X POST http://127.0.0.1:3000/api/assistant/reminders \
  -H "Content-Type: application/json" \
  -d '{"message":"Standup meeting at 09:00"}'

# Xem bản tin buổi sáng (Morning Briefing)
curl http://127.0.0.1:3000/api/assistant/briefing

# Kiểm tra trạng thái tích hợp ngoài (trung thực, không bịa)
curl http://127.0.0.1:3000/api/assistant/integrations
```

Dữ liệu cục bộ được lưu tại `memory/personal_assistant/store.json` (đã có trong `.gitignore`, không commit vào repo).

---

## 2. Kết nối Gmail & Google Calendar thật (Google OAuth2)

Hệ thống **không bao giờ bịa email hay sự kiện lịch**. Khi chưa kết nối OAuth thật, mọi endpoint `/api/google/*` trả mã `GOOGLE_OAUTH_NOT_CONFIGURED`.

### Bước 1: Tạo Google Cloud OAuth Client
1. Truy cập **Google Cloud Console**: https://console.cloud.google.com/
2. Tạo Project mới (hoặc chọn Project hiện có).
3. Vào **APIs & Services → Library**, tìm và bấm **Enable** cho cả 2 API:
   - **Gmail API**
   - **Google Calendar API**
4. Vào **APIs & Services → OAuth consent screen**:
   - Chọn **External** (nếu dùng tài khoản Gmail cá nhân).
   - Điền App name, User support email, Developer contact email.
   - Thêm 2 scope read-only:
     - `https://www.googleapis.com/auth/gmail.readonly`
     - `https://www.googleapis.com/auth/calendar.readonly`
   - Ở mục **Test users**, thêm chính địa chỉ Gmail của bạn (bắt buộc khi app ở chế độ Testing).
5. Vào **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URIs: thêm chính xác:
     `http://127.0.0.1:3000/api/google/callback`
     (nếu đổi `PORT`, cập nhật lại cổng tương ứng).
6. Sao chép **Client ID** và **Client Secret**.

### Bước 2: Điền biến môi trường trong `.env` (KHÔNG commit `.env`)
Sao chép `.env.example` thành `.env` và điền:

```env
GOOGLE_CLIENT_ID=your_google_client_id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REDIRECT_URI=http://127.0.0.1:3000/api/google/callback
```

### Bước 3: Ủy quyền OAuth2 & Đọc dữ liệu thật
1. Khởi động lại `node server.js`.
2. Mở trình duyệt truy cập: `http://127.0.0.1:3000/api/google/auth`
3. Đăng nhập Google và chấp thuận quyền đọc Gmail + Calendar.
4. Google sẽ chuyển hướng về `/api/google/callback`. Server tự đổi `code` lấy `access_token` + `refresh_token` và lưu cục bộ tại `memory/oauth/google_tokens.json` (file quyền `0600`, nằm trong `.gitignore`, **không bao giờ commit lên Git**).
5. Kiểm tra & sử dụng:
   - `GET /api/google/status` — kiểm tra trạng thái kết nối & thời hạn token
   - `GET /api/google/gmail/inbox?maxResults=10` — đọc hộp thư đến thật (tự động refresh token khi hết hạn)
   - `GET /api/google/calendar/today` — đọc lịch sự kiện hôm nay thật (tự động refresh token khi hết hạn)

---

## 3. Kết nối Nhắn tin WhatsApp (Meta Cloud API)

Kênh nhắn tin duy nhất được tích hợp trong v6.1 là **WhatsApp via Meta Cloud API** (`POST /api/assistant/message`). Nếu thiếu biến môi trường, API trả mã `MESSAGE_NOT_CONFIGURED` (`sent: false`), **không giả lập gửi thành công**.

### Cấu hình Meta Cloud API
1. Truy cập https://developers.facebook.com/apps/ → tạo app loại **Business** → thêm sản phẩm **WhatsApp**.
2. Trong mục **WhatsApp → API Setup**, lấy:
   - **Access Token** (nên tạo System User Permanent Token cho production)
   - **Phone Number ID**
3. Điền vào `.env`:

```env
WHATSAPP_TOKEN=your_meta_whatsapp_access_token
PHONE_NUMBER_ID=your_whatsapp_phone_number_id
WHATSAPP_API_VERSION=v21.0
```

4. Gửi tin nhắn (chỉ gửi tới số người nhận hợp lệ đã được đồng ý):

```bash
curl -X POST http://127.0.0.1:3000/api/assistant/message \
  -H "Content-Type: application/json" \
  -d '{"to":"+84901234567","text":"Nhắc nhở: họp lúc 09:00"}'
```

---

## 4. Chế độ AI Agent Đầy đủ (Gemini + ACAE + Harness²)

Để dùng `/api/v2/execute` cho tác vụ suy luận, lập trình, ACAE và Harness², thêm khóa Gemini vào `.env`:

```env
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.5-flash-lite
TTS_PROVIDER=google
```

Chạy kiểm thử tự động (luôn đặt `TTS_PROVIDER=google` để không tốn credit ElevenLabs):

```bash
TTS_PROVIDER=google node tests/run_all_tests.js
```
