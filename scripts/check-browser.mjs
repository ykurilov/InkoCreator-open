// Запуск из контейнера приложения. Не меняет профили, не выводит токены и данные клиентов.
const { ANTIDEBOT_BASE_URL: api, ANTIDEBOT_API_TOKEN: token, ANTIDEBOT_VNC_URL: screen } = process.env;
if (!api || !token || !screen) throw new Error("Не заданы адреса браузера и экрана или токен API");
async function check(url, headers = {}, status = 200) {
  const result = await fetch(url, { headers, signal: AbortSignal.timeout(8000), redirect: "manual" });
  if (result.status !== status) throw new Error(`${new URL(url).pathname}: HTTP ${result.status}, ожидался ${status}`);
  return result;
}
const local = "http://127.0.0.1:3000";
const health = await (await check(local + "/api/health")).json();
if (health.status !== "ready") throw new Error("Студия ещё не готова");
await check(local + "/api/admin/antidebot/vnc/embed.html", {}, 401);
await check(api + "/api/health");
await check(api + "/api/profiles", { Authorization: "Bearer " + token });
const auth = process.env.ANTIDEBOT_VNC_BASIC_AUTH;
await check(screen + "/vnc.html", auth ? { Authorization: "Basic " + Buffer.from(auth).toString("base64") } : {});
console.log("Проверены студия, авторизация API браузера, экран noVNC и запрет анонимного доступа через студию.");
