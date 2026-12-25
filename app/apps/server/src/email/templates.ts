import { BRAND_NAME } from "../brand.js";
import type { MailMessage } from "./mailer.js";

/**
 * The transactional emails the server sends. Deliberately plain: inline
 * styles only, one column, a light background and a single black button —
 * what renders identically in Gmail, Outlook and Apple Mail, and what lands in
 * the inbox rather than the promotions tab. The plain-text twin is not an
 * afterthought: some clients prefer it, and every link must be copy-pasteable
 * from it.
 *
 * Every dynamic value goes through `esc` before it touches HTML. Org names and
 * inviter names are user-supplied.
 */

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * One-column shell. The button and the "paste this link" fallback render only
 * when there is a link to press — notification emails (a member left) have
 * nothing to click and say so by leaving `cta`/`url` off.
 */
function layout(opts: {
  title: string;
  intro: string;
  cta?: string;
  url?: string;
  outro: string;
}): string {
  const button =
    opts.cta && opts.url
      ? `<p style="margin:0 0 22px;">
        <a href="${esc(opts.url)}" style="display:inline-block;background:#1c1c1a;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:999px;">${esc(opts.cta)}</a>
      </p>
      `
      : "";
  const fallback = opts.url
    ? `
      <p style="font-size:12px;line-height:1.5;margin:18px 0 0;color:#8a8a84;word-break:break-all;">If the button doesn't work, paste this link into your browser:<br /><a href="${esc(opts.url)}" style="color:#6b6b66;">${esc(opts.url)}</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<body style="margin:0;padding:0;background:#f4f4f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1c1c1a;">
  <div style="max-width:520px;margin:0 auto;padding:40px 20px;">
    <div style="font-weight:700;letter-spacing:0.18em;font-size:13px;color:#6b6b66;margin-bottom:22px;">${esc(BRAND_NAME.toUpperCase())}</div>
    <div style="background:#ffffff;border:1px solid #e6e5df;border-radius:14px;padding:30px 28px;">
      <h1 style="font-size:20px;font-weight:600;margin:0 0 12px;">${opts.title}</h1>
      <p style="font-size:15px;line-height:1.55;margin:0 0 22px;color:#3a3a37;">${opts.intro}</p>
      ${button}<p style="font-size:13px;line-height:1.55;margin:0;color:#6b6b66;">${opts.outro}</p>${fallback}
    </div>
  </div>
</body>
</html>`;
}

export function resetPasswordEmail(input: { to: string; url: string; validMinutes: number }): MailMessage {
  const subject = `Reset your ${BRAND_NAME} password`;
  const text = [
    `Someone asked to reset the password for the ${BRAND_NAME} account ${input.to}.`,
    ``,
    `Choose a new password here (the link is valid for ${input.validMinutes} minutes):`,
    input.url,
    ``,
    `If you didn't ask for this, you can ignore this email. Your password stays as it is.`,
  ].join("\n");
  const html = layout({
    title: "Reset your password",
    intro: `Someone asked to reset the password for the ${esc(BRAND_NAME)} account <b>${esc(input.to)}</b>. Choose a new one below. The link is valid for ${input.validMinutes} minutes.`,
    cta: "Choose a new password",
    url: input.url,
    outro: `If you didn't ask for this, you can ignore this email; your password stays as it is.`,
  });
  return { to: input.to, subject, text, html };
}

export function verifyEmailEmail(input: { to: string; url: string }): MailMessage {
  const subject = `Confirm your email for ${BRAND_NAME}`;
  const text = [
    `Welcome to ${BRAND_NAME}. Please confirm that ${input.to} is yours:`,
    input.url,
    ``,
    `If you didn't create a ${BRAND_NAME} account, you can ignore this email.`,
  ].join("\n");
  const html = layout({
    title: "Confirm your email",
    intro: `Welcome to ${esc(BRAND_NAME)}. Please confirm that <b>${esc(input.to)}</b> is yours.`,
    cta: "Confirm email",
    url: input.url,
    outro: `If you didn't create a ${esc(BRAND_NAME)} account, you can ignore this email.`,
  });
  return { to: input.to, subject, text, html };
}

/**
 * A name somebody typed (a person, a vault, an agent), as it goes into mail
 * from this server: short, and never a link. Mail apps turn a bare web address
 * into one, and an invitation goes to people who don't know the sender.
 */
export function mailName(name: string): string {
  const plain = name
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/+/gi, "")
    .replace(/\bwww\./gi, "www ")
    .replace(/([\p{L}\p{N}-])\.(?=\p{L}{2,})/gu, "$1.\u200b")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...plain];
  return chars.length > 60 ? `${chars.slice(0, 59).join("").trimEnd()}…` : plain;
}

export function invitationEmail(input: {
  to: string;
  url: string;
  organizationName: string;
  inviterName: string | null;
  role: string;
  expiresAt: Date;
}): MailMessage {
  const who = mailName(input.inviterName ?? "") || "A teammate";
  const subject = `${who} invited you to ${mailName(input.organizationName)} on ${BRAND_NAME}`;
  const roleNote = input.role === "admin" ? " as an admin" : "";
  const expires = input.expiresAt.toUTCString();
  const text = [
    `${who} invited you to join the vault "${mailName(input.organizationName)}" on ${BRAND_NAME}${roleNote}.`,
    ``,
    `Accept the invitation:`,
    input.url,
    ``,
    `Sign in with ${input.to} (or create an account with that address) and you'll land in the vault.`,
    `This invitation expires ${expires}.`,
    ``,
    `Don't have ${BRAND_NAME} yet? Get it at https://baalda.com and then open the link again.`,
  ].join("\n");
  const html = layout({
    title: `Join ${esc(mailName(input.organizationName))}`,
    intro: `<b>${esc(who)}</b> invited you to join the vault <b>${esc(mailName(input.organizationName))}</b> on ${esc(BRAND_NAME)}${esc(roleNote)}. Sign in with <b>${esc(input.to)}</b> (or create an account with that address) and you'll land in the vault.`,
    cta: "Accept invitation",
    url: input.url,
    outro: `This invitation expires ${esc(expires)}. Don't have ${esc(BRAND_NAME)} yet? <a href="https://baalda.com" style="color:#6b6b66;">Get it</a>, then open the link again.`,
  });
  return { to: input.to, subject, text, html };
}

/**
 * The one reminder an invitee gets about a day before their invitation runs
 * out (#268, `invitations/sweep.ts`). Same link as the original — the
 * invitation itself is unchanged; this only says it is about to expire.
 */
export function invitationReminderEmail(input: {
  to: string;
  url: string;
  organizationName: string;
  inviterName: string | null;
  expiresAt: Date;
}): MailMessage {
  const inviter = mailName(input.inviterName ?? "") || null;
  const who = inviter ?? "A teammate";
  const askWho = inviter ?? "the person who invited you";
  const subject = `Reminder: your invitation to ${mailName(input.organizationName)} expires soon`;
  const expires = input.expiresAt.toUTCString();
  const text = [
    `${who} invited you to join the vault "${mailName(input.organizationName)}" on ${BRAND_NAME}, and the invitation expires ${expires}.`,
    ``,
    `Accept it before then:`,
    input.url,
    ``,
    `Sign in with ${input.to} (or create an account with that address) and you'll land in the vault.`,
    `After it expires, ask ${askWho} to send a new one.`,
  ].join("\n");
  const html = layout({
    title: `Your invitation to ${esc(mailName(input.organizationName))} expires soon`,
    intro: `<b>${esc(who)}</b> invited you to join the vault <b>${esc(mailName(input.organizationName))}</b> on ${esc(BRAND_NAME)}. Sign in with <b>${esc(input.to)}</b> (or create an account with that address) and you'll land in the vault.`,
    cta: "Accept invitation",
    url: input.url,
    outro: `This invitation expires ${esc(expires)}. After that, ask ${esc(askWho)} to send a new one.`,
  });
  return { to: input.to, subject, text, html };
}

/**
 * A new sign-in while the account was signed in elsewhere. Says what to do
 * when it wasn't them; never a location or an address.
 */
export function newSignInEmail(input: { to: string; computer: string; when: Date }): MailMessage {
  const when = input.when.toUTCString();
  const subject = `New sign-in to ${BRAND_NAME}`;
  const text = [
    `Someone signed in to your ${BRAND_NAME} account on ${input.computer} (${when}).`,
    ``,
    `If this was you, there is nothing to do.`,
    ``,
    `If it wasn't you: open ${BRAND_NAME} on one of your computers and choose "Sign it out" (or Account Settings > Profile > Your computers), then change your password.`,
  ].join("\n");
  const html = layout({
    title: `New sign-in to ${esc(BRAND_NAME)}`,
    intro: `Someone signed in to your ${esc(BRAND_NAME)} account on <b>${esc(input.computer)}</b> (${esc(when)}). If this was you, there is nothing to do.`,
    outro: `If it wasn't you: open ${esc(BRAND_NAME)} on one of your computers and choose "Sign it out" (or Account Settings &gt; Profile &gt; Your computers), then change your password.`,
  });
  return { to: input.to, subject, text, html };
}

/**
 * To a vault's owner when a member leaves on their own (#121). Purely
 * informational — there is nothing for the owner to do — so no button. Names
 * the shares that were dropped, because that is the one side effect the owner
 * might otherwise go looking for.
 */
export function memberLeftEmail(input: {
  to: string;
  organizationName: string;
  memberName: string | null;
  memberEmail: string;
}): MailMessage {
  const who = mailName(input.memberName ?? "") || input.memberEmail;
  const subject = `${who} left ${mailName(input.organizationName)}`;
  const text = [
    `${who} (${input.memberEmail}) left the vault "${mailName(input.organizationName)}" on ${BRAND_NAME}.`,
    ``,
    `They no longer have access to any of its notes. Any folders or files that were shared with them directly have been un-shared.`,
    ``,
    `If this wasn't expected, you can invite them again from the vault's Members page.`,
  ].join("\n");
  const html = layout({
    title: `${esc(who)} left ${esc(mailName(input.organizationName))}`,
    intro: `<b>${esc(who)}</b> (${esc(input.memberEmail)}) left the vault <b>${esc(mailName(input.organizationName))}</b> on ${esc(BRAND_NAME)}. They no longer have access to any of its notes, and any folders or files that were shared with them directly have been un-shared.`,
    outro: `If this wasn't expected, you can invite them again from the vault's Members page.`,
  });
  return { to: input.to, subject, text, html };
}

/**
 * To the person who left, as a receipt (#121). Says where the vault went on
 * their devices — removed, not kept — and how to come back.
 */
export function youLeftVaultEmail(input: { to: string; organizationName: string }): MailMessage {
  const subject = `You left ${mailName(input.organizationName)}`;
  const text = [
    `You left the vault "${mailName(input.organizationName)}" on ${BRAND_NAME}.`,
    ``,
    `It has been removed from your devices and you no longer have access to its notes.`,
    `To rejoin, ask the vault's owner for a new invitation or join code.`,
    ``,
    `If you didn't do this, change your password right away. Someone else may have access to your account.`,
  ].join("\n");
  const html = layout({
    title: `You left ${esc(mailName(input.organizationName))}`,
    intro: `You left the vault <b>${esc(mailName(input.organizationName))}</b> on ${esc(BRAND_NAME)}. It has been removed from your devices and you no longer have access to its notes. To rejoin, ask the vault's owner for a new invitation or join code.`,
    outro: `If you didn't do this, change your password right away. Someone else may have access to your account.`,
  });
  return { to: input.to, subject, text, html };
}

/** To a member a vault is being offered to (#452). They answer in the app. */
export function vaultOfferedEmail(input: { to: string; organizationName: string; fromName: string; days: number }): MailMessage {
  const subject = `${mailName(input.fromName)} wants to give you ${mailName(input.organizationName)}`;
  const text = [
    `${mailName(input.fromName)} wants to make you the owner of the vault "${mailName(input.organizationName)}" on ${BRAND_NAME}.`,
    ``,
    `Open ${BRAND_NAME} to accept or decline. Nothing changes until you accept. The offer ends in ${input.days} days.`,
    ``,
    `As the owner you manage the vault and its people, and on a paid plan your account pays for it.`,
  ].join("\n");
  const html = layout({
    title: `${esc(mailName(input.fromName))} wants to give you ${esc(mailName(input.organizationName))}`,
    intro: `<b>${esc(mailName(input.fromName))}</b> wants to make you the owner of the vault <b>${esc(mailName(input.organizationName))}</b> on ${esc(BRAND_NAME)}. Open ${esc(BRAND_NAME)} to accept or decline. Nothing changes until you accept.`,
    outro: `As the owner you manage the vault and its people, and on a paid plan your account pays for it. The offer ends in ${input.days} days.`,
  });
  return { to: input.to, subject, text, html };
}

/** To the owner when an offer to give their vault away is made. */
export function vaultOfferMadeEmail(input: { to: string; organizationName: string; toName: string; days: number }): MailMessage {
  const subject = `You offered ${mailName(input.organizationName)} to ${mailName(input.toName)}`;
  const text = [
    `You offered to make ${mailName(input.toName)} the owner of the vault "${mailName(input.organizationName)}" on ${BRAND_NAME}.`,
    ``,
    `Nothing changes until they accept. The offer ends in ${input.days} days. You can cancel it in Vault Settings, General.`,
    ``,
    `If you didn't do this, cancel the offer now and change your password.`,
  ].join("\n");
  const html = layout({
    title: `You offered ${esc(mailName(input.organizationName))} to ${esc(mailName(input.toName))}`,
    intro: `You offered to make <b>${esc(mailName(input.toName))}</b> the owner of the vault <b>${esc(mailName(input.organizationName))}</b> on ${esc(BRAND_NAME)}. Nothing changes until they accept. You can cancel it in Vault Settings, General.`,
    outro: `The offer ends in ${input.days} days. If you didn't do this, cancel the offer now and change your password.`,
  });
  return { to: input.to, subject, text, html };
}

/** To the account when a password was added to it. */
export function passwordAddedEmail(input: { to: string }): MailMessage {
  const subject = `A password was added to your ${BRAND_NAME} account`;
  const intro = `A password was just added to your ${BRAND_NAME} account. You can now sign in with your email address and that password.`;
  const outro = `If you didn't do this, choose "Forgot password" on the sign-in page now. That sets a new one and signs every computer out.`;
  return { to: input.to, subject, text: [intro, ``, outro].join("\n"), html: layout({ title: esc(subject), intro: esc(intro), outro: esc(outro) }) };
}

/** To the owner when agents stopped because someone who had their tokens left. */
export function agentTokensEndedEmail(input: { to: string; organizationName: string; personName: string; agents: string[] }): MailMessage {
  const subject = `Some agents in ${mailName(input.organizationName)} need a new token`;
  const names = input.agents.join(", ");
  const intro = `${mailName(input.personName)} no longer manages the vault "${mailName(input.organizationName)}" and had copies of tokens for: ${names}. Those tokens have stopped working.`;
  const outro = `To get an agent going again, open it in Vault Settings, People and access, and make a new token.`;
  return { to: input.to, subject, text: [intro, ``, outro].join("\n"), html: layout({ title: esc(subject), intro: esc(intro), outro: esc(outro) }) };
}

/** To the previous owner once the vault was accepted (#452). */
export function vaultTransferredEmail(input: { to: string; organizationName: string; newOwnerName: string }): MailMessage {
  const subject = `${mailName(input.newOwnerName)} now owns ${mailName(input.organizationName)}`;
  const text = [
    `${mailName(input.newOwnerName)} accepted the vault "${mailName(input.organizationName)}" on ${BRAND_NAME} and is now its owner.`,
    ``,
    `You are an admin of the vault now and can still edit everything in it.`,
    ``,
    `If you didn't offer this vault, change your password right away and contact the new owner.`,
  ].join("\n");
  const html = layout({
    title: `${esc(mailName(input.newOwnerName))} now owns ${esc(mailName(input.organizationName))}`,
    intro: `<b>${esc(mailName(input.newOwnerName))}</b> accepted the vault <b>${esc(mailName(input.organizationName))}</b> and is now its owner. You are an admin of the vault now and can still edit everything in it.`,
    outro: `If you didn't offer this vault, change your password right away and contact the new owner.`,
  });
  return { to: input.to, subject, text, html };
}

/** The receipt after someone deleted their own account (#453). */
export function accountDeletedEmail(input: { to: string }): MailMessage {
  const subject = `Your ${BRAND_NAME} account was deleted`;
  const text = [
    `Your ${BRAND_NAME} account (${input.to}) was deleted, and every computer it was signed in on was signed out.`,
    ``,
    `The notes on your computers stay where they are. To use ${BRAND_NAME} again, make a new account.`,
    ``,
    `If you didn't do this, reply to this email right away.`,
  ].join("\n");
  const html = layout({
    title: `Your ${esc(BRAND_NAME)} account was deleted`,
    intro: `Your ${esc(BRAND_NAME)} account (<b>${esc(input.to)}</b>) was deleted, and every computer it was signed in on was signed out. The notes on your computers stay where they are.`,
    outro: `If you didn't do this, reply to this email right away.`,
  });
  return { to: input.to, subject, text, html };
}

/**
 * A bug report from the desktop's "Report a bug" dialog, to the operator's
 * `BUG_REPORT_EMAIL`. Reply-To is the reporter, so answering is one click.
 * Everything in it is user-supplied and escaped; the body keeps its own line
 * breaks.
 */
export function bugReportEmail(input: {
  to: string;
  reporter: { email: string; name?: string | null };
  message: string;
  details: ReadonlyArray<[string, string]>;
  /** A Loom / screen-recording link, already validated as http(s). */
  videoUrl?: string;
  attachments?: MailMessage["attachments"];
}): MailMessage {
  const who = input.reporter.name ? `${input.reporter.name} <${input.reporter.email}>` : input.reporter.email;
  const firstLine = input.message.split("\n")[0]!.trim();
  const summary = firstLine.length > 60 ? `${firstLine.slice(0, 57)}…` : firstLine;
  const detailText = input.details.map(([k, v]) => `${k}: ${v}`).join("\n");
  const detailHtml = input.details
    .map(
      ([k, v]) =>
        `<tr><td style="padding:2px 12px 2px 0;color:#8a8a84;white-space:nowrap;vertical-align:top;">${esc(k)}</td><td style="padding:2px 0;color:#3a3a37;word-break:break-all;">${esc(v)}</td></tr>`,
    )
    .join("");
  const files = input.attachments ?? [];
  const filesLine = files.length ? `${files.length} attached: ${files.map((f) => f.filename).join(", ")}` : "";
  return {
    to: input.to,
    replyTo: input.reporter.email,
    subject: `Bug report: ${summary}`,
    ...(files.length ? { attachments: files } : {}),
    text: `Bug report from ${who}\n\n${input.message}\n${input.videoUrl ? `\nVideo: ${input.videoUrl}\n` : ""}${
      filesLine ? `\n${filesLine}\n` : ""
    }${detailText ? `\n---\n${detailText}\n` : ""}`,
    html: `<!doctype html>
<html lang="en">
<body style="margin:0;padding:0;background:#f4f4f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1c1c1a;">
  <div style="max-width:560px;margin:0 auto;padding:32px 20px;">
    <div style="font-weight:700;letter-spacing:0.18em;font-size:13px;color:#6b6b66;margin-bottom:18px;">${esc(BRAND_NAME.toUpperCase())} · BUG REPORT</div>
    <div style="background:#ffffff;border:1px solid #e6e5df;border-radius:14px;padding:26px 24px;">
      <p style="font-size:13px;margin:0 0 14px;color:#6b6b66;">From ${esc(who)}. Reply to this email to answer them.</p>
      <div style="font-size:15px;line-height:1.55;color:#1c1c1a;white-space:pre-wrap;">${esc(input.message)}</div>${
        input.videoUrl
          ? `
      <p style="margin:16px 0 0;font-size:14px;"><a href="${esc(input.videoUrl)}" style="color:#7c5cff;">Watch the recording</a> <span style="color:#8a8a84;word-break:break-all;">${esc(input.videoUrl)}</span></p>`
          : ""
      }${
        filesLine
          ? `
      <p style="margin:12px 0 0;font-size:13px;color:#6b6b66;">📎 ${esc(filesLine)}</p>`
          : ""
      }${
        detailHtml
          ? `
      <table style="margin-top:20px;padding-top:14px;border-top:1px solid #eeede8;font-size:12px;line-height:1.5;width:100%;border-collapse:collapse;">${detailHtml}</table>`
          : ""
      }
    </div>
  </div>
</body>
</html>`,
  };
}
