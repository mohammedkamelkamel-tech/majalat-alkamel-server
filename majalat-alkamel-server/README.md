# مجلة الكامل — خادم الوسائط والمجلة المحلية (Windows LAN)

مشروع سيرفر وموقع ويب عربي (RTL) مستقل بالكامل يعمل على نظام Windows عبر **Node.js + Express + better-sqlite3** على المنفذ **8080** ويرتبط بجميع واجهات الشبكة المحلية (`0.0.0.0`) لتقديم المحتوى لجميع الأجهزة (الهواتف، الشاشات الذكية، الحواسيب) عبر المتصفح.

يمكن تشغيل المشروع بطريقتين:
- **الطريقة الأسهل (بدون تثبيت Node.js):** تحميل الحزمة الجاهزة `Alkamel-Magazine-Windows-x64` من **GitHub Actions Artifacts** وتشغيل `setup-and-run.bat` بنقرة واحدة.
- **الطريقة التقليدية (عبر Node.js و PM2):** تشغيل `server.js` مباشرة على سيرفر Windows.

## المكونات الرئيسية
- `server.js` — خادم Express، قاعدة بيانات SQLite المدمجة، بث الفيديو/الصوت عبر **HTTP Range Requests**، التحميل المباشر `/download/:id`، لوحة الإدارة المحمية، ومحرك **الفحص التلقائي للمجلدات (Auto-Scan)** مع دعم صيغ `mp4, mkv, avi, mov, mp3, apk, zip, rar, iso, exe` وغيرها.
- `public/index.html` — بوابة **مجلة الكامل** (مضمّنة تلقائياً داخل `Alkamel-Magazine.exe`).
- `public/admin.html` — لوحة تحكم المدير (مضمّنة تلقائياً داخل `Alkamel-Magazine.exe`).
- `setup-and-run.bat` — تشغيل بنقرة واحدة: يفتح المنفذ `8080` في جدار حماية Windows ثم يشغّل `Alkamel-Magazine.exe` مباشرة.
- `start-magazine.bat` — تشغيل سريع (يشغّل `Alkamel-Magazine.exe` تلقائياً إن وُجد، أو `node server.js` في وضع المصدر).
- `firewall-setup.bat` — ملف مستقل لفتح المنفذ `8080` في جدار حماية Windows بصلاحية المسؤول.
- `ecosystem.config.cjs` — ملف إعدادات **PM2** للتشغيل المستمر 24/7 على Windows.

---

## 1. التحميل والتشغيل الجاهز بدون Node.js (عبر GitHub Actions)
عند رفع المشروع إلى مستودع GitHub، يعمل ملف `.github/workflows/build-windows-exe.yml` تلقائياً ويبني ملف `Alkamel-Magazine.exe` لنظام Windows 64-bit:

1. افتح تبويب **Actions** في مستودعك على GitHub واختر آخر تشغيل ناجح لسير عمل **Build Alkamel Magazine Windows EXE**.
2. حمّل الحزمة الجاهزة **`Alkamel-Magazine-Windows-x64`** وفك ضغطها في أي مجلد على سيرفر Windows (مثل `D:\Alkamel-Magazine`).
3. انقر نقراً مزدوجاً على **`setup-and-run.bat`** — سيطلب إذن المسؤول مرة واحدة لفتح المنفذ `8080` في جدار الحماية ثم يبدأ تشغيل `Alkamel-Magazine.exe` فوراً.
4. تُحفظ قاعدة البيانات (`data\majalat_alkamel.db`) والبوسترات (`posters\`) ومجلد الوسائط الافتراضي (`media\`) وملف `.env` تلقائياً بجانب `Alkamel-Magazine.exe`، بينما تُقرأ الواجهة من داخل الملف التنفيذي دون أي تعديل.

*(لبناء الملف التنفيذي يدوياً على جهاز Windows مثبّت عليه Node.js 18: نفّذ `npm install` ثم `npm run build:exe` لتوليد `dist\Alkamel-Magazine.exe`.)*

---

## 2. التشغيل المباشر عبر Node.js على Windows
1. ثبّت **Node.js 18 LTS**.
2. لأول مرة فقط، افتح موجه الأوامر (CMD) داخل مجلد `majalat-alkamel-server` ونفّذ `npm install`.
3. انقر نقراً مزدوجاً على `start-magazine.bat` لتشغيل الخادم فوراً.
4. افتح الموقع من أي جهاز على نفس الشبكة عبر العنوان الظاهر في الشاشة (مثل `http://192.168.1.10:8080`)، وافتح لوحة المدير على `/admin.html`.

## 3. التشغيل المستمر عبر PM2 (يعمل بالخلفية ويعيد التشغيل تلقائياً)
افتح **PowerShell** أو **CMD** داخل مجلد المشروع ونفّذ:
```powershell
npm install
pm2 start server.js --name alkamel-magazine
pm2 save
```
*(في حال لم يكن PM2 مثبّتاً مسبقاً على Windows، ثبّته أولاً عبر: `npm install -g pm2 pm2-windows-startup` ثم `pm2-startup install`)*
للمراقبة لاحقاً: `pm2 status` أو `pm2 logs alkamel-magazine` أو `pm2 restart alkamel-magazine`.

## 4. السماح بالمنفذ 8080 في جدار حماية Windows يدوياً
شغّل **firewall-setup.bat** أو نفّذ في **CMD / PowerShell كمسؤول (Run as Administrator)**:
```cmd
netsh advfirewall firewall add rule name="Alkamel Magazine" dir=in action=allow protocol=TCP localport=8080
```
