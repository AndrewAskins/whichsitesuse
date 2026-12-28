import { buyCredits } from "./buyCredits.js";
import { contactSupport } from "./contactSupport.js";
import { countSites } from "./countSites.js";
import { deleteAccount } from "./deleteAccount.js";
import { findTechnologies } from "./findTechnologies.js";
import { getBalance } from "./getBalance.js";
import { lookupDomain } from "./lookupDomain.js";
import { searchSites } from "./searchSites.js";
import type { Operation } from "./types.js";

/** Every public MCP tool and REST endpoint, in the order agents should see them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const operations: Operation<any, any>[] = [
  findTechnologies,
  countSites,
  searchSites,
  lookupDomain,
  getBalance,
  buyCredits,
  contactSupport,
];

/** Tools for running the service, each marked adminOnly. Kept apart so public listings never include them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const adminOperations: Operation<any, any>[] = [deleteAccount];
