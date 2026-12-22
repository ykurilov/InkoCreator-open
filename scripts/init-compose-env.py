"""Добавляет отсутствующие ключи в .env, не исполняя его как shell-скрипт."""
import os
from pathlib import Path
import re
import secrets
import tempfile

env = Path(".env")
if env.is_symlink():
    raise SystemExit("Используйте обычный файл .env в каталоге проекта.")
original = env.read_text() if env.exists() else ""
text = original
keys = ("APP_ENCRYPTION_KEY", "FILES_URL_SECRET", "ANTIDEBOT_API_TOKEN", "ANTIDEBOT_ENCRYPTION_KEY")
for key in keys:
    if key in os.environ:
        raise SystemExit(f"Уберите {key} из окружения shell и храните его в .env, чтобы Compose использовал тот же ключ после перезапуска.")
    matches = list(re.finditer(rf"(?m)^[ \t]*(?:export[ \t]+)?{key}[ \t]*=([^\n]*)$", text))
    if len(matches) > 1:
        raise SystemExit(f"Ключ {key} задан в .env несколько раз.")
    if matches:
        match = matches[0]
        if match[1].strip() not in ("", "''", '""'):
            continue
        text = text[:match.start()] + key + "=" + secrets.token_hex(32) + text[match.end():]
    else:
        text += ("" if not text or text.endswith("\n") else "\n") + key + "=" + secrets.token_hex(32) + "\n"

if not env.exists():
    text += "POSTGRES_PASSWORD=" + secrets.token_hex(32) + "\n"
if text != original:
    with tempfile.NamedTemporaryFile(mode="w", dir=".", prefix=".env.", delete=False) as tmp:
        tmp.write(text)
    os.replace(tmp.name, env)
env.chmod(0o600)
