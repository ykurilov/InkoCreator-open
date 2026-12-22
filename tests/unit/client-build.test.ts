import { describe, expect, it } from "vitest";
import { clientEntryOf } from "@server/client-build";

describe("сборка страницы по её index.html", () => {
  it("главный скрипт собранной страницы", () => {
    const html = `<!doctype html><html><head><link rel="modulepreload" crossorigin href="/assets/vendor-a1.js">
      <script type="module" crossorigin src="/assets/index-B2c3.js"></script></head><body></body></html>`;
    expect(clientEntryOf(html)).toBe("/assets/index-B2c3.js");
  });

  it("обычные скрипты и скрипты без src пропускаются", () => {
    const html = `<script>window.x=1</script><script type="module">import "/a.js"</script><script type="module" src="/assets/main-9.js"></script>`;
    expect(clientEntryOf(html)).toBe("/assets/main-9.js");
  });

  it("нет главного скрипта — null", () => {
    expect(clientEntryOf("<html></html>")).toBeNull();
  });
});
