const router = require('express').Router();
const { authenticate, authorize } = require('../middleware/auth');
const pricingService = require('../services/pricingService');
const planService = require('../services/planService');
const paymentService = require('../services/paymentService');

/**
 * Admin-editable settings. Only pricing for now.
 *
 * Admin-only on both read and write: a price list is public enough through
 * /payments/plans, but the defaults and who last changed what are internal.
 */

/** Current prices, what they'd be untouched, and the plan maths as students
 *  will see it — so the portal can show the resulting discounts without
 *  recomputing them in the browser and risking a different answer. */
router.get('/pricing', authenticate, authorize('instructor', 'admin'), async (req, res, next) => {
  try {
    res.json({
      prices: await pricingService.getPrices(),
      defaults: pricingService.getDefaults(),
      plans: await paymentService.listPlans(),
    });
  } catch (err) {
    next(err);
  }
});

/** Partial update — only the keys sent are changed. Returns the same shape
 *  as GET so the portal re-renders from the server's answer rather than
 *  assuming its own input was accepted verbatim. */
router.put('/pricing', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    await pricingService.updatePrices(req.body?.prices, req.user.id);
    res.json({
      prices: await pricingService.getPrices(),
      defaults: pricingService.getDefaults(),
      plans: await paymentService.listPlans(),
    });
  } catch (err) {
    next(err);
  }
});

/** Drops an override so the price follows its env default again. */
router.delete('/pricing/:key', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    await pricingService.resetPrice(req.params.key);
    res.json({
      prices: await pricingService.getPrices(),
      defaults: pricingService.getDefaults(),
      plans: await paymentService.listPlans(),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * The subscription catalogue. Admins add and retire plans here; prices for
 * a plan live on the plan itself, so /pricing now only covers the one-off
 * bundle.
 */

/** Every plan, retired ones included, with how many subscriptions still run
 *  on each — an admin shouldn't retire a plan without seeing that. */
router.get('/plans', authenticate, authorize('instructor', 'admin'), async (req, res, next) => {
  try {
    const plans = await planService.listAll();
    const { Payment } = require('../models');
    const { Op } = require('sequelize');
    const rows = await Promise.all(plans.map(async (plan) => ({
      key: plan.key,
      name: plan.name,
      months: plan.months,
      moduleCount: plan.moduleCount,
      amountPesewas: plan.amountPesewas,
      sortOrder: plan.sortOrder,
      archivedAt: plan.archivedAt,
      activeSubscriptions: await Payment.count({
        where: { kind: plan.key, status: 'success', expiresAt: { [Op.gt]: new Date() } },
      }),
      everSold: await Payment.count({ where: { kind: plan.key, status: 'success' } }),
    })));
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

function readPlanBody(body) {
  const moduleCountRaw = body?.moduleCount;
  return {
    key: typeof body?.key === 'string' ? body.key.trim().toLowerCase() : undefined,
    name: body?.name,
    months: Number(body?.months),
    // Blank means full access, which the table stores as null.
    moduleCount:
      moduleCountRaw === null || moduleCountRaw === undefined || moduleCountRaw === ''
        ? null
        : Number(moduleCountRaw),
    amountPesewas: Number(body?.amountPesewas),
    ...(body?.sortOrder !== undefined ? { sortOrder: Number(body.sortOrder) } : {}),
  };
}

router.post('/plans', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    res.status(201).json(await planService.create(readPlanBody(req.body)));
  } catch (err) {
    next(err);
  }
});

router.put('/plans/:key', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    res.json(await planService.update(req.params.key, readPlanBody(req.body)));
  } catch (err) {
    next(err);
  }
});

/** Retires a plan. Not a delete: anyone already on it keeps their access to
 *  expiry, and the ledger keeps showing its name. The response says how many
 *  subscriptions are still running on it. */
router.delete('/plans/:key', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    const { plan, stillRunning } = await planService.archive(req.params.key);
    res.json({ plan, stillRunning });
  } catch (err) {
    next(err);
  }
});

/** Puts a retired plan back on sale. */
router.post('/plans/:key/restore', authenticate, authorize('admin'), async (req, res, next) => {
  try {
    res.json(await planService.restore(req.params.key));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
