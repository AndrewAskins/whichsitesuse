# Transactional emails (Loops)

The app sends five emails, each a Loops transactional email. The MJML for each is in
[`docs/emails/`](emails/) and is the source of truth for the copy, preview text and look. To change
one: edit its MJML, zip it as `index.mjml`, then in Loops open the email, Edit Draft > Code >
Upload another email, and Publish. Subjects are set in Loops (below). Copy goes through the
humanizer skill before it ships.

Sender for all five: WhichSitesUse, from andrew@mail.whichsitesuse.com, replies to Andrew (the
Loops defaults). Each template's transactional ID goes in the env var named below, on the API
service; Loops refuses a send that leaves out a data variable the template uses.

| Email | MJML | Subject | Data variables | Env var |
| --- | --- | --- | --- | --- |
| Confirm your email | `verify.mjml` | Confirm your email for WhichSitesUse | `link` | `LOOPS_TEMPLATE_VERIFY` |
| Sign-in link | `login.mjml` | Your WhichSitesUse sign-in link | `link` | `LOOPS_TEMPLATE_LOGIN` |
| Free credits approved | `credits-approved.mjml` | Your free WhichSitesUse credits are in | `credits`, `accountUrl` | `LOOPS_TEMPLATE_CREDITS_APPROVED` |
| Free credits denied | `credits-denied.mjml` | About your WhichSitesUse credit request | `accountUrl` | `LOOPS_TEMPLATE_CREDITS_DENIED` |
| Admin alert | `admin-alert.mjml` | [WhichSitesUse] {subject} | `subject`, `text` | `LOOPS_TEMPLATE_ADMIN_ALERT` |

The admin alert goes to `ADMIN_ALERT_EMAIL` when free grants in a day pass `ALERT_GRANTS_PER_DAY`,
one network gets more than two grants in a week, or billing needs a look (a refund of spent
credits, a dispute, a second subscription).
