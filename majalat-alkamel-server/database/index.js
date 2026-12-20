'use strict';

/**
 * مجلة الكامل — طبقة قاعدة البيانات (Database Layer)
 * تعزل محرك SQLite النقي (sql.js / WASM) ونظام النسخ الاحتياطي والاستعادة
 * عن منطق السيرفر والواجهة لتسهيل التوسع والتشغيل الدائم دون إنترنت.
 */
module.exports = {
  ...require('../lib/db'),
  ...require('./backup')
};
