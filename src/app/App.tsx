import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@ykurilov/ds-react";
import { AuthGate } from "./AuthGate";
import { LiveEvents } from "./LiveEvents";
import { AppRoutes } from "./routes";
import { Shell } from "./Shell";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthGate>
          <LiveEvents />
          <Shell>
            <AppRoutes />
          </Shell>
        </AuthGate>
      </ToastProvider>
    </QueryClientProvider>
  );
}
