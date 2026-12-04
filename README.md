# WNBase Mail

A static GitHub Pages mailbox for Clerk users at `username@wnbase.com`. Clerk handles sign-in, a Supabase Edge Function handles mail operations, and Resend sends and receives. The portal includes Inbox, Sent, Trash, search, Compose, Reply, Forward, private attachment downloads, verified Gmail auto-forwarding, synchronized drafts, attachments, Cc/Bcc, Reply All, All Mail, bulk actions with undo, and search operators.

## CI/CD

GitHub Pages deploys the static site from `main:/docs`. The [mail workflow](.github/workflows/mail.yml) checks pull requests and pushes to `main`. After checks pass, it deploys `wnbase-mail` on changes to the function, its configuration, or the workflow. It then checks that the production function rejects unauthenticated Clerk and Resend requests.

Enable the deploy job once by adding a scoped Supabase personal access token as the `SUPABASE_ACCESS_TOKEN` repository Actions secret. Use [Supabase Access Tokens](https://supabase.com/dashboard/account/tokens) to create a token for the `cfrace` project only, with Edge Functions read and write access and Projects read access. Use [GitHub Actions Secrets](https://github.com/rakazenmun/mail/settings/secrets/actions) to save it. Run **WNBase Mail CI/CD → Run workflow** on `main` after adding the secret. Supabase application secrets stay in the Supabase project.

Apply production SQL migrations separately before deploying changes that depend on them. The function deploy does not run migrations against the shared Supabase database.

## Mailbox tools

- Drafts save to your mailbox across devices. Wait for **Saved to Drafts** before leaving a tab. When someone edits the same draft elsewhere, reopen it from **Drafts** to read the latest copy.
- Attach up to eight files totaling 4 MiB. Compose supports the file picker and dropping files into the dialog.
- **Reply All** fills To and Cc from the original message while omitting your mailbox. Bcc addresses stay private to the sender.
- **Archive** removes a conversation from Inbox. Find it in **All Mail**, or mark it unread. Select up to 40 conversations for bulk actions. **Undo** is available in the confirmation message.
- Search supports plain text, quoted phrases, and combinations like `from:maya to:william is:unread has:attachment`.
- The Clerk photo appears on Compose and your sent messages inside WNBase Mail.

## 1. Set up your existing Supabase project

1. In Supabase **SQL Editor**, run [the base migration](supabase/migrations/20261201172200_wnbase_mail.sql), then [the Trash and forwarding migration](supabase/migrations/20261203002000_mail_trash_and_forwarding.sql) and [the composer and organization migration](supabase/migrations/20261204020000_mail_composer_and_organization.sql). For an existing installation with Trash and forwarding, run only the final migration before deploying the updated function. The frontend displays the new controls once the API reports them available.
2. In Clerk, copy your existing production instance’s **Publishable key** and **Frontend API URL**. Use the same Clerk instance your employees already use. Allow sign-in redirects to `https://mail.wnbase.com/` in your Clerk configuration where applicable. The portal uses hash routing for Clerk’s embedded sign-in.
3. Copy `.env.example` to `.env`. Set `CLERK_ISSUER` to the exact origin that issues your existing Clerk session tokens, with no trailing slash. Keep `MAIL_ORIGIN=https://mail.wnbase.com`. Create a **full-access** Resend API key for sending and reading received messages and put it in `RESEND_API_KEY`. Add the webhook signing secret from step 3. The function uses the Supabase database connection and service role provided by the project. You can optionally set `MAIL_DATABASE_URL` to an SSL-enabled transaction pooler URL.
4. Deploy from the repository folder with the Supabase CLI. Replace `YOUR_PROJECT_REF` in both commands.

```bash
supabase login
supabase secrets set --project-ref YOUR_PROJECT_REF --env-file .env
supabase functions deploy wnbase-mail --project-ref YOUR_PROJECT_REF --no-verify-jwt
```

The function verifies Clerk JWTs directly for employee requests and verifies Resend signatures separately for the webhook. Keep the Supabase service role key, Resend API key and webhook signing secret private.

## 2. Publish the static frontend

1. Edit [docs/config.mjs](docs/config.mjs). Fill in your Clerk publishable key and `https://YOUR_PROJECT_REF.supabase.co/functions/v1/wnbase-mail`. These values are public.
2. In GitHub **Settings → Pages**, select **Deploy from a branch**, then **main → /docs**. Use `mail.wnbase.com` as the custom domain. This repo includes the matching CNAME file.
3. At your DNS provider, set a DNS-only CNAME for `mail` to `rakazenmun.github.io`. When GitHub verifies the domain, turn on **Enforce HTTPS**.
4. In the production Clerk dashboard, open **Sessions → Customize session token**. Confirm the existing WNBase username claim is present. If setting up a new Clerk instance, add this claim to the existing JSON and save.

```json
{
  "wnbase_username": "{{user.username}}"
}
```

Every Clerk account gets a mailbox the first time it opens WNBase Mail. The function reads the username from the signed Clerk token and uses its lowercase form. If the username is missing or the address is already taken, the function assigns a stable `member+…@wnbase.com` address. Addresses stay assigned when a Clerk username changes. If a session was already open when you saved the claim, wait for Clerk to refresh its token or sign in again. The existing database migration is sufficient.

Open **Settings** in the mailbox to verify a Gmail destination, replace it, or turn off auto-forwarding. New mail is copied after verification and remains in Inbox. **Forward** on a message opens a compose window with the quoted message and its attachments. **Move to Trash** keeps the message until you restore it to its original folder.

Use the Supabase SQL Editor to manage a mailbox administratively.

```sql
update wnbase_mail.mailboxes
set forward_to = 'employee@gmail.com'
where address = 'username@wnbase.com';

update wnbase_mail.mailboxes
set enabled = false
where address = 'username@wnbase.com';
```

Disabled mailboxes stay disabled when the user signs in again. Forwarding copies new mail to Gmail from the employee’s WNBase address. A Gmail reply goes to the original sender using Gmail; reply in the portal to send from WNBase.

## 3. Configure Resend and DNS

Add `wnbase.com` under **Resend → Domains**. Use the exact values and priorities shown there. Keep Zoho’s root MX active during testing.

| Type | DNS name | Value |
| --- | --- | --- |
| TXT | `resend._domainkey` | Resend's DKIM value |
| TXT | `send` | Resend's SPF value |
| MX | `send` | Resend's feedback MX target and priority |
| CNAME | `mail` | `rakazenmun.github.io`, DNS only |
| MX | `@` | Resend's receiving MX target and priority, at cutover only |

If you selected a custom Resend return path, use the names shown in its dashboard for the two `send` records. Keep your existing DMARC policy and Zoho DNS records during testing.

Under **Resend → Webhooks**, create a webhook for `email.received` with this destination:

```text
https://YOUR_PROJECT_REF.supabase.co/functions/v1/wnbase-mail/webhook
```

Copy its signing secret into `.env` and apply the secrets command. If the dashboard requires the endpoint to exist first, deploy the function, create the webhook, then apply its signing secret.

## 4. Test, then switch incoming mail

1. Under **Resend → Emails → Receiving**, find your team's default domain, such as `abc123.resend.app`. Set `MAIL_TEST_DOMAIN` to that hostname in `.env` and apply secrets. Send mail from an external mailbox to `username@abc123.resend.app` to test matching the approved `username@wnbase.com` inbox. When testing ends, remove the mapping with `supabase secrets unset MAIL_TEST_DOMAIN --project-ref YOUR_PROJECT_REF`.
2. Sign in at `https://mail.wnbase.com`. Test external sending, receiving, replying, an incoming attachment, and optional Gmail forwarding. With a second Clerk user, confirm the user sees only mail for their own address. Check Resend’s webhook log for successful delivery.
3. Before moving MX, export any Zoho mail you need and create mailboxes for every existing WNBase address you intend to keep receiving. Enable receiving in Resend and replace the Zoho **root MX** records with Resend’s root MX. Keep the separate feedback MX at `send`. Verify new incoming mail from an external mailbox after DNS updates. Existing Zoho messages remain in Zoho unless migrated separately.
4. If a Gmail forward fails after the portal has saved the message, the webhook returns an error for Resend to retry. Review failed events in Resend’s webhook log. Inbound messages and each Gmail copy consume the shared Resend quota.

References: [Clerk](https://clerk.com/docs/js-frontend/getting-started/quickstart), [Supabase](https://supabase.com/docs/guides/functions/function-configuration), [Resend receiving](https://resend.com/docs/dashboard/receiving/custom-domains), [GitHub Pages custom domains](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site).
