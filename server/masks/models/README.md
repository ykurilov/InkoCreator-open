# Модели выделений

| Файл | Что | Лицензия | Откуда |
|---|---|---|---|
| `skyseg_fp16.onnx` (88 МБ, в git нет) | «Небо»: SkySeg, U²-Net, вход 320×320, веса fp16 | MIT | обучение — [xiongzhu666/Sky-Segmentation-and-Post-processing](https://github.com/xiongzhu666/Sky-Segmentation-and-Post-processing) (MIT); ONNX fp16 — [voyagerfromeast/skyseg](https://huggingface.co/voyagerfromeast/skyseg) (MIT), ревизия `d76f97c` |

Файл кладёт `node scripts/fetch-mask-models.mjs` (закреплённая ревизия и sha256). Сборка образа вызывает его в
Dockerfile; локально — один раз перед тестами. fp16 даёт те же маски, что исходный fp32 (176 МБ), вдвое меньше.
