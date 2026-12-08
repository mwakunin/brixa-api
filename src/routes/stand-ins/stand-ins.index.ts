import { createTenantRouter } from "@/lib/create-app";
import { withFacility } from "@/middlewares/tenant";

import * as handlers from "./stand-ins.handlers";
import * as routes from "./stand-ins.routes";

const router = createTenantRouter();

router.use(withFacility);

router.openapi(routes.listStandIns, handlers.listStandIns);
router.openapi(routes.nameStandIn, handlers.nameStandIn);
router.openapi(routes.endStandIn, handlers.endStandIn);

export default router;
