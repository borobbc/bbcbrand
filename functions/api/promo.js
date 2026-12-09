import { load, json, CORS, checkPromo, getKey, setKey, now, ORDER } from "../../lib/common.js";

// Проверка промокода перед заказом: POST /api/promo {code, phone, color}
export const onRequestOptions = () => new Response(null, { status: 204, headers: CORS });

async function rateOk(env, ip) {
  const key = "prate/" + String(ip || "x").replace(/[^a-zA-Z0-9.:_-]/g, "_");
  const list = ((await getKey(env, key)) || []).filter((t) => now() - t < 600000);
  if (list.length >= 15) return false;
  list.push(now());
  await setKey(env, key, list);
  return true;
}

export async function onRequestPost({ request, env }) {
  let d = {};
  try { d = JSON.parse((await request.text()).slice(0, 2048) || "{}"); } catch (e) { return json({ error: "Неверный запрос" }, 400); }
  if (!(await rateOk(env, request.headers.get("CF-Connecting-IP")))) return json({ error: "Слишком много попыток, попробуй через 10 минут" }, 429);
  try {
    const st = await load(env);
    const p = ORDER.includes(d.color) ? st.products[d.color] : null;
    const r = checkPromo(st, d.code, d.phone, p ? p.price : null);
    return json(r, r.error ? 400 : 200);
  } catch (e) {
    return json({ error: "Ошибка сервера" }, 500);
  }
}
