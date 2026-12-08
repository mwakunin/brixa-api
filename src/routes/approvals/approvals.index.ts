import { createTenantRouter } from "@/lib/create-app";
import { withFacility } from "@/middlewares/tenant";

import * as handlers from "./approvals.handlers";
import * as routes from "./approvals.routes";

const router = createTenantRouter();

router.use(withFacility);

router.openapi(routes.listApprovals, handlers.listApprovals);

export default router;
