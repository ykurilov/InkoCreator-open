# Образцы аудио для тестов

`voice-3s.m4a` — 3 с, AAC в M4A (так пишет диктофон iPhone). `tone-2s.wav` — 2 с, WAV 22 050 Гц.
`long-21s.mp3` — 21 с: длиннее предела загрузки аудио (20 с). `edge-20s.mp3` — 20,3 с: «ровно 20 секунд» с запасом,
сервер обрезает до предела.

```bash
ffmpeg -y -f lavfi -i sine=frequency=440:duration=3 -c:a aac -b:a 64k voice-3s.m4a
ffmpeg -y -f lavfi -i sine=frequency=660:duration=2 -ar 22050 tone-2s.wav
ffmpeg -y -f lavfi -i sine=frequency=330:duration=21 -c:a libmp3lame -b:a 32k long-21s.mp3
ffmpeg -y -f lavfi -i sine=frequency=550:duration=20.3 -c:a libmp3lame -b:a 32k edge-20s.mp3
```
