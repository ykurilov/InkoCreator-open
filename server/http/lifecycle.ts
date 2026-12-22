// Жизненный цикл копии сервера при выкладке без простоя (docs/zero-downtime-contract.md): после SIGTERM копия
// «уходит» — health отвечает 503 draining, чтобы переключатель не слал ей новое, а она доделывает начатое.

export type Lifecycle = {
  readonly draining: boolean;
  startDraining(): void;
};

export function createLifecycle(): Lifecycle {
  let draining = false;
  return {
    get draining() {
      return draining;
    },
    startDraining() {
      draining = true;
    },
  };
}
