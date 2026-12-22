// Файл, брошенный мимо панели промпта, браузер открыл бы вместо студии. Свои места приёма (панель промпта)
// обрабатывают файл сами; везде остальное бросок просто ничего не делает.

const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;

export function guardStrayFileDrops(): void {
  const swallow = (event: DragEvent) => {
    if (carriesFiles(event)) event.preventDefault();
  };
  window.addEventListener("dragover", swallow);
  window.addEventListener("drop", swallow);
}
