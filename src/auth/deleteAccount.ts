import type pg from "pg";
import { ENDED_SUBSCRIPTION, hasActiveSubscription } from "../billing/stripe.js";
import { sessionSecret, type Config } from "../config.js";
import { withTransaction, type DbClient } from "../db/pool.js";
import { log } from "../log.js";
import type { Services } from "../services.js";
import type { Account } from "./accounts.js";
import { hmac } from "./tokens.js";

/**
 * Deletes an account for good, when its owner asks us to close it. Admins only: the admin page and
 * the delete_account operation both come here.
 *
 * What goes and what stays follows the privacy page ("How long we keep it"). The account, its
 * sessions, sign-in links, keys, connected apps, credits and messages go. Usage records, abuse
 * records and the free-credit decision stay with nothing pointing back to the account, and Stripe
 * keeps its billing records. After this, neither the address nor the account id is in our database.
 */

export type DeletionErrorCode = "no_match" | "admin_account" | "subscription_active" | "billing_unavailable";

export class DeletionError extends Error {
  constructor(
    readonly code: DeletionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Rows that go, by what they are. */
export interface ErasedCounts {
  sessions: number;
  sign_in_links: number;
  api_keys: number;
  connected_apps: number;
  credit_records: number;
  support_messages: number;
  free_credit_requests: number;
}

/** Rows that stay, no longer linked to anyone. */
export interface KeptCounts {
  usage_records: number;
  abuse_records: number;
  free_credit_decisions: number;
}

export interface DeletionPlan {
  account_id: string;
  email: string;
  /** Unspent credits that go with the account. */
  credits_lost: number;
  erased: ErasedCounts;
  kept: KeptCounts;
  /** What the app can't remove itself, for the admin to finish by hand. */
  by_hand: string[];
}

/** The free grant's record of a closed account's inbox: enough to recognise it again, not to read it. */
export function closedInbox(config: Config, emailNormalized: string): string {
  return `closed:${hmac(sessionSecret(config), `closed-inbox:${emailNormalized}`)}`;
}

/** The account, only when the id and the email are both its own. */
async function matchAccount(services: Services, accountId: string, email: string, client?: DbClient): Promise<Account> {
  const account = await services.accounts.byId(accountId, client);
  if (!account || account.email.toLowerCase() !== email.trim().toLowerCase()) {
    // The same answer either way, so a wrong guess doesn't say which half was right.
    throw new DeletionError("no_match", "No account has that id and that email. Check both and try again.");
  }
  return account;
}

function refuseLocally(account: Account) {
  if (account.is_admin) throw new DeletionError("admin_account", "This is an admin's account, so it can't be deleted here.");
  if (hasActiveSubscription(account)) throw subscriptionActive(account.stripe_subscription_id!);
}

const subscriptionActive = (id: string) =>
  new DeletionError(
    "subscription_active",
    `This account still has a subscription (${id}). Cancel it in Stripe, settle any refund, then delete the account.`,
  );

/** Our copy can lag Stripe by a webhook, so Stripe has the last word on whether anything still bills. */
async function refuseIfBilling(services: Services, account: Account): Promise<void> {
  if (!account.stripe_customer_id) return;
  if (!services.stripe) {
    throw new DeletionError("billing_unavailable", "This account is a Stripe customer, and Stripe isn't reachable to check for a subscription.");
  }
  const subs = await services.stripe.subscriptions.list({ customer: account.stripe_customer_id, status: "all", limit: 100 });
  const live = subs.data.find((s) => !ENDED_SUBSCRIPTION.has(s.status));
  if (live) throw subscriptionActive(live.id);
}

/** Checkouts left open could still be paid, for an account that no longer exists. */
async function closeOpenCheckouts(services: Services, account: Account): Promise<void> {
  if (!account.stripe_customer_id || !services.stripe) return;
  const open = await services.stripe.checkout.sessions.list({ customer: account.stripe_customer_id, status: "open", limit: 100 });
  for (const s of open.data) await services.stripe.checkout.sessions.expire(s.id);
}

async function byHand(services: Services, account: Account): Promise<string[]> {
  const steps = [
    `PostHog: delete the person with distinct ID ${account.id} and their events (the app only has a key that sends events).`,
  ];
  // Account emails go out as transactional mail, which makes no contact, so one here came from somewhere else.
  const contact = await services.mailer.hasContact(account.email);
  if (contact === true) steps.push("Loops: this address is also a contact, which this app doesn't create. Delete it there if it isn't another product's.");
  if (contact === null) steps.push("Loops: couldn't check for a contact with this address. Look for one there.");
  if (account.stripe_customer_id && !account.first_paid_at) {
    steps.push(`Stripe: customer ${account.stripe_customer_id} never paid, so there's no billing record to keep. Delete it there.`);
  }
  return steps;
}

async function counts(client: DbClient, accountId: string): Promise<{ erased: ErasedCounts; kept: KeptCounts }> {
  const { rows } = await client.query<ErasedCounts & KeptCounts>(
    `SELECT (SELECT count(*)::int FROM web_sessions WHERE account_id = $1) AS sessions,
            (SELECT count(*)::int FROM login_tokens WHERE account_id = $1) AS sign_in_links,
            (SELECT count(*)::int FROM api_keys WHERE account_id = $1 AND oauth_client_id IS NULL) AS api_keys,
            (SELECT count(*)::int FROM api_keys WHERE account_id = $1 AND oauth_client_id IS NOT NULL) AS connected_apps,
            (SELECT count(*)::int FROM credit_ledger WHERE account_id = $1) AS credit_records,
            (SELECT count(*)::int FROM support_requests WHERE account_id = $1) AS support_messages,
            (SELECT count(*)::int FROM free_credit_requests WHERE account_id = $1) AS free_credit_requests,
            (SELECT count(*)::int FROM usage_events WHERE account_id = $1) AS usage_records,
            (SELECT count(*)::int FROM abuse_signals WHERE account_id = $1) AS abuse_records,
            (SELECT count(*)::int FROM free_grants WHERE account_id = $1) AS free_credit_decisions`,
    [accountId],
  );
  const { usage_records, abuse_records, free_credit_decisions, ...erased } = rows[0]!;
  return { erased, kept: { usage_records, abuse_records, free_credit_decisions } };
}

/** What deleting this account would do, changing nothing. Throws DeletionError when it can't be deleted. */
export async function planDeletion(services: Services, input: { accountId: string; email: string }): Promise<DeletionPlan> {
  const account = await matchAccount(services, input.accountId, input.email);
  refuseLocally(account);
  await refuseIfBilling(services, account);
  const [rows, balance, by_hand] = await Promise.all([
    counts(services.db, account.id),
    services.ledger.balance(account.id),
    byHand(services, account),
  ]);
  return { account_id: account.id, email: account.email, credits_lost: balance.total, ...rows, by_hand };
}

/** Deletes the account and returns what went, what stayed and what's left to do by hand. Can't be undone. */
export async function deleteAccount(
  services: Services,
  input: { accountId: string; email: string; deletedBy: string },
): Promise<DeletionPlan> {
  const found = await matchAccount(services, input.accountId, input.email);
  refuseLocally(found);
  await refuseIfBilling(services, found);
  // Read before the row goes: it needs the address.
  const by_hand = await byHand(services, found);
  await closeOpenCheckouts(services, found);

  const result = await withTransaction(services.db, async (c) => {
    // Locked and checked again, so a payment landing in between isn't deleted along with the account.
    await c.query("SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE", [found.id]);
    const account = await matchAccount(services, input.accountId, input.email, c);
    refuseLocally(account);
    const rows = await counts(c, account.id);
    const credits_lost = (await services.ledger.balance(account.id, c)).total;
    await unlinkKeptRecords(services, account, c);
    // Everything else cascades from the account row.
    await c.query("DELETE FROM accounts WHERE id = $1", [account.id]);
    return { account_id: account.id, email: account.email, credits_lost, ...rows, by_hand };
  });
  // Ids and counts only: the log mustn't hold the address we just removed.
  log.info(
    { account_id: result.account_id, deleted_by: input.deletedBy, erased: result.erased, kept: result.kept },
    "account deleted at its owner's request",
  );
  return result;
}

/** Takes the address and the account out of the rows that stay. Foreign keys clear their account_id. */
async function unlinkKeptRecords(services: Services, account: Account, c: pg.PoolClient): Promise<void> {
  await c.query(`UPDATE free_grants SET email_normalized = $2, account_closed_at = now() WHERE account_id = $1`, [
    account.id,
    closedInbox(services.config, account.email_normalized),
  ]);
  // An app that registered itself for this account alone may have done it from the person's own computer.
  // The registration stays, since other people may connect through it later; its IP address goes.
  await c.query(
    `UPDATE oauth_clients cl SET created_ip = NULL
      WHERE cl.created_ip IS NOT NULL
        AND (EXISTS (SELECT 1 FROM api_keys k WHERE k.oauth_client_id = cl.client_id AND k.account_id = $1)
          OR EXISTS (SELECT 1 FROM oauth_codes o WHERE o.client_id = cl.client_id AND o.account_id = $1))
        AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.oauth_client_id = cl.client_id AND k.account_id <> $1)
        AND NOT EXISTS (SELECT 1 FROM oauth_codes o WHERE o.client_id = cl.client_id AND o.account_id <> $1)`,
    [account.id],
  );
  // Alerts to the admin can name the account (a second subscription does).
  for (const named of [account.email, account.id]) {
    await c.query(
      `UPDATE admin_alerts
          SET detail = detail || jsonb_build_object(
                'subject', replace(detail->>'subject', $1, '(deleted)'),
                'text', replace(detail->>'text', $1, '(deleted)'))
        WHERE position($1 in coalesce(detail->>'subject', '') || coalesce(detail->>'text', '')) > 0`,
      [named],
    );
  }
}
