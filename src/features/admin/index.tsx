// Админка (/admin). Маршрут подключает её отдельным куском: lazy(() => import("@/features/admin")).
import { AdminPage, type AdminTab } from "./AdminPage";

export { AdminPage, type AdminTab };
export default AdminPage;
