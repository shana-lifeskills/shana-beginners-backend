const { Op } = require('sequelize');
const { SubscriptionPlan, Payment } = require('../models');

/**
 * The subscription catalogue, which admins now own.
 *
 * Plans used to be three constants in paymentService plus a Postgres enum, so
 * adding one meant a migration and a deploy. They're rows now; everything
 * that needs to know a plan's duration, module allowance or price asks here.
 *
 * Cached per process and invalidated on every write — the catalogue is read
 * on every checkout render and changes a few times a year.
 */

const KEY_PATTERN = /^[a-z][a-z0-9-]{1,38}$/;

/** Keys the one-off products already use; a plan can't claim them. */
const RESERVED_KEYS = new Set(['module', 'bundle']);

const MIN_PESEWAS = 1;
const MAX_PESEWAS = 10_000_000;
const MAX_MONTHS = 60;
const MAX_MODULE_COUNT = 500;

let cache = null;

class PlanService {
  /** Sellable plans, cheapest duration first. */
  async listActive() {
    if (!cache) {
      cache = await SubscriptionPlan.findAll({
        where: { archivedAt: null },
        order: [['sortOrder', 'ASC'], ['months', 'ASC']],
      });
    }
    return cache;
  }

  /** Every plan including retired ones — the admin screen and anything
   *  resolving a historical payment's plan name. */
  async listAll() {
    return SubscriptionPlan.findAll({ order: [['archivedAt', 'ASC'], ['sortOrder', 'ASC'], ['months', 'ASC']] });
  }

  /** Looks up a plan whether or not it is still sold: an active
   *  subscription on a retired plan still has to resolve. */
  async find(key) {
    return SubscriptionPlan.findByPk(key);
  }

  async isSubscriptionKind(key) {
    return Boolean(await this.find(key));
  }

  /** How many modules this plan opens; null means every module. */
  async moduleCountFor(key) {
    const plan = await this.find(key);
    return plan ? plan.moduleCount : null;
  }

  async monthsFor(key) {
    const plan = await this.find(key);
    return plan ? plan.months : null;
  }

  /** Keys of every plan currently on sale — what entitlement queries filter on. */
  async activeKeys() {
    return (await this.listActive()).map((p) => p.key);
  }

  /** Every key ever defined, so a payment made on a since-retired plan is
   *  still recognised as a subscription rather than treated as a one-off. */
  async allKeys() {
    return (await this.listAll()).map((p) => p.key);
  }

  _validate({ key, name, months, moduleCount, amountPesewas }, { isNew }) {
    if (isNew) {
      if (!key || !KEY_PATTERN.test(key)) {
        throw Object.assign(new Error('Key must be lowercase letters, numbers or dashes (2–39 characters)'), { status: 400 });
      }
      if (RESERVED_KEYS.has(key)) {
        throw Object.assign(new Error(`"${key}" is reserved for a one-off purchase`), { status: 400 });
      }
    }
    if (!name || !String(name).trim()) {
      throw Object.assign(new Error('Name is required'), { status: 400 });
    }
    if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) {
      throw Object.assign(new Error(`Duration must be a whole number of months between 1 and ${MAX_MONTHS}`), { status: 400 });
    }
    if (moduleCount !== null && (!Number.isInteger(moduleCount) || moduleCount < 1 || moduleCount > MAX_MODULE_COUNT)) {
      throw Object.assign(new Error('Module count must be a whole number of at least 1, or blank for every module'), { status: 400 });
    }
    if (!Number.isInteger(amountPesewas) || amountPesewas < MIN_PESEWAS || amountPesewas > MAX_PESEWAS) {
      throw Object.assign(new Error('Price must be between GH₵0.01 and GH₵100,000'), { status: 400 });
    }
  }

  async create(input) {
    this._validate(input, { isNew: true });
    if (await SubscriptionPlan.findByPk(input.key)) {
      throw Object.assign(new Error(`A plan with the key "${input.key}" already exists`), { status: 409 });
    }
    const plan = await SubscriptionPlan.create({
      key: input.key,
      name: String(input.name).trim(),
      months: input.months,
      moduleCount: input.moduleCount,
      amountPesewas: input.amountPesewas,
      sortOrder: input.sortOrder ?? input.months,
    });
    cache = null;
    return plan;
  }

  async update(key, input) {
    const plan = await SubscriptionPlan.findByPk(key);
    if (!plan) {
      throw Object.assign(new Error('Plan not found'), { status: 404 });
    }
    this._validate({ ...input, key }, { isNew: false });
    await plan.update({
      name: String(input.name).trim(),
      months: input.months,
      moduleCount: input.moduleCount,
      amountPesewas: input.amountPesewas,
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
    });
    cache = null;
    return plan;
  }

  /**
   * Retires a plan: it stops being sold immediately, but anyone already on
   * it keeps their access until it expires, and the ledger still shows its
   * name. Never a hard delete — a deleted plan would orphan every payment
   * that names it.
   */
  async archive(key) {
    const plan = await SubscriptionPlan.findByPk(key);
    if (!plan) {
      throw Object.assign(new Error('Plan not found'), { status: 404 });
    }
    if (!plan.archivedAt) {
      await plan.update({ archivedAt: new Date() });
      cache = null;
    }
    const stillRunning = await Payment.count({
      where: { kind: key, status: 'success', expiresAt: { [Op.gt]: new Date() } },
    });
    return { plan, stillRunning };
  }

  /** Puts a retired plan back on sale. */
  async restore(key) {
    const plan = await SubscriptionPlan.findByPk(key);
    if (!plan) {
      throw Object.assign(new Error('Plan not found'), { status: 404 });
    }
    if (plan.archivedAt) {
      await plan.update({ archivedAt: null });
      cache = null;
    }
    return plan;
  }

  clearCache() {
    cache = null;
  }
}

module.exports = new PlanService();
