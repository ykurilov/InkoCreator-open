/** Текстовый знак InkoCreator — буквы «IC» на плашке. Встроен в разметку: без лишнего запроса к серверу. */
export function AppMark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="app-mark">
      <rect width="64" height="64" rx="14" fill="var(--yk-ink, #1B1B1F)" />
      <text
        x="32"
        y="43"
        textAnchor="middle"
        fontFamily="inherit"
        fontSize="30"
        fontWeight="800"
        letterSpacing="-1"
        fill="var(--yk-on-ink, #FFFFFF)"
      >
        IC
      </text>
    </svg>
  );
}
