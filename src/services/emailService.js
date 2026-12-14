// The Resend SDK calls out via the global `fetch`, which Node only ships
// natively from v18+. This backend is sometimes run under older local Node
// versions (see nvm setup), so polyfill it defensively rather than assume.
if (typeof fetch === 'undefined') {
  const crossFetch = require('cross-fetch');
  global.fetch = crossFetch;
  global.Headers = crossFetch.Headers;
  global.Request = crossFetch.Request;
  global.Response = crossFetch.Response;
}

const { Resend } = require('resend');

let resendClient = null;

/** Lazily builds the Resend client from RESEND_API_KEY. Returns null if it
 *  isn't configured — callers fall back to logging the email instead. */
function getResendClient() {
  if (resendClient) return resendClient;
  if (!process.env.RESEND_API_KEY) return null;

  resendClient = new Resend(process.env.RESEND_API_KEY);
  return resendClient;
}

/**
 * Shared send path for every transactional email this service sends. If
 * RESEND_API_KEY isn't set (TEMPORARY DEMO BYPASS), logs the content to the
 * server console instead of failing the caller outright — remove this
 * fallback once the app has its own verified sending domain on Resend.
 * Never throws — a failed send shouldn't block registration/login/whatever
 * triggered it, but it is always visible in the logs either way.
 */
async function sendEmail({ to, subject, text, html, logLabel }) {
  const resend = getResendClient();
  if (!resend) {
    console.log(`[emailService] RESEND_API_KEY not set — ${logLabel} for ${to}:\n  ${text}`);
    return { sent: false, reason: 'RESEND_API_KEY not set' };
  }

  const { data, error } = await resend.emails.send({
    // Resend only accepts a custom "from" address once its domain is
    // verified in the dashboard. Until EMAIL_FROM is set to an address on a
    // verified domain, fall back to Resend's own sandbox sender so sending
    // doesn't fail outright — see the .env comment next to RESEND_API_KEY.
    from: process.env.EMAIL_FROM || 'ShanaLifeSkills <onboarding@resend.dev>',
    to,
    subject,
    text,
    html,
  });

  if (error) {
    console.error(`[emailService] Resend failed to send ${logLabel} to ${to}:`, error);
    return { sent: false, reason: error.message || 'Resend rejected the message' };
  }

  // Logged on every successful call (not just failures) so "did it actually
  // send?" is answerable from the server log instead of guessed at — the
  // id can be cross-checked against the Resend dashboard's activity log.
  console.log(`[emailService] Resend accepted ${logLabel} for ${to} — id ${data?.id}`);
  return { sent: true, id: data?.id };
}

/** Names reach these templates from an admin-filled form, so escape rather
 *  than trusting them inside markup. */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** Sends the "verify your email" message. */
async function sendVerificationEmail(user, verifyUrl) {
  await sendEmail({
    to: user.email,
    subject: 'Verify your ShanaLifeSkills email',
    text: `Hi ${user.firstName},\n\nPlease verify your email address by visiting:\n${verifyUrl}\n\nThis link expires in 24 hours.`,
    html: `<p>Hi ${user.firstName},</p><p>Please verify your email address by clicking the link below:</p><p><a href="${verifyUrl}">${verifyUrl}</a></p><p>This link expires in 24 hours.</p>`,
    logLabel: 'verification email',
  });
}

/** Copy per reminder stage — see paymentReminderService for when each fires.
 *  Renewal is manual, so these have to carry the whole prompt to pay. */
function reminderCopy(user, { stage, expiresAt, daysLeft, daysUntilMonthEnd }) {
  const on = expiresAt
    ? new Date(expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })
    : '';

  if (stage === 'expiring-soon') {
    return {
      subject: `Your Shana plan ends in ${daysLeft} days`,
      body: `Your access runs until ${on}. Renew before then and your new plan is added on top of the days you have left — you won't lose any of them.`,
      cta: 'Renew now',
    };
  }
  if (stage === 'expiring-tomorrow') {
    return {
      subject: daysLeft === 0 ? 'Your Shana plan ends today' : 'Your Shana plan ends tomorrow',
      body: `Your access ends on ${on}. Renew now to keep going without a break — lessons stay readable for a few days afterwards, but progress and stars stop being saved.`,
      cta: 'Renew now',
    };
  }
  if (stage === 'lapsed') {
    return {
      subject: 'Your Shana plan has ended',
      body: `Your access ended on ${on}. Everything you've earned is safe and waiting — renew whenever you're ready and you'll pick up exactly where you left off.`,
      cta: 'Renew',
    };
  }

  const dayWord = daysUntilMonthEnd === 1 ? 'day' : 'days';
  const urgency =
    daysUntilMonthEnd === 0 ? "today's the last day of the month" : `only ${daysUntilMonthEnd} ${dayWord} left this month`;
  return {
    subject: 'Start learning with Shana — choose a plan',
    body: `Just a heads up — ${urgency}. Your account doesn't have a plan yet, so choose one to start learning without interruption.`,
    cta: 'Choose a plan',
  };
}

/**
 * Sends whichever reminder `stage` calls for: the renewal nudges keyed to a
 * subscription's expiry, or the monthly prompt to a student who has never
 * subscribed. See paymentReminderService for the trigger/dedupe logic.
 */
async function sendSubscriptionReminderEmail(user, options) {
  const dashboardUrl = `${process.env.CLIENT_URL || 'http://localhost:4200'}/student`;
  const { subject, body, cta } = reminderCopy(user, options);

  await sendEmail({
    to: user.email,
    subject,
    text: `Hi ${user.firstName},\n\n${body}\n\n${cta}: ${dashboardUrl}`,
    html: `<p>Hi ${user.firstName},</p><p>${body}</p><p><a href="${dashboardUrl}">${cta}</a></p>`,
    logLabel: `${options.stage} reminder email`,
  });
}

/**
 * Sends a new staff member their temporary password.
 *
 * Returns whether it actually sent, because the back office shows the
 * password on screen as a fallback: if delivery is not configured or Resend
 * rejects it, the admin still has to be able to hand the credential over.
 */
async function sendStaffInviteEmail(user, { tempPassword, loginUrl, roleLabel }) {
  const name = escapeHtml(user.firstName);
  const pw = escapeHtml(tempPassword);
  const url = escapeHtml(loginUrl);

  return sendEmail({
    to: user.email,
    subject: 'Your ShanaLifeSkills staff account',
    text: `Hi ${user.firstName},\n\n`
      + `A ${roleLabel} account has been created for you on ShanaLifeSkills.\n\n`
      + `Sign in at: ${loginUrl}\n`
      + `Email: ${user.email}\n`
      + `Temporary password: ${tempPassword}\n\n`
      + `You will be asked to choose your own password the first time you sign in. `
      + `This temporary one stops working at that point.\n\n`
      + `If you were not expecting this, please tell your Shana admin.`,
    html: `<p>Hi ${name},</p>`
      + `<p>A <strong>${escapeHtml(roleLabel)}</strong> account has been created for you on ShanaLifeSkills.</p>`
      + `<p><a href="${url}">Sign in here</a></p>`
      + `<p>Email: <strong>${escapeHtml(user.email)}</strong><br>`
      + `Temporary password: <strong>${pw}</strong></p>`
      + `<p>You will be asked to choose your own password the first time you sign in. `
      + `This temporary one stops working at that point.</p>`
      + `<p>If you were not expecting this, please tell your Shana admin.</p>`,
    logLabel: 'staff invite email',
  });
}

/**
 * Sends a password reset link.
 *
 * Deliberately says nothing about what the account is or contains: this
 * mail is sent to whatever address was typed into a public form, so it may
 * reach someone who does not own the account.
 */
async function sendPasswordResetEmail(user, resetUrl, { expiresInLabel }) {
  const name = escapeHtml(user.firstName);
  const url = escapeHtml(resetUrl);

  return sendEmail({
    to: user.email,
    subject: 'Reset your ShanaLifeSkills password',
    text: `Hi ${user.firstName},\n\n`
      + `Someone asked to reset the password for this ShanaLifeSkills account.\n\n`
      + `Set a new password here (the link lasts ${expiresInLabel}):\n${resetUrl}\n\n`
      + `If this was not you, you can ignore this email — nothing has changed, `
      + `and your current password still works.`,
    html: `<p>Hi ${name},</p>`
      + `<p>Someone asked to reset the password for this ShanaLifeSkills account.</p>`
      + `<p><a href="${url}">Set a new password</a> — the link lasts ${escapeHtml(expiresInLabel)}.</p>`
      + `<p>If this was not you, you can ignore this email. Nothing has changed, `
      + `and your current password still works.</p>`,
    logLabel: 'password reset email',
  });
}

module.exports = {
  sendVerificationEmail,
  sendSubscriptionReminderEmail,
  sendStaffInviteEmail,
  sendPasswordResetEmail,
};
