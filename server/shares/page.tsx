// Серверный рендер открытой страницы публикации /w/<токен>.
import { renderToStaticMarkup } from "react-dom/server";
import { VIDEO_EXPIRED_MESSAGE } from "@shared/api/feed";

export const OG_IMAGE_MAX = 1200;
export type SharePageView = {
  kind: "image" | "video"; pageUrl: string; path: string; baseUrl: string;
  width: number; height: number; madeInHref: string; fileExpired?: boolean;
};

const TITLE = "Работа из InkoCreator";
const DESCRIPTION = "Сделано в InkoCreator — студии картинок и видео нейросетями";
const THEME_SCRIPT = `try{var t=localStorage.getItem("yk-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;
const STYLE = `
:root{--sw-bg:#fff8f3;--sw-surface:#fff;--sw-ink:#1a1411;--sw-muted:#64574f;--sw-line:rgba(26,20,17,.1);--sw-accent:#ee6a3c;
--sw-shadow:0 24px 60px -28px rgba(70,35,15,.35),0 2px 6px rgba(70,35,15,.06);--sw-pad:clamp(12px,3vw,40px);color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--sw-bg:#120e0c;--sw-surface:#1f1916;--sw-ink:#f7efe9;--sw-muted:#ab9d94;
--sw-line:rgba(255,240,230,.1);--sw-shadow:0 30px 70px -30px rgba(0,0,0,.8),0 2px 6px rgba(0,0,0,.3);color-scheme:dark}}
:root[data-theme="dark"]{--sw-bg:#120e0c;--sw-surface:#1f1916;--sw-ink:#f7efe9;--sw-muted:#ab9d94;--sw-line:rgba(255,240,230,.1);
--sw-shadow:0 30px 70px -30px rgba(0,0,0,.8),0 2px 6px rgba(0,0,0,.3);color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:var(--sw-bg);color:var(--sw-ink);
font:15px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.sw{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:var(--sw-pad)}
.sw__media{display:block;width:auto;height:auto;max-width:100%;max-height:calc(100vh - 2 * var(--sw-pad));
max-height:calc(100dvh - 2 * var(--sw-pad));border-radius:14px;box-shadow:var(--sw-shadow);
background:var(--sw-surface) center/contain no-repeat}
video.sw__media{background-color:#000}
.sw__made{position:fixed;right:max(12px,env(safe-area-inset-right));bottom:max(12px,env(safe-area-inset-bottom));
display:inline-flex;align-items:center;gap:6px;padding:4px 10px 4px 4px;border-radius:999px;
background:var(--sw-surface);color:var(--sw-ink);border:1px solid var(--sw-line);box-shadow:var(--sw-shadow);
font-size:12px;font-weight:600;line-height:18px;letter-spacing:.01em;text-decoration:none;transition:transform .15s ease,border-color .15s ease}
.sw__made:hover{transform:translateY(-1px);border-color:var(--sw-accent)}
.sw__made:focus-visible{outline:2px solid var(--sw-accent);outline-offset:2px}
.sw__made svg{width:18px;height:18px;flex:none}
.sw-gone{text-align:center;max-width:420px}
.sw-gone h1{font-size:22px;margin:0 0 8px}
.sw-gone p{margin:0 0 20px;color:var(--sw-muted)}
.sw-gone a{color:var(--sw-ink);font-weight:600}
.sw__expired{display:flex;flex-direction:column;align-items:center;gap:14px;max-width:100%}
.sw__expired .sw__media{max-height:calc(100vh - 2 * var(--sw-pad) - 48px);max-height:calc(100dvh - 2 * var(--sw-pad) - 48px)}
.sw__expired-note{margin:0;padding:8px 14px;border-radius:999px;background:var(--sw-surface);color:var(--sw-muted);
border:1px solid var(--sw-line);font-size:13px;font-weight:500;text-align:center}
@media (prefers-reduced-motion:reduce){.sw__made{transition:none}}
`;

export function ogSizeOf(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, OG_IMAGE_MAX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function Document({ head, children }: { head: React.ReactNode; children: React.ReactNode }) {
  return (
    <html lang="ru">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="strict-origin-when-cross-origin" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <meta name="theme-color" content="#FFF8F3" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#120E0C" media="(prefers-color-scheme: dark)" />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <style dangerouslySetInnerHTML={{ __html: STYLE }} />
        {head}
      </head>
      <body>{children}</body>
    </html>
  );
}

function ShareHead(view: SharePageView) {
  const image = `${view.baseUrl}${view.path}/og.jpg`, og = ogSizeOf(view.width, view.height), file = `${view.baseUrl}${view.path}/file`;
  const liveVideo = view.kind === "video" && !view.fileExpired;
  return (
    <>
      <title>{TITLE}</title>
      <meta name="description" content={DESCRIPTION} />
      <meta property="og:type" content={liveVideo ? "video.other" : "website"} />
      <meta property="og:site_name" content="InkoCreator" />
      <meta property="og:locale" content="ru_RU" />
      <meta property="og:title" content={TITLE} />
      <meta property="og:description" content={DESCRIPTION} />
      <meta property="og:url" content={view.pageUrl} />
      <meta property="og:image" content={image} />
      <meta property="og:image:type" content="image/jpeg" />
      <meta property="og:image:width" content={String(og.width)} />
      <meta property="og:image:height" content={String(og.height)} />
      {liveVideo && (
        <>
          <meta property="og:video" content={file} />
          <meta property="og:video:type" content="video/mp4" />
          <meta property="og:video:width" content={String(view.width)} />
          <meta property="og:video:height" content={String(view.height)} />
        </>
      )}
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={TITLE} />
      <meta name="twitter:image" content={image} />
    </>
  );
}

function Media({ kind, path, width, height, fileExpired }: Pick<SharePageView, "kind" | "path" | "width" | "height" | "fileExpired">) {
  if (kind === "video" && fileExpired) {
    return (
      <div className="sw__expired">
        <img className="sw__media" src={`${path}/preview`} width={width} height={height} alt="Превью видео, сделанного в InkoCreator" decoding="async" data-testid="share-media" />
        <p className="sw__expired-note" data-testid="share-video-expired">{VIDEO_EXPIRED_MESSAGE}</p>
      </div>
    );
  }
  if (kind === "video") {
    return <video className="sw__media" src={`${path}/file`} poster={`${path}/preview`} width={width} height={height} controls playsInline preload="metadata" data-testid="share-media" />;
  }
  return <img className="sw__media" src={`${path}/file`} width={width} height={height} alt="Работа, сделанная в InkoCreator" decoding="async" style={{ backgroundImage: `url(${path}/preview)` }} data-testid="share-media" />;
}

export function renderSharePage(view: SharePageView): string {
  return `<!doctype html>${renderToStaticMarkup(
    <Document head={<ShareHead {...view} />}>
      <main className="sw"><Media kind={view.kind} path={view.path} width={view.width} height={view.height} fileExpired={view.fileExpired} /></main>
      <a className="sw__made" href={view.madeInHref} aria-label="Сделано в InkoCreator" data-testid="share-made-in">
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <rect width="64" height="64" rx="14" fill="#1B1B1F" />
          <text x="32" y="43" textAnchor="middle" fontSize="30" fontWeight="800" letterSpacing="-1" fill="#FFFFFF">IC</text>
        </svg>
        InkoCreator
      </a>
    </Document>,
  )}`;
}

export function renderGonePage(siteUrl: string): string {
  return `<!doctype html>${renderToStaticMarkup(
    <Document head={<title>Публикация не найдена — InkoCreator</title>}>
      <main className="sw">
        <div className="sw-gone" data-testid="share-gone">
          <h1>Публикация не найдена</h1>
          <p>Автор снял её с публикации или ссылка неверна.</p>
          <a href={siteUrl}>Открыть InkoCreator</a>
        </div>
      </main>
    </Document>,
  )}`;
}
