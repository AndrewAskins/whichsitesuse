# Transactional emails (Loops)

The app sends seven emails, each a Loops transactional email. The MJML for each is in
[`docs/emails/`](emails/) and is the source of truth for the copy, preview text and look. To change
one: edit its MJML, zip it as `index.mjml`, then in Loops open the email, Edit Draft > Code >
Upload another email, and Publish. Subjects are set in Loops (below). Copy goes through the
humanizer skill before it ships.

Sender for all seven: WhichSitesUse, from andrew@mail.whichsitesuse.com, replies to Andrew (the
Loops defaults), except the support request, whose Reply-To is the data variable `replyTo` (in Loops: the
`>` button beside the sender fields, then the data variable icon in Reply to). Each template's transactional ID goes in the env var named below, on the API
service; Loops refuses a send that leaves out a data variable the template uses.

| Email | MJML | Subject | Data variables | Env var |
| --- | --- | --- | --- | --- |
| Confirm your email | `verify.mjml` | Confirm your email for WhichSitesUse | `link` | `LOOPS_TEMPLATE_VERIFY` |
| Sign-in link | `login.mjml` | Your WhichSitesUse sign-in link | `link` | `LOOPS_TEMPLATE_LOGIN` |
| Password reset | `reset.mjml` | Reset your WhichSitesUse password | `link` | `LOOPS_TEMPLATE_RESET` |
| Free credits approved | `credits-approved.mjml` | Your free WhichSitesUse credits are in | `credits`, `accountUrl` | `LOOPS_TEMPLATE_CREDITS_APPROVED` |
| Free credits denied | `credits-denied.mjml` | About your WhichSitesUse credit request | `accountUrl` | `LOOPS_TEMPLATE_CREDITS_DENIED` |
| Admin alert | `admin-alert.mjml` | [WhichSitesUse] {subject} | `subject`, `text` | `LOOPS_TEMPLATE_ADMIN_ALERT` |
| Support request | `support.mjml` | [WhichSitesUse] {subject} | `subject`, `replyTo`, `email`, `summary`, `requestId`; arrays `message[].line`, `details[].label`/`.value`, `errors[].line` | `LOOPS_TEMPLATE_SUPPORT` |

The admin alert goes to `ADMIN_ALERT_EMAIL` when free grants in a day pass `ALERT_GRANTS_PER_DAY`,
one network gets more than two grants in a week, or billing needs a look (a refund of spent
credits, a dispute, a second subscription).

The support request goes to `SUPPORT_EMAIL` from the `/help` form and the `contact_support` tool, with Reply-To
set to the customer. Until `LOOPS_TEMPLATE_SUPPORT` is set, it goes out with the admin-alert template instead, and
replies then reach Andrew rather than the customer.

The support request's message, account details and errors are Loops arrays (`<loops-array>` in its MJML), one block
per line, because Loops and mail clients collapse newlines inside a single data variable.

Until `LOOPS_TEMPLATE_RESET` is set, password reset links go out with the sign-in link template, whose button opens
the same reset page.
