// Скачать файлы моделей выделений (server/masks/models/README.md): в git их нет — 88 МБ. Сборка образа вызывает этот
// скрипт сама, подготовка интеграционных тестов — перед прогоном. Уже скачанный файл с верной суммой не качается снова.
// MASK_MODELS_CACHE — папка вне проекта: скачанное там переживает чистые копии проекта (прогоны на другой машине).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MODELS = [
  {
    file: "skyseg_fp16.onnx",
    // Закреплённая ревизия: файл не подменится без правки здесь.
    url: "https://huggingface.co/voyagerfromeast/skyseg/resolve/d76f97cf68f049654f087d78d071dfd7505b2561/skyseg_fp16.onnx",
    sha256: "74d87f4a69378a610a6be662f859c38cfbdfdd75ff74bbfc54842965ed6fc9f7",
  },
];

const dir = fileURLToPath(new URL("../server/masks/models/", import.meta.url));
mkdirSync(dir, { recursive: true });
const sha = (data) => createHash("sha256").update(data).digest("hex");

const cacheDir = process.env.MASK_MODELS_CACHE;
if (cacheDir) mkdirSync(cacheDir, { recursive: true });
const valid = (path, model) => existsSync(path) && sha(readFileSync(path)) === model.sha256;

for (const model of MODELS) {
  const path = dir + model.file;
  if (valid(path, model)) continue;
  const cached = cacheDir ? `${cacheDir}/${model.sha256}-${model.file}` : null;
  if (cached && valid(cached, model)) {
    copyFileSync(cached, `${path}.part`);
    renameSync(`${path}.part`, path);
    continue;
  }
  const response = await fetch(model.url);
  if (!response.ok) throw new Error(`${model.file}: ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (sha(data) !== model.sha256) throw new Error(`${model.file}: не та контрольная сумма`);
  writeFileSync(`${path}.part`, data);
  renameSync(`${path}.part`, path);
  if (cached) {
    writeFileSync(`${cached}.part`, data);
    renameSync(`${cached}.part`, cached);
  }
  console.log(`${model.file}: скачан`);
}
