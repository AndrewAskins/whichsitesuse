import { z } from "zod";
import { DeletionError, deleteAccount as deleteForGood, planDeletion, type DeletionPlan } from "../auth/deleteAccount.js";
import { OperationError, type Operation } from "./types.js";

const input = z.object({
  account_id: z.uuid().describe("The account's id, from the customer's support email or the admin page."),
  email: z.email().describe("The account's email address. Both must match the same account."),
  confirm: z
    .boolean()
    .default(false)
    .describe("False (the default) shows what would be deleted and changes nothing. True deletes the account for good."),
});

export interface DeleteAccountResult extends DeletionPlan {
  /** False for a preview. */
  deleted: boolean;
}

/** Admins only: see Operation.adminOnly. */
export const deleteAccount: Operation<typeof input.shape, DeleteAccountResult> = {
  name: "delete_account",
  title: "Delete account (admin)",
  description:
    "Permanently deletes one customer's account after they asked for it to be closed. Needs the account's id and " +
    "email, which must match. Call it without confirm first: it returns what would be erased and kept, and changes " +
    "nothing. Show that to the admin and pass confirm: true only once they say yes to deleting that account. It " +
    "refuses an account that still has a subscription. It can't be undone. by_hand lists what's left to remove elsewhere.",
  rest: { method: "post", path: "/admin/accounts/:account_id/delete" },
  pricing: "account",
  adminOnly: true,
  destructive: true,
  noCommerce: "hide",
  input,
  async run({ account_id, email, confirm }, ctx) {
    const { caller, services } = ctx;
    if (!caller || !services) throw new OperationError("not_found", "No such endpoint.");
    try {
      const plan = confirm
        ? await deleteForGood(services, { accountId: account_id, email, deletedBy: caller.account.email })
        : await planDeletion(services, { accountId: account_id, email });
      return { data: { deleted: confirm, ...plan }, credits_used: 0 };
    } catch (err) {
      if (!(err instanceof DeletionError)) throw err;
      if (err.code === "no_match") throw new OperationError("not_found", err.message);
      if (err.code === "billing_unavailable") throw new OperationError("billing_unavailable", err.message);
      throw new OperationError("conflict", err.message, { reason: err.code });
    }
  },
};
