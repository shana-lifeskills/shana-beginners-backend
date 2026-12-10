const crypto = require('crypto');
const { Op } = require('sequelize');
const { sequelize, Payment, User, CurriculumModule, StudentModuleProgress } = require('../models');
const paystackClient = require('./paystackClient');
const levelService = require('./levelService');
const pricingService = require('./pricingService');
const planService = require('./planService');
const gameAccessService = require('./gameAccessService');

/** Every plan price now comes from pricingService — admin-set in the portal,
 *  falling back to the same env vars that used to be read here directly.
 *  Deliberately no local price constants: one left behind would be a path
 *  that silently ignores whatever the admin set. */

/** Fixed bundle size (number of modules per bundle purchase) — a plain env
 *  constant, not an admin-editable catalog, per the confirmed MVP scope.
 *  Changing this only affects *new* bundle purchases; a historical bundle
 *  row's own `bundleModuleIds.length` is what it actually unlocked. */
const BUNDLE_SIZE = parseInt(process.env.BUNDLE_SIZE, 10) || 3;

/** The time-based tiers: each grants everything in the student's age group
 *  until it expires, unlike 'module'/'bundle' which unlock named content for
 *  good. Renewal is manual — nothing here auto-charges. */
/** Plans live in the SubscriptionPlans table now — see planService. These
 *  helpers read it; nothing here hardcodes a tier any more. */





/** Days after `expiresAt` during which a lapsed subscriber can still open and
 *  read modules, but can no longer complete steps or earn stars. */
const GRACE_PERIOD_DAYS = parseInt(process.env.SUBSCRIPTION_GRACE_DAYS, 10) || 3;

const DAY_MS = 86400000;

/** How close to expiry a subscription has to be before the student is
 *  prompted to renew. Nothing is cancelled manually any more — a plan that
 *  isn't renewed simply runs out on its expiry date. */
const RENEWAL_WINDOW_DAYS = parseInt(process.env.RENEWAL_WINDOW_DAYS, 10)
  || parseInt(process.env.CANCELLATION_WINDOW_DAYS, 10)
  || 7;

/** Calendar-month arithmetic that doesn't overflow: JS turns Jan 31 + 1 month
 *  into Mar 3, which would hand out days nobody paid for, so a date that
 *  rolled past its intended month is clamped back to that month's last day. */
function addMonths(date, months) {
  const result = new Date(date);
  const dayOfMonth = result.getDate();
  result.setMonth(result.getMonth() + months);
  if (result.getDate() !== dayOfMonth) result.setDate(0);
  return result;
}

/** Paystack's Ghana mobile money provider codes — 'vod' is Paystack's (legacy
 *  Vodafone Cash) code for what's now branded Telecel Cash; the code itself
 *  hasn't changed on Paystack's side. */
const MOBILE_MONEY_PROVIDERS = ['mtn', 'vod', 'atl'];

// TEMPORARY DEMO BYPASS: the placeholder values shipped in .env until real
// Paystack keys are added. Treating these as "no real key" (not just an
// empty/missing one) means the demo bypass stays active while the dummy
// values are in place, and turns itself off the moment real keys replace
// them — nothing else needs to change when that happens.
const DUMMY_KEY_VALUES = new Set(['sk_test_dummy_replace_me', 'pk_test_dummy_replace_me']);

function isDemoMode() {
  const key = process.env.PAYSTACK_SECRET_KEY;
  const noRealKey = !key || DUMMY_KEY_VALUES.has(key);
  if (!noRealKey) return false;

  // A missing/placeholder key must never silently grant free access in
  // production — that would mean every payment "succeeds" without Paystack
  // ever being called. Fail loudly instead so a misconfigured deploy is
  // caught immediately rather than discovered later as lost revenue.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('PAYSTACK_SECRET_KEY is missing or still the placeholder value — refusing to process payments in production.');
  }
  return true;
}

class PaymentService {
  /**
   * The admin payments ledger — every payment attempt (any status, so a
   * failed/pending one is visible too, not just successes), newest first,
   * optionally narrowed by student, module, status, or a paidAt date range.
   * Joins in the student's name/email (via the existing User association)
   * and the module's title (CurriculumModule has no FK/association to
   * Payment, so this batch-fetches titles separately and merges in JS rather
   * than adding one just for a display label).
   */
  async listPayments({ studentId, moduleId, status, from, to } = {}) {
    const where = {};
    if (studentId) where.userId = studentId;
    if (moduleId) where.moduleId = moduleId;
    if (status) where.status = status;
    if (from || to) {
      where.paidAt = {};
      if (from) where.paidAt[Op.gte] = new Date(from);
      if (to) where.paidAt[Op.lte] = new Date(to);
    }

    const payments = await Payment.findAll({
      where,
      include: [
        { model: User, attributes: ['id', 'firstName', 'lastName', 'email'] },
        { model: User, as: 'recordedBy', attributes: ['id', 'firstName', 'lastName'], required: false },
      ],
      order: [['createdAt', 'DESC']],
    });

    const moduleIds = [...new Set(payments.map((p) => p.moduleId).filter(Boolean))];
    const modules = moduleIds.length
      ? await CurriculumModule.findAll({ where: { id: moduleIds }, attributes: ['id', 'title'] })
      : [];
    const titleById = new Map(modules.map((m) => [m.id, m.title]));

    return payments.map((p) => ({
      id: p.id,
      reference: p.reference,
      amountPesewas: p.amountPesewas,
      currency: p.currency,
      status: p.status,
      channel: p.channel,
      provider: p.provider,
      moduleId: p.moduleId,
      moduleTitle: p.moduleId ? (titleById.get(p.moduleId) ?? p.moduleId) : null,
      // A subscription row has no module at all, so without `kind` the ledger
      // would show a blank "what was this for" cell for every one of them.
      kind: p.kind,
      expiresAt: p.expiresAt,
      note: p.note,
      recordedBy: p.recordedBy ? { id: p.recordedBy.id, firstName: p.recordedBy.firstName, lastName: p.recordedBy.lastName } : null,
      paidAt: p.paidAt,
      createdAt: p.createdAt,
      student: p.User ? { id: p.User.id, firstName: p.User.firstName, lastName: p.User.lastName, email: p.User.email } : null,
    }));
  }

  /** Pay-as-you-go: a payment must name a real, unlockable module. Games are
   *  always free (never gated behind payment), so they're rejected here same
   *  as a module id that doesn't exist at all — there's nothing to "unlock".
   *  Returns the module row (trackName/ageGroup included) so bundle
   *  validation can also run the Level-sequencing check against it. */
  async _assertUnlockableModule(moduleId) {
    if (!moduleId || typeof moduleId !== 'string') {
      throw Object.assign(new Error('moduleId is required'), { status: 400 });
    }
    const mod = await CurriculumModule.findByPk(moduleId, { attributes: ['id', 'category', 'archivedAt', 'trackName', 'ageGroup'] });
    if (!mod || mod.archivedAt !== null) {
      throw Object.assign(new Error('Module not found'), { status: 404 });
    }
    if (mod.category === 'game') {
      throw Object.assign(new Error('Games are free and never need payment'), { status: 400 });
    }
    return mod;
  }

  /**
   * Resolves what a payment actually charges for and grants, from `kind`
   * alone — the amount is always server-computed here, never accepted from
   * the client, for every kind.
   *  - 'module' (default): today's single-module flow.
   *  - 'bundle': exactly BUNDLE_SIZE modules, each individually unlockable
   *    AND currently Level-unlocked for this student — rejecting a
   *    still-locked module here is what stops a bundle purchase from
   *    bypassing Level-sequencing (see levelService.isLevelUnlocked).
   *  - 'annual': no per-module validation; covers everything the student
   *    can ever reach.
   */
  /** The sticker price for a plan kind, with no Payment row created and no
   *  module-id validation — just the number a checkout confirmation screen
   *  should show *before* the student commits to a specific module/bundle.
   *  The real, authoritative amount is still only ever set from
   *  `_resolveAmountAndKind` at actual checkout time; this only has to agree
   *  with it for 'bundle' and 'annual', which don't vary by module anyway. */
  async getQuote(kind = 'module') {
    const plan = await planService.find(kind);
    if (plan) return { amountPesewas: plan.amountPesewas };
    const prices = await pricingService.getPrices();
    if (prices[kind] === undefined) {
      throw Object.assign(new Error('Unknown plan kind'), { status: 400 });
    }
    return { amountPesewas: prices[kind] };
  }

  /**
   * Everything the checkout screen needs to price itself, in one call.
   * Savings are derived from the monthly rate rather than stored, so the
   * "20% off" badge can't drift out of step with the actual amount charged
   * if a price is ever overridden by env.
   */
  async listPlans() {
    const prices = await pricingService.getPrices();
    const plans = await planService.listActive();

    // Savings are measured against the shortest plan's rate times the
    // duration — the basis the published "20% / 40% off" figures were set
    // from. With an admin-editable catalogue the shortest plan is whatever
    // they've defined, not a hardcoded "monthly".
    const shortest = plans.reduce((a, b) => (a && a.months <= b.months ? a : b), null);
    const perMonthBaseline = shortest ? shortest.amountPesewas / shortest.months : 0;

    const subscriptions = plans.map((plan) => {
      const { key: kind, months, amountPesewas } = plan;
      const listPesewas = Math.round(perMonthBaseline * months);
      return {
        kind,
        name: plan.name,
        months,
        // null means full access; a number is how many modules it opens.
        moduleCount: plan.moduleCount,
        amountPesewas,
        listPesewas,
        perMonthPesewas: Math.round(amountPesewas / months),
        // 0 for the shortest plan, which IS the baseline. Can go negative if
        // a longer plan is priced above it, in which case the checkout
        // screen hides the badge rather than advertising "-8% off".
        discountPercent:
          shortest && plan.key === shortest.key ? 0 : Math.round((1 - amountPesewas / listPesewas) * 100),
      };
    });

    return {
      subscriptions,
      oneOff: [
        { kind: 'bundle', amountPesewas: prices.bundle, moduleCount: BUNDLE_SIZE },
      ],
    };
  }

  /** Where a subscription bought right now would expire: stacked onto any
   *  still-active window rather than starting from today, so renewing early
   *  never costs the student the days they've already paid for. */
  async _nextExpiry(userId, kind) {
    const now = new Date();
    const active = await Payment.findOne({
      where: {
        userId,
        status: 'success',
        kind: { [Op.in]: await planService.allKeys() },
        expiresAt: { [Op.gt]: now },
      },
      order: [['expiresAt', 'DESC']],
      attributes: ['expiresAt'],
    });
    return addMonths(active ? active.expiresAt : now, await planService.monthsFor(kind));
  }

  /** Every student who has ever held a subscription, with the furthest-out
   *  expiry they've bought — one grouped query rather than a status lookup
   *  per student, since the reminder sweep walks all of them. */
  async listSubscriberExpiries() {
    return Payment.findAll({
      where: {
        status: 'success',
        kind: { [Op.in]: await planService.allKeys() },
        expiresAt: { [Op.ne]: null },
      },
      attributes: ['userId', [sequelize.fn('MAX', sequelize.col('expiresAt')), 'expiresAt']],
      group: ['userId'],
      raw: true,
    });
  }

  /**
   * The plan each of the given students is currently on, keyed by user id.
   *
   * Built from one query rather than calling getSubscriptionStatus per
   * student: the admin list renders every student in the school, and a
   * per-row round trip there is the difference between a page and a wait.
   *
   * A student with no subscription is simply absent from the map.
   */
  async listCurrentSubscriptions(userIds) {
    if (!userIds?.length) return new Map();

    const rows = await Payment.findAll({
      where: {
        userId: { [Op.in]: userIds },
        status: 'success',
        kind: { [Op.in]: await planService.allKeys() },
        expiresAt: { [Op.ne]: null },
      },
      attributes: ['userId', 'kind', 'expiresAt'],
      order: [['expiresAt', 'DESC']],
    });

    const plansByKey = new Map((await planService.listAll()).map((p) => [p.key, p]));
    const now = Date.now();
    const byUser = new Map();

    for (const row of rows) {
      // Rows arrive newest-expiry first, so the first one seen for a student
      // is the furthest-out window they hold.
      if (byUser.has(row.userId)) continue;
      const expiresAt = new Date(row.expiresAt);
      const graceEndsAt = new Date(expiresAt.getTime() + GRACE_PERIOD_DAYS * DAY_MS);
      byUser.set(row.userId, {
        kind: row.kind,
        name: plansByKey.get(row.kind)?.name ?? row.kind,
        expiresAt,
        state: now < expiresAt.getTime() ? 'active' : now < graceEndsAt.getTime() ? 'grace' : 'expired',
      });
    }

    return byUser;
  }

  /** The student's live subscription state, for renewal prompts and banners.
   *  Read fresh every call — it changes with the clock, not with any write. */
  async getSubscriptionStatus(userId) {
    const latest = await Payment.findOne({
      where: {
        userId,
        status: 'success',
        kind: { [Op.in]: await planService.allKeys() },
        expiresAt: { [Op.ne]: null },
      },
      order: [['expiresAt', 'DESC']],
      attributes: ['kind', 'expiresAt'],
    });
    if (!latest) {
      return {
        state: 'none', kind: null, name: null, expiresAt: null, graceEndsAt: null,
        dueForRenewal: false, moduleAllowance: null, unlockedCount: 0, availableCount: 0,
      };
    }

    const now = Date.now();
    const expiresAt = new Date(latest.expiresAt);
    const graceEndsAt = new Date(expiresAt.getTime() + GRACE_PERIOD_DAYS * DAY_MS);
    const state = now < expiresAt.getTime() ? 'active' : now < graceEndsAt.getTime() ? 'grace' : 'expired';

    // True once the subscription is close enough to expiry to be worth
    // prompting about. Past expiry it stays true — a lapsed subscription is
    // exactly the one most in need of renewing.
    const dueForRenewal = now >= expiresAt.getTime() - RENEWAL_WINDOW_DAYS * DAY_MS;

    // How much of the curriculum this plan actually covers. A limited plan
    // buys a fixed number of modules, so a student can be comfortably inside
    // their paid window and still have nothing new to open — the dashboard
    // has to be able to say so rather than leave them to discover it at a
    // locked card.
    const plan = await planService.find(latest.kind);
    const user = await User.findByPk(userId, { attributes: ['ageGroup'] });
    const availableCount = await CurriculumModule.count({
      where: { archivedAt: null, category: 'life-skills', ageGroup: user?.ageGroup },
    });
    const unlockedCount = (await this.getUnlockedModuleIds(userId, { includeGrace: true, includeCompleted: false })).length;

    return {
      state,
      kind: latest.kind,
      name: plan?.name ?? latest.kind,
      expiresAt,
      graceEndsAt,
      dueForRenewal,
      /** How many modules this plan covers; null means every module. */
      moduleAllowance: plan ? plan.moduleCount : null,
      unlockedCount,
      availableCount,
    };
  }

  /**
   * Validates the set of modules a multi-module purchase names: the right
   * number, no duplicates, each one real, sellable and in the student's own
   * age group.
   *
   * Deliberately NOT Level-gated. A 3-month plan asks for six modules while
   * Level 1 holds three, so requiring every pick to be reachable today would
   * make the longer plans unbuyable. Level order still governs when a module
   * can be STARTED (see studentProgressService.assertLevelUnlocked) — buying
   * a slot early doesn't let anyone skip ahead, it just reserves it.
   */
  async _assertChosenModules(userId, moduleIds, count, label) {
    if (!Array.isArray(moduleIds) || moduleIds.length !== count) {
      throw Object.assign(new Error(`${label} requires exactly ${count} module ids`), { status: 400 });
    }
    if (new Set(moduleIds).size !== moduleIds.length) {
      throw Object.assign(new Error('Please choose different modules — one is picked twice'), { status: 400 });
    }
    const user = await User.findByPk(userId, { attributes: ['ageGroup'] });
    for (const id of moduleIds) {
      const mod = await this._assertUnlockableModule(id);
      if (user && mod.ageGroup !== user.ageGroup) {
        throw Object.assign(new Error(`Module "${id}" isn't part of this student's programme`), { status: 400 });
      }
    }
  }

  async _resolveAmountAndKind(userId, { kind = 'module', moduleId, moduleIds }) {
    if (kind === 'bundle') {
      await this._assertChosenModules(userId, moduleIds, BUNDLE_SIZE, 'A bundle');
      return { amountPesewas: (await pricingService.getPrices()).bundle, moduleId: null, bundleModuleIds: moduleIds };
    }
    // Every tier but the annual one buys a chosen set of modules, so each
    // needs the same per-module validation a bundle does.
    const plan = await planService.find(kind);
    if (plan) {
      if (plan.archivedAt) {
        throw Object.assign(new Error(`The "${plan.name}" plan is no longer available`), { status: 400 });
      }
      if (plan.moduleCount) {
        await this._assertChosenModules(userId, moduleIds, plan.moduleCount, `The "${plan.name}" plan`);
        return { amountPesewas: plan.amountPesewas, moduleId: null, bundleModuleIds: moduleIds };
      }
      // A full-access plan covers everything the student can reach, so there
      // are no modules to name.
      return { amountPesewas: plan.amountPesewas, moduleId: null, bundleModuleIds: null };
    }
    // Retired. Existing 'module' rows keep working; new ones aren't sold.
    throw Object.assign(
      new Error('Single-module purchases are no longer offered — choose a 1-month plan, which unlocks three modules.'),
      { status: 400 }
    );
  }

  /** Every module the student has an already-successful payment for — the
   *  real source of truth for "is this module unlocked", used by both the
   *  dashboard (what to show locked) and startOrResumeModule (server-side
   *  enforcement, not just a frontend lock icon). Unions three sources:
   *  direct per-module payments, flattened bundle grants, and (if an active
   *  annual subscription exists) every currently-active module matching the
   *  student's *current* ageGroup — recomputed fresh every call, never
   *  cached or frozen at purchase time, so a later age-group change or a
   *  newly-added module is picked up automatically. */
  async getUnlockedModuleIds(userId, { includeGrace = false, includeCompleted = true } = {}) {
    const directRows = await Payment.findAll({
      where: { userId, status: 'success', kind: 'module', moduleId: { [Op.ne]: null } },
      attributes: ['moduleId'],
      group: ['moduleId'],
    });
    const moduleIds = new Set(directRows.map((r) => r.moduleId));

    const bundleRows = await Payment.findAll({
      where: { userId, status: 'success', kind: 'bundle' },
      attributes: ['bundleModuleIds'],
    });
    for (const row of bundleRows) {
      for (const id of row.bundleModuleIds ?? []) moduleIds.add(id);
    }

    // Grace keeps a just-lapsed subscription readable for a few days; write
    // paths pass includeGrace: false so reading on is allowed but earning
    // stars isn't. 'module'/'bundle' rows above never expire, so grace
    // doesn't apply to them.
    const cutoff = includeGrace ? new Date(Date.now() - GRACE_PERIOD_DAYS * DAY_MS) : new Date();
    const user = await User.findByPk(userId, { attributes: ['ageGroup'] });
    const activeSubscriptions = await Payment.findAll({
      where: {
        userId,
        status: 'success',
        kind: { [Op.in]: await planService.allKeys() },
        expiresAt: { [Op.gt]: cutoff },
      },
      attributes: ['kind', 'bundleModuleIds'],
    });

    // The free games are open to everyone, paid or not, so they show as
    // playable rather than locked on a brand-new account.
    for (const id of await gameAccessService.freeGameIds(user?.ageGroup)) moduleIds.add(id);

    // Any live subscription opens the whole arcade. Games are not part of a
    // limited plan's module allowance — a child picking 3 modules shouldn't
    // have to spend one of them on a game — so this is deliberately keyed on
    // having a subscription at all rather than on the plan's size.
    if (activeSubscriptions.length > 0) {
      for (const id of await gameAccessService.allGameIds(user?.ageGroup)) moduleIds.add(id);
    }

    // A plan with no module count opens everything the student can reach.
    // A limited plan opens only the modules chosen when it was bought — and
    // every still-running one counts, so renewing with a different set adds
    // to what's open rather than replacing it for the overlap.
    const fullAccessKeys = new Set(
      (await planService.listAll()).filter((p) => p.moduleCount === null).map((p) => p.key)
    );
    if (activeSubscriptions.some((p) => fullAccessKeys.has(p.kind))) {
      const everyModule = await CurriculumModule.findAll({
        where: { category: 'life-skills', archivedAt: null, ageGroup: user?.ageGroup },
        attributes: ['id'],
      });
      for (const mod of everyModule) moduleIds.add(mod.id);
    } else {
      for (const row of activeSubscriptions) {
        for (const id of row.bundleModuleIds ?? []) moduleIds.add(id);
      }
    }

    // Work they already finished stays openable after a subscription ends or
    // is cancelled — it would be punitive to take back a module a child has
    // completed. Read-only though: the write paths pass includeCompleted
    // false, so nothing new can be earned there without paying.
    if (includeCompleted) {
      const completed = await StudentModuleProgress.findAll({
        where: { userId, status: 'completed' },
        attributes: ['moduleId'],
      });
      for (const row of completed) moduleIds.add(row.moduleId);
    }

    return [...moduleIds];
  }

  /** Creates a pending Payment row with a server-generated reference the client
   *  will pass into Paystack Inline — verify() only ever trusts a reference
   *  this service itself issued. In demo mode, `publicKey` is omitted so the
   *  frontend shows its own mock card form instead of Paystack's real popup
   *  (which would reject a dummy key immediately, before any card details). */
  async initializePayment(userId, { kind = 'module', moduleId, moduleIds } = {}) {
    const resolved = await this._resolveAmountAndKind(userId, { kind, moduleId, moduleIds });

    const reference = `shana_${crypto.randomUUID()}`;
    await Payment.create({
      userId,
      reference,
      kind,
      moduleId: resolved.moduleId,
      bundleModuleIds: resolved.bundleModuleIds,
      amountPesewas: resolved.amountPesewas,
      currency: 'GHS',
      channel: 'card',
      status: 'pending',
    });

    return {
      reference,
      amountPesewas: resolved.amountPesewas,
      publicKey: isDemoMode() ? undefined : process.env.PAYSTACK_PUBLIC_KEY,
    };
  }

  /**
   * Records a payment that happened outside Paystack — cash at the centre, a
   * bank transfer, a momo transfer straight to the school's number — and
   * grants the matching entitlement immediately.
   *
   * It goes through the same `_resolveAmountAndKind` → `_markSuccess` path a
   * Paystack payment does, so a manually-unlocked subscription stacks onto an
   * existing window, clamps at month end, flips `hasPaid` and shows up in the
   * ledger exactly like a card one. The only difference is where the money
   * came from, which is what `channel: 'manual'` plus the recorder's id and
   * note record. Paystack is never called and nothing here can be reached by
   * a student — the route is instructor/admin only.
   *
   * `amountPesewas` is an optional override for what was *actually* collected
   * (a negotiated or part-cash figure). Left out, the student is recorded as
   * having paid the standard price for that plan.
   */
  async recordManualPayment(recordedByUserId, { userId, kind = 'module', moduleId, moduleIds, amountPesewas, note } = {}) {
    if (!userId || typeof userId !== 'string') {
      throw Object.assign(new Error('userId is required'), { status: 400 });
    }
    const student = await User.findByPk(userId, { attributes: ['id', 'role'] });
    if (!student) {
      throw Object.assign(new Error('Student not found'), { status: 404 });
    }
    if (student.role !== 'student') {
      throw Object.assign(new Error('Only a student account can be unlocked'), { status: 400 });
    }

    const resolved = await this._resolveAmountAndKind(userId, { kind, moduleId, moduleIds });

    // An override is accepted, but not a nonsensical one: a zero or negative
    // figure would quietly turn the ledger's revenue total into fiction, and
    // a stray extra digit is far likelier than a genuine GH₵100,000 payment.
    let finalAmount = resolved.amountPesewas;
    if (amountPesewas !== undefined && amountPesewas !== null && amountPesewas !== '') {
      const parsed = Number(amountPesewas);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 10_000_000) {
        throw Object.assign(new Error('Enter a collected amount between GH₵0.01 and GH₵100,000'), { status: 400 });
      }
      finalAmount = parsed;
    }

    const trimmedNote = typeof note === 'string' ? note.trim().slice(0, 500) : null;

    const payment = await Payment.create({
      userId,
      reference: `manual_${crypto.randomUUID()}`,
      kind,
      moduleId: resolved.moduleId,
      bundleModuleIds: resolved.bundleModuleIds,
      amountPesewas: finalAmount,
      currency: 'GHS',
      channel: 'manual',
      status: 'pending',
      recordedByUserId,
      note: trimmedNote || null,
    });

    await this._markSuccess(payment);
    await payment.reload();

    return {
      id: payment.id,
      reference: payment.reference,
      kind: payment.kind,
      amountPesewas: payment.amountPesewas,
      expiresAt: payment.expiresAt,
      moduleId: payment.moduleId,
      bundleModuleIds: payment.bundleModuleIds,
    };
  }

  /**
   * Starts a mobile money charge (MTN / Telecel / AirtelTigo) for a Ghanaian
   * phone number. Unlike card checkout, this doesn't go through Paystack
   * Inline — the backend talks to Paystack's Charge API directly and the
   * response tells the frontend what to show next:
   *  - 'success': already done (rare, but possible; always true in demo mode).
   *  - 'send_otp': the frontend must collect a one-time code and call
   *    submitMobileMoneyOtp() with it.
   *  - 'pay_offline': the customer approves a prompt on their own phone —
   *    the frontend polls verifyAndRecordPayment() (the same /verify
   *    endpoint card checkout uses) until it resolves.
   */
  async initiateMobileMoneyCharge(userId, email, { phone, provider, kind = 'module', moduleId, moduleIds }) {
    if (!MOBILE_MONEY_PROVIDERS.includes(provider)) {
      throw Object.assign(new Error('Unsupported mobile money provider'), { status: 400 });
    }
    if (!phone || typeof phone !== 'string' || !/^[0-9+]{9,15}$/.test(phone.trim())) {
      throw Object.assign(new Error('Enter a valid phone number'), { status: 400 });
    }
    const resolved = await this._resolveAmountAndKind(userId, { kind, moduleId, moduleIds });

    const reference = `shana_${crypto.randomUUID()}`;
    const payment = await Payment.create({
      userId,
      reference,
      kind,
      moduleId: resolved.moduleId,
      bundleModuleIds: resolved.bundleModuleIds,
      amountPesewas: resolved.amountPesewas,
      currency: 'GHS',
      channel: 'mobile_money',
      provider,
      status: 'pending',
    });

    // TEMPORARY DEMO BYPASS: the phone number was still genuinely collected
    // above — this only replaces the real Paystack Charge API call once the
    // customer has "sent the request", not the whole flow. Remove once real
    // Paystack keys replace the dummy placeholder values.
    if (isDemoMode()) {
      await this._markSuccess(payment);
      return { reference, status: 'success', hasPaid: true, demo: true };
    }

    const data = await paystackClient.initiateMobileMoneyCharge({
      email,
      amountPesewas: resolved.amountPesewas,
      reference,
      phone: phone.trim(),
      provider,
    });

    if (data.status === 'success') {
      await this._markSuccess(payment);
      return { reference, status: 'success', hasPaid: true };
    }
    if (data.status === 'send_otp') {
      return { reference, status: 'send_otp', displayText: data.display_text ?? 'Enter the one-time code sent to your phone.' };
    }
    if (data.status === 'pay_offline') {
      return { reference, status: 'pay_offline', displayText: data.display_text ?? 'Approve the payment prompt on your phone.' };
    }

    await payment.update({ status: 'failed' });
    throw Object.assign(new Error(data.gateway_response || 'Could not start the mobile money payment'), { status: 422 });
  }

  /** Submits the one-time code for a charge that came back `send_otp`. */
  async submitMobileMoneyOtp(reference, otp, { expectedUserId } = {}) {
    const payment = await Payment.findOne({ where: { reference } });
    if (!payment) {
      throw Object.assign(new Error('Payment not found'), { status: 404 });
    }
    if (expectedUserId && payment.userId !== expectedUserId) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    if (payment.status === 'success') {
      return { hasPaid: true };
    }
    if (!otp || typeof otp !== 'string') {
      throw Object.assign(new Error('otp is required'), { status: 400 });
    }

    const data = await paystackClient.submitOtp({ otp, reference });

    if (data.status === 'success') {
      await this._markSuccess(payment);
      return { hasPaid: true };
    }

    throw Object.assign(new Error(data.gateway_response || 'That code did not work — please try again'), { status: 422 });
  }

  /**
   * The shared, idempotent core for card checkout's two verification paths
   * (immediate client callback and the webhook backstop): looks up the
   * Payment by reference, calls Paystack to confirm it really succeeded, and
   * — only then — flips the student's entitlement. Safe to call twice for
   * the same reference; the second call is a no-op once the first succeeds.
   * Also what a mobile money `pay_offline` charge is polled against, since
   * Paystack's transaction-verify endpoint covers Charge API transactions
   * the same way it covers Inline ones. Also what the frontend's mock card
   * form calls once the customer "submits" their (fake) card details.
   *
   * `expectedUserId`, when given (the client-verify path), enforces that a
   * student can only verify their own payment. The webhook path omits it —
   * it's trusted via signature, not a JWT, and has no "current user".
   */
  async verifyAndRecordPayment(reference, { expectedUserId } = {}) {
    const payment = await Payment.findOne({ where: { reference } });
    if (!payment) {
      throw Object.assign(new Error('Payment not found'), { status: 404 });
    }
    if (expectedUserId && payment.userId !== expectedUserId) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    if (payment.status === 'success') {
      return { hasPaid: true };
    }

    // TEMPORARY DEMO BYPASS: see isDemoMode() above. Auto-succeed instead of
    // calling Paystack, so the rest of the (real) flow — entitlement, trainer
    // assignment — can be demoed end-to-end with the real placeholder UI still shown.
    if (isDemoMode()) {
      await this._markSuccess(payment);
      return { hasPaid: true, demo: true };
    }

    const data = await paystackClient.verifyTransaction(reference);
    const succeeded = data.status === 'success' && data.amount === payment.amountPesewas;

    if (succeeded) {
      await this._markSuccess(payment);
      return { hasPaid: true };
    }

    await payment.update({ status: 'failed', paidAt: null });
    throw Object.assign(new Error('Payment could not be verified'), { status: 422 });
  }

  /** Records a payment as successful and grants entitlement, atomically.
   *  For kind='annual', sets expiresAt (entitlement expiry starts now, not
   *  at initial pending-creation time). For kind='bundle', re-validates
   *  each module id right before committing — a module could have been
   *  archived, or the student's Level status could have shifted, in the
   *  minutes between initialize and a mobile-money verify; any id that no
   *  longer qualifies is silently dropped (logged) rather than failing an
   *  already-Paystack-approved payment. */
  async _markSuccess(payment) {
    const paidAt = new Date();
    let bundleModuleIds = payment.bundleModuleIds;
    let expiresAt = null;

    if (await planService.isSubscriptionKind(payment.kind)) {
      expiresAt = await this._nextExpiry(payment.userId, payment.kind);
    }

    if (Array.isArray(bundleModuleIds) && bundleModuleIds.length) {
      // Re-check only that each module still EXISTS and is still sellable —
      // it could have been archived between checkout and verification.
      //
      // Deliberately no Level check: the plans now name more modules than a
      // student can reach today (a 3-month plan picks six while Level 1 holds
      // three), so dropping Level-locked picks here would silently bin most
      // of what the family just paid for. Level order still decides when a
      // module can be started; owning the slot early is the point.
      const stillValid = [];
      for (const id of bundleModuleIds) {
        try {
          await this._assertUnlockableModule(id);
          stillValid.push(id);
        } catch (err) {
          console.warn(`Payment ${payment.reference}: module ${id} is no longer available — dropped. (${err.message})`);
        }
      }
      bundleModuleIds = stillValid;
    }

    const transaction = await sequelize.transaction();
    try {
      await payment.update({ status: 'success', paidAt, expiresAt, bundleModuleIds }, { transaction });
      const userUpdates = { hasPaid: true };
      await User.update(userUpdates, { where: { id: payment.userId }, transaction });
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
}

module.exports = new PaymentService();
