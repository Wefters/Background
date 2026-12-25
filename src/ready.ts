/** Loaded last: tells native code every task is registered. */

import { postToNative } from "./protocol.js";

postToNative({ type: "ready" });
