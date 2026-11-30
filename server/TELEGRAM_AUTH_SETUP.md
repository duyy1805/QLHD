# Thiết lập OTP Telegram cho Z76

1. Tạo bot bằng `@BotFather`, lưu token ở backend; không đưa token vào frontend hoặc Git.
2. Chạy migration `migrations/20261109_telegram_otp.sql.example` trên database đang được `db.js` sử dụng.
3. Khai báo biến môi trường:

```dotenv
TELEGRAM_BOT_TOKEN=bot-token-tu-BotFather
TELEGRAM_BOT_USERNAME=ten_bot_khong_co_dau_at
TELEGRAM_WEBHOOK_SECRET=chuoi-ngau-nhien-chi-gom-chu-so-gach-duoi-gach-ngang
TELEGRAM_WEBHOOK_URL=https://nodeapi.z76.vn/auth/telegram/webhook
```

4. Khởi động lại backend rồi đăng ký webhook:

```powershell
npm run telegram:webhook
```

Webhook bắt buộc dùng HTTPS. Reverse proxy phải chuyển nguyên header
`X-Telegram-Bot-Api-Secret-Token` tới Node. Không log bot token, OTP hoặc access token.

Sau khi triển khai, vào **Admin → Xác thực Telegram**, bật một tài khoản thử nghiệm,
đăng nhập bằng tài khoản đó và mở link bot để liên kết. Kiểm tra OTP đúng, OTP sai,
gửi lại, hết hạn và reset liên kết trước khi bật cho tài khoản chính thức.

Admin cấu hình số điện thoại Telegram riêng cho từng tài khoản tại **Admin → Xác thực
Telegram** rồi mới bật OTP. Khi liên kết lần đầu, bot yêu cầu người dùng bấm **Chia sẻ
số điện thoại**. Backend chỉ chấp nhận contact thuộc chính Telegram đang chat và số
điện thoại phải khớp với số admin đã cấu hình. Một Telegram ID đã từng gắn với tài
khoản ERP khác không được dùng lại cho tài khoản mới. Sau lần liên kết này, OTP được
gửi tự động tới chat Telegram đã xác nhận.
