# Образец видео для тестов

`tiny.mp4` — 2 секунды, 320×180, H.264 + AAC (синус 440 Гц), **без** `+faststart`: блок `moov` лежит в конце файла,
чтобы тесты проверяли перепаковку. Подделка провайдера отдаёт именно его.

Команда:

```bash
ffmpeg -y -f lavfi -i testsrc=duration=2:size=320x180:rate=25 \
  -f lavfi -i sine=frequency=440:duration=2 \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest tests/fixtures/video/tiny.mp4
```

`clip-640x360-16fps.mp4` — 3 секунды, 640×360, 16 кадров в секунду, без звука: ролик-референс, которому сервер
поднимает частоту кадров до 24 (как у результатов Wan).

`long-31s.mp4` — 31 секунда, 96×64: длиннее предела загрузки видео-референса (30 с).

`edge-30s.mp4` — 721 кадр по 24 в секунду (30,04 с), 96×64: «ровно 30 секунд» от поставщика, чуть длиннее предела.

```bash
ffmpeg -y -f lavfi -i testsrc=duration=3:size=640x360:rate=16 -c:v libx264 -pix_fmt yuv420p -crf 35 tests/fixtures/video/clip-640x360-16fps.mp4
ffmpeg -y -f lavfi -i testsrc=duration=31:size=96x64:rate=5 -c:v libx264 -pix_fmt yuv420p -crf 40 tests/fixtures/video/long-31s.mp4
ffmpeg -y -f lavfi -i testsrc=size=96x64:rate=24 -frames:v 721 -c:v libx264 -pix_fmt yuv420p -crf 51 tests/fixtures/video/edge-30s.mp4
```

`portrait-360x640.mp4` — 3 секунды, 360×640 (вертикальный), 24 кадра в секунду, без звука: ролик для правки, под
который панель ставит пропорции 9:16.

```bash
ffmpeg -y -f lavfi -i testsrc=duration=3:size=360x640:rate=24 -c:v libx264 -pix_fmt yuv420p -movflags +faststart \
  tests/fixtures/video/portrait-360x640.mp4
```
