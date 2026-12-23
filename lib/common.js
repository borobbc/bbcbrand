// Общая логика магазина BBC BRAND для Cloudflare Pages Functions.
// Хранилище — база D1 (binding DB), одна таблица ключ → JSON.

export const COLORS = { black: ["Чёрный", "⚫"], white: ["Белый", "⚪"], navy: ["Тёмно-синий", "🔵"], red: ["Бордовый", "🔴"] };
export const ORDER = ["black", "white", "navy"];
export const CURRENCY = "₴";
export const CONTACT = "@bbcbrand";

const DEFAULT = () => ({
  products: Object.fromEntries(ORDER.map((k) => [k, { status: "out", drop_at: null, price: 499 }])),
  payment: `Реквизиты для оплаты пришлёт менеджер в Telegram ${CONTACT}.\nНапиши номер заказа.`,
  seq: 0,
  orders: [],
});

async function ensure(env) {
  if (!env.DB) throw new Error("Нет базы D1: добавь binding DB в настройках проекта");
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
}

export async function getKey(env, k) {
  await ensure(env);
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
  return row ? JSON.parse(row.v) : null;
}

export async function setKey(env, k, value) {
  await ensure(env);
  await env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, JSON.stringify(value)).run();
}

export async function load(env) {
  const d = DEFAULT();
  await ensure(env);
  // Set the new catalog prices once. Subsequent edits from the bot take precedence.
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k='state'").first();
  if (!row) return {...d, onyx499: true};
  const s = JSON.parse(row.v);
  const state = {...d, ...s, products: {...d.products, ...s.products}};
  if (!state.onyx499) {
    for (const key of ORDER) state.products[key].price = 499;
    state.onyx499 = true;
    const updated = await env.DB.prepare("UPDATE kv SET v=? WHERE k='state' AND v=?")
      .bind(JSON.stringify(state), row.v).run();
    if (!updated.meta.changes) return load(env);
  }
  return state;
}
export const save = (env, st) => setKey(env, "state", st);

export const now = () => Date.now();

export function eff(p) {
  if (p.drop_at && now() < p.drop_at) return "drop";
  if (p.drop_at && now() >= p.drop_at) return "in_stock";
  if (p.status === "preorder") return "preorder";
  return p.status === "in_stock" ? "in_stock" : "out";
}

export function publicState(st) {
  const products = {};
  for (const k of ORDER) {
    const p = st.products[k], e = eff(p);
    products[k] = { status: e === "drop" ? "out" : e, drop_at: e === "drop" ? p.drop_at : null, price: p.price ?? null, pre_note: e === "preorder" ? (p.pre_note || "") : "" };
  }
  return { now: now(), currency: CURRENCY, contact: CONTACT, payment: st.payment, card: st.card || null, products };
}

export const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, x-admin-secret" };

export const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });

export const priceTxt = (p) => (p.price ? `${String(p.price).replace(/\B(?=(\d{3})+(?!\d))/g, " ")} ${CURRENCY}` : "не задана");

const h = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmtDt = (ms) =>
  new Date(ms).toLocaleString("ru-RU", { timeZone: "Europe/Kyiv", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export const ORDER_ST = { new: "🆕 новый", paid: "💸 оплачен", sent: "📦 отправлен", cancel: "❌ отменён" };
export const PAY_ST = { review: "🧾 скрин оплаты на проверке", ok: "✅ оплата подтверждена", bad: "🚫 оплата отклонена" };

export function newToken(n = 20) {
  const abc = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => abc[x % abc.length]).join("");
}

// Публичный статус заказа для страницы отслеживания (без персональных данных)
// Промокоды: BBC15 — −15% на каждый заказ после первой оплаченной покупки (по номеру телефона)
export const PROMOS = { BBC15: { pct: 15, min_paid: 1 } };
export const phoneKey = (p) => String(p || "").replace(/\D/g, "").slice(-10);
export const isPaid = (o) => o.status === "paid" || o.status === "sent" || o.pay === "ok";
export function paidCount(st, phone) {
  const k = phoneKey(phone);
  if (k.length < 8) return 0;
  return (st.orders || []).filter((o) => o.status !== "cancel" && isPaid(o) && phoneKey(o.phone) === k).length;
}
// → { ok, code, pct, price, price_full } | { error }
export function checkPromo(st, code, phone, price) {
  const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
  const pr = PROMOS[c];
  if (!pr) return { error: "Такого промокода нет" };
  if (phoneKey(phone).length < 8) return { error: "Сначала укажи номер телефона — промокод привязан к нему" };
  const n = paidCount(st, phone);
  if (n < pr.min_paid) return { error: `${c} работает со второй покупки: на этот номер ещё нет оплаченных заказов` };
  const full = price ? Number(price) : null;
  return { ok: true, code: c, pct: pr.pct, paid: n, price_full: full, price: full ? Math.round(full * (100 - pr.pct) / 100) : null };
}

// Карта для оплаты: номер + получатель/банк (меняется в боте)
export function cleanCard(num, holder) {
  const d = String(num || "").replace(/\D/g, "").slice(0, 19);
  if (d.length < 12) return null;
  return { num: d.replace(/(\d{4})(?=\d)/g, "$1 "), holder: String(holder || "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60) };
}
export const fullPay = (o) => o.pay_mode === "full";

export function orderPublic(o) {
  return {
    id: o.id, status: o.status, pay: o.pay || (o.status === "paid" || o.status === "sent" ? "ok" : null),
    color: o.color, price_txt: o.price_txt, promo: o.promo || null, discount: o.discount || 0, price_full_txt: o.price_full_txt || null, delivery: o.delivery || "ua", prepay: o.prepay || 150, pay_mode: o.pay_mode || "prepay", pay_amount: o.pay_amount || null, preorder: !!o.preorder, receipts: o.receipts || 0,
    ttn: o.ttn || null, created: o.created, paid_at: o.paid_at || null, sent_at: o.sent_at || null, receipt_at: o.receipt_at || null,
  };
}

export function orderText(o) {
  const t = [
    `🧾 <b>Заказ ${h(o.id)}</b> · ${ORDER_ST[o.status] || o.status}`,
    `${COLORS[o.color][1]} MagSafe-картхолдер — ${COLORS[o.color][0]} · ${h(o.price_txt)}`,
    ...(o.promo ? [`🏷 Промокод <b>${h(o.promo)}</b> −${o.discount}%${o.price_full_txt ? " · было " + h(o.price_full_txt) : ""}`] : []),
    ...(o.preorder ? [`🕓 <b>Предзаказ</b> — отправить первым${o.pre_note ? " · " + h(o.pre_note) : ""}`] : []),
    "",
    `👤 ${h(o.last_name)} ${h(o.first_name)}`,
    `📞 <code>${h(o.phone)}</code>`,
  ];
  if (o.delivery === "eu") {
    t.push(fullPay(o) ? `🇪🇺 <b>Европа</b> · 💯 полная оплата ${h(o.price_txt)} + доставка (сумму доставки уточнить)` : `🇪🇺 <b>Европа</b> · предоплата от ₴${o.prepay || 390}`, `🌍 ${h(o.country)}, ${h(o.city)}, ${h(o.zip)}`, `🏠 ${h(o.address)}`);
  } else {
    t.push(fullPay(o) ? `🇺🇦 Украина · 💯 <b>полная оплата</b> ${h(o.price_txt)}` : `🇺🇦 Украина · предоплата ₴${o.prepay || 150}`, `🏙 ${h(o.city)}`, `📮 НП: ${h(o.np)}`);
  }
  if (o.pay && PAY_ST[o.pay]) t.push(PAY_ST[o.pay]);
  if (o.telegram) t.push(`✈️ ${h(o.telegram)}`);
  if (o.comment) t.push(`💬 ${h(o.comment)}`);
  if (o.receipts) t.push(`🧾 Скринов оплаты: ${o.receipts}`);
  if (o.ttn) t.push(`🚚 ТТН: <code>${h(o.ttn)}</code>`);
  t.push(`\n🕒 ${fmtDt(o.created)}`);
  return t.join("\n");
}

export function orderKeyboard(o) {
  const rows = [];
  if (o.status === "new") rows.push([{ text: "💸 Оплачен", callback_data: `os:${o.id}:paid` }, { text: "🚫 Отклонить оплату", callback_data: `oj:${o.id}` }]);
  if (o.status === "new" || o.status === "paid") rows.push([{ text: "📦 Отправлен + ТТН", callback_data: `ot:${o.id}` }]);
  if (o.status !== "cancel") rows.push([{ text: "❌ Отменить", callback_data: `os:${o.id}:cancel` }]);
  return { inline_keyboard: rows };
}

export async function tg(env, method, params) {
  if (!env.BOT_TOKEN) return { ok: false };
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}

export const adminIds = (env) => String(env.ADMIN_IDS || "").match(/-?\d+/g) || [];

// ---------------------------------------------------------------- NFC-метки
// Хранятся отдельным ключом "tags": { seq, total, items: { CODE: {n,color,created,first_scan,last_scan,scans} } }
export const TAG_ABC = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const normCode = (c) => String(c || "").toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 16);
export const fmtCode = (c) => (c.length === 8 ? c.slice(0, 4) + "-" + c.slice(4) : c);

export async function loadTags(env) {
  const t = (await getKey(env, "tags")) || {};
  return { seq: t.seq || 0, total: t.total || 500, items: t.items || {} };
}
export const saveTags = (env, t) => setKey(env, "tags", t);

export function newCode(items) {
  for (;;) {
    const a = crypto.getRandomValues(new Uint8Array(8));
    const c = Array.from(a, (x) => TAG_ABC[x % TAG_ABC.length]).join("");
    if (!items[c]) return c;
  }
}

export const tagPublic = (code, t, total) => ({
  ok: true, code: fmtCode(code), n: t.n, total, color: t.color, note: t.note || "", tier: t.tier || "", first_scan: t.first_scan || null, scans: t.scans || 0,
});

// Отправка файла в Telegram (multipart): sendPhoto / sendDocument
export async function tgForm(env, method, fields) {
  if (!env.BOT_TOKEN) return { ok: false, description: "no token" };
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v == null) continue;
    if (Array.isArray(v)) fd.append(k, v[0], v[1]);
    else fd.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  try {
    const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", body: fd });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}
