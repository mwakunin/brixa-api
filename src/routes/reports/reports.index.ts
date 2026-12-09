import { createTenantRouter } from "@/lib/create-app";
import { withFacility } from "@/middlewares/tenant";

import * as handlers from "./reports.handlers";
import * as routes from "./reports.routes";

const router = createTenantRouter();

router.use(withFacility);

router.openapi(routes.viewTakings, handlers.viewTakings);

export default router;
