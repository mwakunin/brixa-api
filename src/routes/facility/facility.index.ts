import { createTenantRouter } from "@/lib/create-app";
import { withFacility } from "@/middlewares/tenant";

import * as handlers from "./facility.handlers";
import * as routes from "./facility.routes";

const router = createTenantRouter();

router.use(withFacility);

router.openapi(routes.getFacility, handlers.getFacility);
router.openapi(routes.updateFacility, handlers.updateFacility);
router.openapi(routes.setFacilityImage, handlers.setFacilityImage);
router.openapi(routes.sampleFacilityImage, handlers.sampleFacilityImage);
router.openapi(routes.getFacilityImage, handlers.getFacilityImage);

export default router;
