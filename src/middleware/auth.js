const jwt = require('jsonwebtoken');

/**
 * Decodes the bearer token onto req.user.
 *
 * `options.allowPendingPasswordChange` exists because an account created by
 * an admin starts on a password that admin has seen. Until the owner replaces
 * it, every route refuses the token — otherwise a "temporary" credential is
 * just a working one that someone else also knows. The handful of routes
 * needed to *perform* that change opt out explicitly, so adding a new route
 * leaves it closed rather than open.
 *
 * The flag is read from the token, not the database, so the check costs
 * nothing. Changing the password issues a fresh token without it.
 */
function makeAuthenticate({ allowPendingPasswordChange = false } = {}) {
  return function authenticate(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ message: 'Invalid token' });
    }

    if (decoded.mustChangePassword && !allowPendingPasswordChange) {
      return res.status(403).json({
        message: 'Set a new password before continuing.',
        code: 'PASSWORD_CHANGE_REQUIRED',
      });
    }

    req.user = decoded;
    next();
  };
}

const authenticate = makeAuthenticate();

/** For the routes that let someone complete the password change itself. */
const authenticatePendingPasswordChange = makeAuthenticate({ allowPendingPasswordChange: true });

function authorize(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    next();
  };
}

module.exports = { authenticate, authenticatePendingPasswordChange, authorize };
