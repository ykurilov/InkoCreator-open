/** «0:05», «1:20»: длина ролика и прошедшее время — в ленте и на плитке референса. */
export const formatClock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
