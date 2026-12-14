import { createTenantRouter } from "@/lib/create-app";
import { withFacility } from "@/middlewares/tenant";

import * as importHandlers from "./patient-import.handlers";
import * as importRoutes from "./patient-import.routes";
import * as handlers from "./patients.handlers";
import * as routes from "./patients.routes";

const router = createTenantRouter();

router.use(withFacility);

router.openapi(routes.registerPatient, handlers.registerPatient);
router.openapi(routes.searchPatients, handlers.searchPatients);
router.openapi(importRoutes.previewPatientImport, importHandlers.previewPatientImport);
router.openapi(importRoutes.importPatients, importHandlers.importPatients);
// Before `/patients/{id}`, which would take `same-person` for an id.
router.openapi(routes.listSamePerson, handlers.listSamePerson);
router.openapi(routes.getPatient, handlers.getPatient);
router.openapi(routes.updatePatient, handlers.updatePatient);
router.openapi(routes.addIdentifier, handlers.addIdentifier);
router.openapi(routes.correctIdentifier, handlers.correctIdentifier);
router.openapi(routes.addContact, handlers.addContact);
router.openapi(routes.updateContact, handlers.updateContact);
router.openapi(routes.markSamePerson, handlers.markSamePerson);
router.openapi(routes.undoSamePerson, handlers.undoSamePerson);

export default router;
