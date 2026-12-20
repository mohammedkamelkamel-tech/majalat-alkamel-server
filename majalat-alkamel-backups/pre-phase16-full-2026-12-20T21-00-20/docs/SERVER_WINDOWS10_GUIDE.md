# دليل السيرفر المحلي لمجلة الكامل على Windows 10 (المرحلة الثالثة)

هذا الدليل يوثّق عنوان الوصول، إعداد المنفذ، التشغيل التلقائي مع Windows 10، فحص حالة السيرفر، السجلات، والحماية.

---

## 1. عناوين الوصول الافتراضية

| الخدمة | العنوان الافتراضي |
|---|---|
| واجهة مجلة الكامل (المشتركين) | `http://10.10.10.10:8080` |
| صفحة فحص حالة السيرفر (مباشرة) | `http://10.10.10.10:8080/status` |
| لوحة الإدارة | `http://10.10.10.10:8080/admin` |
| إدارة وترتيب الأقسام | `http://10.10.10.10:8080/admin/sections` |
| فحص الحالة (JSON API) | `http://10.10.10.10:8080/api/status` |
| فحص الصحة المختصر (JSON API) | `http://10.10.10.10:8080/api/health` |

---

## 2. تغيير العنوان والمنفذ من ملف الإعدادات

الملف المركزي للإعدادات:
- عند التشغيل بـ Node.js: `config/server.config.json`
- عند التشغيل عبر `Alkamel-Magazine.exe`: ملف `server.config.json` بجانب ملف التشغيل.

```json
{
  "server": {
    "host": "10.10.10.10",
    "bindAddress": "10.10.10.10",
    "port": 8080,
    "autoFallbackBind": true,
    "maxConnections": 200,
    "keepAliveTimeoutMs": 65000
  }
}
```

- لتغيير المنفذ (مثلاً إلى `80` أو `9090`): عدّل قيمة `"port"` ثم أعد تشغيل السيرفر، وافتح المنفذ الجديد فقط في جدار حماية Windows عبر `scripts\setup-windows-network.bat`.
- إذا كان العنوان `10.10.10.10` مضبوطاً على بطاقة الشبكة المحلية، يستمع السيرفر عليه مباشرة؛ وإذا لم يكن مضبوطاً بعد، ينتقل تلقائياً بأمان إلى `0.0.0.0` (بسبب `autoFallbackBind: true`).

---

## 3. التشغيل التلقائي والإيقاف وإعادة التشغيل على Windows 10

توجد سكربتات جاهزة داخل مجلد `scripts\`:

1. **ضبط الآي بي الثابت `10.10.10.10` وفتح منفذ واحد فقط في جدار الحماية (شبكة خاصة/محلية فقط):**
   ```bat
   scripts\setup-windows-network.bat
   ```
2. **تفعيل التشغيل التلقائي عند إقلاع Windows 10 (حتى قبل تسجيل الدخول):**
   ```bat
   scripts\install-autostart.bat
   ```
   يُنشئ مهمة مجدولة باسم `AlkamelMagazineServer` بصلاحية `SYSTEM` مع إعادة تشغيل تلقائية عند أي توقف غير متوقع.
3. **التحكم الكامل (تشغيل / إيقاف / إعادة تشغيل / فحص الحالة / فتح السجلات):**
   ```bat
   scripts\server-control.bat
   ```
   أو مباشرة من سطر الأوامر:
   ```bat
   scripts\server-control.bat start
   scripts\server-control.bat stop
   scripts\server-control.bat restart
   scripts\server-control.bat status
   scripts\server-control.bat logs
   ```
4. **إلغاء التشغيل التلقائي:**
   ```bat
   scripts\uninstall-autostart.bat
   ```

---

## 4. نقاط الـ API الرئيسية (UTF-8 Arabic JSON + HTTP Range)

- `GET /api/health` — فحص صحة السيرفر والعنوان والمنفذ وقاعدة البيانات.
- `GET /api/status` — تقرير شامل (الشبكة، الأجهزة المتصلة، البثوث النشطة، الذاكرة، المكتبة، السجلات).
- `GET /api/public/config` — إعدادات الواجهة العامة والأخبار النشطة.
- `GET /api/library/sections` — الأقسام الرئيسية الظاهرة.
- `GET /api/library/browse?sectionId=&itemId=&q=&filter=&sort=` — تصفح هرمي، بحث عربي، وفرز.
- `GET /api/library/item/:id` — تفاصيل عنصر وسائط والحلقات المجاورة.
- `GET /api/library/article/:id` — قراءة نص المقالات بترميز UTF-8.
- `GET /api/stream/:id` و `GET /stream/item/:id` — بث الفيديو والصوت مع دعم كامل لـ **HTTP Range Requests (`206 Partial Content`, `416`, `HEAD`)** للتقديم والترجيع الفوري.
- `GET /api/media/:id` — عرض مباشر (Inline) للصور والفيديو والصوت والمستندات (`PDF`, `TXT`, صور).
- `GET /download/item/:id` — تحميل مباشر مع استكمال التحميل (`Accept-Ranges: bytes`).
- `POST /api/public/requests` / `/api/public/reports` / `/api/public/messages` — استقبال طلبات وبلاغات ورسائل المشتركين.

---

## 5. ملفات السجلات والأمان

- تُحفظ السجلات يومياً بترميز UTF-8 داخل مجلد `logs\`:
  - `logs\server-YYYY-MM-DD.log` (أحداث التشغيل والإيقاف والفحص التلقائي)
  - `logs\access-YYYY-MM-DD.log` (سجل الطلبات مع زمن الاستجابة وRange)
  - `logs\error-YYYY-MM-DD.log` (أخطاء الخادم ومحاولات الوصول الممنوعة)
- يتم تدوير الملفات تلقائياً عند بلوغ `5 MB` للحفاظ على مساحة القرص.
- **حماية المسارات والنظام:** يمنع السيرفر تلقائياً أي محاولة `Path Traversal` (`..` / `%2e%2e`) أو الوصول إلى `.env` أو `magazine.db` أو مجلدات نظام Windows (`C:\Windows`, `C:\Program Files`, `C:\Users`, `C:\ProgramData`, مسارات UNC/الأجهزة) أو هروب الروابط الرمزية (Symlinks)، ولا يفتح أي منافذ إضافية خارج المنفذ المحدد في الإعدادات.
