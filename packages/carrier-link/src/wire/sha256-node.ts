import { createHash } from "node:crypto";
import type { Sha256 } from "./advert.js";

/** SHA-256 using Node's built-in crypto. React Native supplies its own function instead. */
export const nodeSha256: Sha256 = (data) => new Uint8Array(createHash("sha256").update(data).digest());
