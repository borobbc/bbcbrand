import { checkPromo, load, save, getKey, setKey, eff, publicState, json, CORS, priceTxt, COLORS, ORDER, tg, adminIds, orderText, orderKeyboard, now, newToken } from "../../lib/common.js";

const clean = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

async function rateOk(env, ip) {
  const key = "rate/" + String(ip || "x").replace(/[^a-zA-Z0-9.:_-]/g, "_");
  const list = ((await getKey(env, key)) || []).filter((t) => now() - t < 600000);
  if (list.length >= 5) return false;
  list.push(now());
  await setKey(env, key, list);
  return true;
}

export const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });

export async function onRequestPost({ request, env }) {
  let d;
  try {
    const raw = await request.text();
    if (raw.length > 8192) return json({ error: "Слишком большой запрос" }, 413);
    d = JSON.parse(raw || "{}");
  } catch (e) {
    return json({ error: "Неверный запрос" }, 400);
  }
  const o = {
    color: d.color,
    last_name: clean(d.last_name, 60), first_name: clean(d.first_name, 60),
    phone: clean(d.phone, 20), city: clean(d.city, 80),
    telegram: clean(d.telegram, 40), comment: clean(d.comment, 300),
    delivery: d.delivery === "eu" ? "eu" : "ua",
  };
  if (o.delivery === "eu") {
    o.country = clean(d.country, 60); o.zip = clean(d.zip, 12); o.address = clean(d.address, 160);
  } else {
    o.np = clean(d.np, 60);
  }
  if (d.online === "apple" || d.online === "google") {
    if (!env.MONO_TOKEN) return json({error:"Онлайн-оплата недоступна"},409);
    o.online=d.online;
  }
  o.prepay = o.delivery === "eu" ? 390 : 150;
  if (!ORDER.includes(o.color)) return json({ error: "Неизвестный цвет" }, 400);
  const need = o.delivery === "eu"
    ? [["last_name", "фамилию"], ["first_name", "имя"], ["country", "страну"], ["city", "город"], ["zip", "индекс"], ["address", "адрес"]]
    : [["last_name", "фамилию"], ["first_name", "имя"], ["city", "город"], ["np", "отделение НП"]];
  for (const [f, nm] of need) if (!o[f]) return json({ error: `Укажи ${nm}` }, 400);
  const digits = o.phone.replace(/\D/g, "");
  if (digits.length < (o.delivery === "eu" ? 8 : 10) || digits.length > 15) return json({ error: "Проверь номер телефона" }, 400);

  try {
    // Only attach an order to the account signed in on this origin at checkout.
    if(d.member){
      const cookie=request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-bbc_member=([a-zA-Z0-9]{48})(?:;|$)/)?.[1];
      if(!cookie||request.headers.get('Origin')!==new URL(request.url).origin)return json({error:'Войди в профиль ещё раз'},401);
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(cookie));
      const hash=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
      const session=await env.DB.prepare('SELECT uid FROM member_sessions WHERE hash=? AND expires>?').bind(hash,Date.now()).first();
      if(!session||session.uid!==d.member)return json({error:'Войди в профиль ещё раз'},401);
      o.member=session.uid;
    }
    const st = await load(env);
    const p = st.products[o.color];
    const pe = eff(p);
    if (pe !== "in_stock" && pe !== "preorder" && pe !== "drop") return json({ error: "Этот цвет сейчас недоступен для заказа", state: publicState(st) }, 409);
    if (pe === "preorder" || pe === "drop") {
      o.preorder = true; o.pay_mode = "full";
      o.pre_note = String(p.pre_note || (pe === "drop" ? "до дропа " + new Date(p.drop_at).toLocaleDateString("ru-RU", { timeZone: "Europe/Kyiv" }) : "")).slice(0, 80);
    }
    let promo = null;
    if (String(d.promo || "").trim()) {
      promo = checkPromo(st, d.promo, o.phone, p.price);
      if (promo.error) return json({ error: promo.error, promo_error: true }, 400);
    }
    if (!(await rateOk(env, request.headers.get("CF-Connecting-IP"))))
      return json({ error: "Слишком много заказов подряд. Попробуй позже или напиши нам в Telegram." }, 429);

    st.seq = (st.seq || 0) + 1;
    o.id = `BBC-${String(st.seq).padStart(4, "0")}`;
    o.status = "new"; o.created = now(); o.token = newToken(); o.price = p.price ?? null; o.price_txt = priceTxt(p);
    if (promo) {
      o.promo = promo.code; o.discount = promo.pct;
      if (promo.price) { o.price_full_txt = o.price_txt; o.price = promo.price; o.price_txt = priceTxt({ price: promo.price }); }
    }
    if (o.pay_mode === "full") o.pay_amount = o.price || null;
    if(o.online && o.pay_mode==="full" && !(o.pay_amount>0))return json({error:"Цена не задана"},409);
    st.orders = [...(st.orders || []), o].slice(-500);
    await save(env, st);

    await Promise.all(adminIds(env).map((id) =>
      tg(env, "sendMessage", { chat_id: id, text: (o.preorder ? "🕓 Новый ПРЕДЗАКАЗ с сайта (полная оплата)!\n\n" : "🔔 Новый заказ с сайта!\n\n") + orderText(o) + (o.online ? "\n💳 mono · "+(o.online==="apple"?"Apple Pay":"Google Pay")+" · ожидается оплата" : ""), parse_mode: "HTML", reply_markup: orderKeyboard(o) })
    ));
    return json({ ok: true, online:o.online, id: o.id, promo: o.promo || null, discount: o.discount || 0, price_txt: o.price_txt, price_full_txt: o.price_full_txt || null, token: o.token, delivery: o.delivery, prepay: o.prepay, pay_mode: o.pay_mode || "prepay", pay_amount: o.pay_amount || null, preorder: !!o.preorder, payment: st.payment, card: st.card || null });
  } catch (e) {
    return json({ error: "Ошибка сервера. Попробуй ещё раз или напиши нам в Telegram." }, 500);
  }
}
