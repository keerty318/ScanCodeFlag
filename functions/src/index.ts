import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import "./lib/admin.js";
import { buildHealthReport } from "./lib/health.js";

setGlobalOptions({ region: "us-central1", maxInstances: 10 });

const VERSION = "0.2.0";

/** Liveness probe used by deploy verification and monitoring. */
export const health = onRequest({ cors: false }, (req, res) => {
  if (req.method !== "GET") {
    res.status(405).set("Allow", "GET").send("Method Not Allowed");
    return;
  }
  res.status(200).json(buildHealthReport(VERSION));
});

export { onUserCreated, onUserDeleted } from "./triggers/auth.js";
