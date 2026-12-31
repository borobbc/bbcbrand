import { cleanCard, load, save, json, CORS, now, loadTags, saveTags, newCode, normCode, COLORS } from "../../lib/common.js";

// Пульт для бота: наличие, таймеры, цены, реквизиты и статусы заказов.
export const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });

export async function onRequestPost({ request, env }) {
  if (!env.ADMIN_SECRET || request.headers.get("x-admin-secret") !== env.ADMIN_SECRET) return json({ error: "forbidden" }, 403);
  let b;
  try { b = await request.json(); } catch (e) { return json({ error: "bad json" }, 400); }

  try {
    if (String(b.action || "").startsWith("tag")) return await tagAction(env, b);
    if (b.action === "stats") {
      const st = await load(env); const tg = await loadTags(env);
      const items = Object.values((tg && tg.items) || {});
      const orders = (st.orders || []).map((o) => ({
        id: o.id, created: o.created, color: o.color, price: o.price ?? null, price_full: o.price_full_txt ? parseInt(String(o.price_full_txt).replace(/\D/g, ""), 10) || null : null,
        status: o.status, pay: o.pay || null, promo: o.promo || null, discount: o.discount || 0, preorder: !!o.preorder,
        delivery: o.delivery || "ua", city: String(o.city || o.country || "").slice(0, 40), receipts: o.receipts || 0,
      }));
      const products = Object.fromEntries(Object.entries(st.products || {}).map(([k, p]) => [k, { price: p.price ?? null, status: p.status }]));
      return json({ ok: true, now: now(), currency: "₴", orders, products, tags: { total: items.length, checked: items.filter((t) => t.first_scan).length, scans: items.reduce((a, t) => a + (t.scans || 0), 0) } });
    }
    const st = await load(env);
    let changed = false;

    if (b.action === "product") {
      const p = st.products[b.color];
      if (!p) return json({ error: "bad color" }, 400);
      if (b.status === "in" || b.status === "out") { p.status = b.status === "in" ? "in_stock" : "out"; p.drop_at = null; }
      if (b.status === "preorder") { p.status = "preorder"; p.drop_at = null; }
      if ("pre_note" in b) p.pre_note = String(b.pre_note || "").replace(/[<>]/g, "").trim().slice(0, 80);
      if ("drop_at" in b) { p.drop_at = b.drop_at ? Number(b.drop_at) : null; if (p.drop_at) p.status = "out"; }
      if ("price" in b) p.price = b.price ? Math.max(0, parseInt(b.price, 10)) || null : null;
      changed = true;
    } else if (b.action === "card") {
      if (b.clear) st.card = null;
      else { const c = cleanCard(b.num, b.holder); if (!c) return json({ error: "Проверь номер карты" }, 400); st.card = c; }
      changed = true;
    } else if (b.action === "payment") {
      st.payment = String(b.text || "").slice(0, 1500);
      changed = true;
    } else if (b.action === "order") {
      const o = (st.orders || []).find((x) => x.id === b.id);
      if (!o) return json({ error: "order not found" }, 404);
      if (b.status) o.status = b.status;
      if (b.status === "paid") { o.pay = "ok"; o.paid_at = now(); }
      if (b.status === "sent") { if (!o.pay || o.pay === "review") o.pay = "ok"; o.sent_at = now(); }
      if (["ok", "bad", "review"].includes(b.pay)) { o.pay = b.pay; if (b.pay === "ok") { o.paid_at = now(); if (o.status === "new") o.status = "paid"; } }
      if (b.ttn) o.ttn = String(b.ttn).slice(0, 40);
      changed = true;
    } else if (b.action !== "get") {
      return json({ error: "unknown action" }, 400);
    }

    if (changed) await save(env, st);
    return json({ ok: true, now: now(), state: st });
  } catch (e) {
    return json({ error: String(e.message || e) }, 500);
  }
}

// NFC-метки: создать, список, сменить цвет, сбросить проверки, удалить, тираж
async function tagAction(env, b) {
  const tags = await loadTags(env);
  const code = normCode(b.code);
  const t = code ? tags.items[code] : null;
  let tag = null;
  const taken = (n, except) => Object.entries(tags.items).some(([c, v]) => v.n === n && c !== except);
  const parseN = (v) => { const n = parseInt(String(v ?? "").replace(/\D/g, ""), 10); return n >= 1 && n <= 9999999 ? n : null; };
  const TIERS = ["standard", "mentor", "elite"];
  const cleanTier = (v) => (TIERS.includes(String(v || "").toLowerCase()) ? String(v).toLowerCase() : "");
  const cleanNote = (v) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60);
  // счётчик всегда считается по сохранённым меткам: удалили последнюю — номер освобождается
  const lastN = () => Object.values(tags.items).reduce((m, v) => (v.n <= tags.total && v.n > m ? v.n : m), 0);
  const nextN = () => { let n = lastN() + 1; while (taken(n)) n += 1; return n; };
  if (b.action === "tag_new") {
    if (!COLORS[b.color]) return json({ error: "bad color" }, 400);
    let n;
    if (b.n !== undefined && b.n !== null && b.n !== "") {
      n = parseN(b.n);
      if (!n) return json({ error: "номер должен быть от 1 до 9999999" }, 400);
      if (taken(n)) return json({ error: `номер ${n} уже занят` }, 409);
    } else {
      n = nextN();
    }
    const c = newCode(tags.items);
    tags.items[c] = { n, color: b.color, note: cleanNote(b.note), tier: cleanTier(b.tier), created: now(), first_scan: null, last_scan: null, scans: 0 };
    tag = { code: c, ...tags.items[c] };
  } else if (b.action === "tag_total") {
    tags.total = Math.max(1, Math.min(100000, parseInt(b.total, 10) || 500));
  } else if (["tag_color", "tag_reset", "tag_del", "tag_get", "tag_num", "tag_note", "tag_tier"].includes(b.action)) {
    if (!t) return json({ error: "tag not found" }, 404);
    if (b.action === "tag_num") {
      const n = parseN(b.n);
      if (!n) return json({ error: "номер должен быть от 1 до 9999999" }, 400);
      if (taken(n, code)) return json({ error: `номер ${n} уже занят` }, 409);
      t.n = n;
    }
    if (b.action === "tag_note") t.note = cleanNote(b.note);
    if (b.action === "tag_tier") t.tier = cleanTier(b.tier);
    if (b.action === "tag_color") {
      if (!COLORS[b.color]) return json({ error: "bad color" }, 400);
      t.color = b.color;
    }
    if (b.action === "tag_reset") { t.first_scan = null; t.last_scan = null; t.scans = 0; }
    if (b.action === "tag_del") delete tags.items[code];
    else tag = { code, ...t };
  } else if (b.action !== "tags") {
    return json({ error: "unknown action" }, 400);
  }
  tags.seq = lastN();
  if (!["tags", "tag_get"].includes(b.action)) await saveTags(env, tags);
  const list = Object.entries(tags.items).map(([code, v]) => ({ code, ...v })).sort((a, z) => z.n - a.n);
  return json({ ok: true, now: now(), tag, tags: { seq: tags.seq, next: nextN(), total: tags.total, count: list.length, items: list } });
}
