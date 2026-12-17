# Gold Hunter Server — Live Day Trading

## راه‌اندازی
1. `cp .env.example .env`
2. در `.env` حداقل `TWELVEDATA_API_KEY` را قرار بده.
3. `npm install`
4. `npm start`

## داده زنده
منبع پیش‌فرض XAU/USD: TwelveData.

- `GET /api/market/quote?symbol=XAU/USD`
- `GET /api/market/ohlc?symbol=XAU/USD&timeframe=15M&limit=200`
- `GET /api/signal`

`/api/signal` به‌صورت زنده 15M/1H/4H/Daily را می‌گیرد و Entry/Trigger/SL/TP/R:R/Invalidation/Obstacles و BUY/SELL/WAIT تولید می‌کند.

## خبر
اگر `FINNHUB_API_KEY` تنظیم شود، خبرهای پرریسک نزدیک، ورود خودکار را مسدود می‌کنند. نبود کلید خبر باعث توقف بازار نمی‌شود؛ فقط news gate در دسترس نیست.

## Telegram
`TELEGRAM_BOT_TOKEN` و `TELEGRAM_CHAT_ID` را برای ارسال هشدار تنظیم کن. روت `/api/alerts/check` برای Cron خارجی قابل فراخوانی است.

## نکته
کلیدها را در `.env` قرار بده و `.env` را در GitHub آپلود نکن.


## نسخه اصلاح‌شده — نکات مهم
- کندل‌های زنده‌ی 15M/1H/4H/Daily تا قبل از بسته‌شدن وارد تحلیل نمی‌شوند.
- زمان کندل‌های Twelve Data صریحاً UTC تفسیر می‌شود.
- انتخاب Trigger بین فرصت‌های فعال بر اساس Quality، هم‌جهتی تایم‌فریم‌ها، مومنتوم، حدضرر و R:R رتبه‌بندی می‌شود؛ ترتیب تعریف توابع تعیین‌کننده نیست.
- بک‌تست فقط از کندل‌های بسته‌شده‌ی تایم‌فریم بالاتر استفاده می‌کند و ورود را در Open کندل 15M بعدی شبیه‌سازی می‌کند.
- موتور فاندامنتال FRED اکنون CPI/Core CPI/PCE/Core PCE را بر مبنای شتاب نرخ سالانه، به‌علاوه نرخ بهره، بیکاری، Payroll، بازده 10Y و رشد دستمزد بررسی می‌کند. آخرین مقدار هر شاخص با تاریخ مشاهده نمایش داده می‌شود؛ این داده‌ها پیش‌بینی بازار نیستند.
- مسیر `/api/calendar` بازنویسی شده است. Alpha Vantage در این مسیر آخرین مقدار واقعی را می‌دهد، نه تقویم رویدادهای آینده یا Forecast.
- محل ذخیره سیگنال‌های رهگیری‌شده با `SIGNAL_STORE_PATH` قابل تنظیم است. برای ماندگاری بعد از دیپلوی در Render یا سرویس ابری، این مسیر باید روی Persistent Disk متصل‌شده قرار بگیرد.

### متغیرهای محیطی جدید/مهم
- `FRED_API_KEY`: دسترسی به داده‌های فاندامنتال FRED.
- `ECONOMIC_CALENDAR_API_KEY` یا `ALPHAVANTAGE_API_KEY`: کلید Alpha Vantage برای مقادیر واقعی تقویم.
- `SIGNAL_STORE_PATH`: مسیر فایل تاریخچه سیگنال‌ها؛ نمونه: `/var/data/gold-hunter/tracked-signals.json`.

### محدودیت بک‌تست
هزینه‌ی Spread، Commission و Slippage هنوز در نتایج کسر نمی‌شود؛ خروجی بک‌تست باید قبل از استفاده عملی با هزینه‌های واقعی حساب/کارگزار دوباره ارزیابی شود. داده تاریخی لحظه‌ای FRED/News نیز در این بک‌تست در دسترس نیست و خنثی فرض می‌شود.

- Confidence در خروجی «امتیاز کیفیت ابتکاری» است، نه احتمال آماری برد؛ تا زمان کالیبراسیون Out-of-sample نباید به‌عنوان win probability خوانده شود.
- بک‌تست امکان کسر هزینه رفت‌وبرگشت را دارد: `BACKTEST_SPREAD_USD` (اسپرد کامل)، `BACKTEST_SLIPPAGE_USD` (اسلیپیج هر سمت)، و `BACKTEST_COMMISSION_USD_PER_OUNCE` (کمیسیون رفت‌وبرگشت به‌ازای هر اونس). اگر هر سه صفر باشند، هزینه معامله کسر نمی‌شود.
