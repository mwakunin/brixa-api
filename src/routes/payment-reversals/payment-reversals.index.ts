import { createTenantRouter } from "@/lib/create-app";
import { withFacility } from "@/middlewares/tenant";

import * as handlers from "./payment-reversals.handlers";
import * as routes from "./payment-reversals.routes";

const router = createTenantRouter();

router.use(withFacility);

router.openapi(routes.requestReversal, handlers.requestReversal);
router.openapi(routes.listReversals, handlers.listReversals);
router.openapi(routes.approveReversal, handlers.approveReversal);
router.openapi(routes.rejectReversal, handlers.rejectReversal);
router.openapi(routes.withdrawReversal, handlers.withdrawReversal);

export default router;
