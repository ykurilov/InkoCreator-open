const NAME = "inko_v";
const MAX_AGE_SECONDS = 400 * 24 * 3600;
const VALUE = /^[A-Za-z0-9_-]{8,64}$/;

export function keepVisit(): void {
  try {
    const stored = localStorage.getItem(NAME);
    const found = document.cookie.split("; ").find((part) => part.startsWith(`${NAME}=`));
    const cookie = found ? found.slice(NAME.length + 1) : null;
    if (stored && VALUE.test(stored)) {
      if (stored !== cookie) document.cookie = `${NAME}=${stored}; path=/; max-age=${MAX_AGE_SECONDS}; samesite=lax${location.protocol === "https:" ? "; secure" : ""}`;
    } else if (cookie && VALUE.test(cookie)) {
      localStorage.setItem(NAME, cookie);
    }
  } catch { /* noop */ }
}
