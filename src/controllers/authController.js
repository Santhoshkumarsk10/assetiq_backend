const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { User, Role, Permission, Location } = require('../models');
const { logAction } = require('../utils/auditLogger');
const { authenticator } = require('otplib');
const qrcode = require('qrcode');
const crypto = require('crypto');
const { sendEmail } = require('../utils/mail');
const {
  isValidEmail,
  isValidPhone,
  isValidName,
  isValidSha256,
  isValidResetToken
} = require('../utils/validators');
require('dotenv').config();

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('[FATAL] JWT_SECRET env var is not set');
const JWT_EXPIRY = process.env.JWT_EXPIRY || '8h';


function getExpiryMs(expiryStr) {
  const match = String(expiryStr).match(/^(\d+)([smhd])$/i);
  if (!match) return 15 * 60 * 1000;
  const value = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  switch (unit) {
    case 's': return value * 1000;
    case 'm': return value * 60 * 1000;
    case 'h': return value * 60 * 60 * 1000;
    case 'd': return value * 24 * 60 * 60 * 1000;
    default: return 15 * 60 * 1000;
  }
}

/**
 * Handle API Login
 */
async function login(req, res) {
  const { loginIdentifier, password } = req.body;

  if (!loginIdentifier || !password) {
    return res.status(400).json({ error: 'Email/Username and Password are required.' });
  }

  const trimmedIdentifier = String(loginIdentifier).trim();
  if (trimmedIdentifier.length < 2) {
    return res.status(400).json({ error: 'Invalid email, username, or phone format.' });
  }

  if (!isValidSha256(password)) {
    return res.status(400).json({ error: 'Invalid credentials format.' });
  }

  try {
    // Find user by email, username (name), or phone
    const user = await User.findOne({
      where: {
        [User.sequelize.Sequelize.Op.or]: [
          { email: trimmedIdentifier.toLowerCase() },
          { name: trimmedIdentifier },
          { phone: trimmedIdentifier }
        ]
      },
      include: [
        {
          model: Role,
          as: 'role',
          include: [{ model: Permission, as: 'permissions' }]
        },
        {
          model: Location,
          as: 'location'
        }
      ]
    });

    if (!user) {
      return res.status(401).json({ error: 'Invalid login credentials.' });
    }

    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Your account is inactive. Please contact support.' });
    }

    // Verify password
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid login credentials.' });
    }

    // MFA is enabled — issue a short-lived tempToken
    if (user.mfa_enabled) {
      const tempToken = jwt.sign({ id: user.id, mfaPending: true }, JWT_SECRET, { expiresIn: '5m' });

      if (!user.mfa_secret) {
        // First-time MFA setup: generate a TOTP secret, persist it as pending in DB
        const secret = authenticator.generateSecret();
        const keyuri = authenticator.keyuri(user.email, 'Aux AssetCare', secret);
        const qrCode = await qrcode.toDataURL(keyuri);

        // Store as pending — will be committed once the user verifies the first OTP
        user.mfa_pending_secret = secret;
        await user.save();

        return res.json({
          mfaRequired: true,
          mfaSetup: true,
          qrCode,
          // NOTE: secret is NOT sent to the client — it is fetched from DB during verification
          tempToken
        });
      } else {
        // Existing MFA — just prompt for OTP
        return res.json({
          mfaRequired: true,
          mfaSetup: false,
          tempToken
        });
      }
    }

    // Slim JWT payload — permissions re-loaded from DB on every request by authMiddleware
    const permissions = user.role && user.role.permissions
      ? user.role.permissions.map(p => p.name)
      : [];

    const tokenPayload = { id: user.id, email: user.email };

    // Sign JWT
    const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: JWT_EXPIRY });

    // Set httpOnly cookie with strict SameSite
    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: getExpiryMs(JWT_EXPIRY)
    });

    // Write audit log entry
    await logAction({
      userId: user.id,
      action: 'USER_LOGIN_API',
      entityType: 'User',
      entityId: user.id,
      details: `Successful API login for user: ${user.email}`,
      req
    });

    // Return JSON response
    return res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        employee_id: user.employee_id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role ? user.role.name : 'User',
        location: user.location ? user.location.name : null,
        location_id: user.location_id,
        permissions
      }
    });

  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Internal server error during login.' });
  }
}

/**
 * Handle API Logout
 */
async function logout(req, res) {
  try {
    if (req.user) {
      await logAction({
        userId: req.user.id,
        action: 'USER_LOGOUT_API',
        entityType: 'User',
        entityId: req.user.id,
        details: `Successful API logout for user: ${req.user.email}`,
        req
      });
    }

    res.clearCookie('token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict'
    });
    return res.json({ message: 'Logout successful' });
  } catch (error) {
    console.error('Logout error:', error);
    return res.status(500).json({ error: 'Internal server error during logout.' });
  }
}

/**
 * Handle GET current session profile (me)
 */
async function me(req, res) {
  return res.json({ user: req.user });
}

/**
 * Verify MFA Challenge (during login setup/verification)
 */
async function verifyMfa(req, res) {
  const { tempToken, otp, mfaSecret } = req.body;

  if (!tempToken || !otp) {
    return res.status(400).json({ error: 'Temporary token and OTP code are required.' });
  }

  try {
    const decoded = jwt.verify(tempToken, JWT_SECRET);
    if (!decoded.mfaPending) {
      return res.status(401).json({ error: 'Invalid authentication context.' });
    }

    const user = await User.findByPk(decoded.id, {
      include: [
        {
          model: Role,
          as: 'role',
          include: [{ model: Permission, as: 'permissions' }]
        },
        {
          model: Location,
          as: 'location'
        }
      ]
    });

    if (!user) {
      return res.status(401).json({ error: 'User account not found.' });
    }

    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Your account is inactive. Please contact support.' });
    }

    // H-03 Fix: Read the pending MFA secret from DB — never trust a client-supplied secret
    let secretToVerify = user.mfa_secret;
    const isFirstSetup = !user.mfa_secret && !!user.mfa_pending_secret;

    if (isFirstSetup) {
      if (!user.mfa_pending_secret) {
        return res.status(400).json({ error: 'MFA setup session expired. Please log in again.' });
      }
      secretToVerify = user.mfa_pending_secret;
    }

    const isValid = authenticator.verify({ token: otp, secret: secretToVerify });
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid authenticator code. Please try again.' });
    }

    if (isFirstSetup) {
      // Commit the pending secret as permanent and clear the pending one
      user.mfa_secret = user.mfa_pending_secret;
      user.mfa_pending_secret = null;
      await user.save();
    }

    // Slim JWT payload — permissions re-loaded from DB on every request by authMiddleware
    const permissions = user.role && user.role.permissions
      ? user.role.permissions.map(p => p.name)
      : [];

    const tokenPayload = { id: user.id, email: user.email };

    // Sign JWT
    const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: JWT_EXPIRY });

    // Set httpOnly cookie with strict SameSite
    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      maxAge: getExpiryMs(JWT_EXPIRY)
    });

    // Write audit log entry
    await logAction({
      userId: user.id,
      action: 'USER_LOGIN_MFA_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      details: `Successful MFA login for user: ${user.email}`,
      req
    });

    // Return JSON response
    return res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        employee_id: user.employee_id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role ? user.role.name : 'User',
        location: user.location ? user.location.name : null,
        location_id: user.location_id,
        permissions
      }
    });

  } catch (error) {
    console.error('MFA verification error:', error);
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'MFA session expired. Please log in again.' });
    }
    return res.status(500).json({ error: 'Internal server error during MFA verification.' });
  }
}

/**
 * Request Password Reset (6-Digit Email OTP)
 */
async function forgotPassword(req, res) {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ error: 'Email is required.' });
  }

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Invalid email format.' });
  }

  try {
    const user = await User.findOne({ where: { email } });
    if (!user) {
      return res.status(404).json({ error: 'No account found with this email address.' });
    }

    if (user.status !== 'active') {
      return res.status(403).json({ error: 'This user account is inactive.' });
    }

    // Progressive resend cooldown: 30s -> 60s -> 120s -> 300s
    const RESEND_COOLDOWNS_SEC = [30, 60, 120, 300];
    const nowMs = Date.now();
    let nextResendCount = 0;

    if (user.reset_token && user.reset_token_expiry && new Date(user.reset_token_expiry) > new Date()) {
      const parts = String(user.reset_token).split(':');
      const prevResendCount = parseInt(parts[2] || '0', 10);
      const lastSentTs = parseInt(parts[3] || '0', 10);
      if (lastSentTs > 0) {
        const requiredWait = RESEND_COOLDOWNS_SEC[Math.min(prevResendCount, RESEND_COOLDOWNS_SEC.length - 1)];
        const elapsedSec = Math.floor((nowMs - lastSentTs) / 1000);
        if (elapsedSec < requiredWait) {
          const remaining = requiredWait - elapsedSec;
          return res.status(429).json({
            error: `Please wait ${remaining}s before requesting another code.`,
            retryAfter: remaining
          });
        }
        nextResendCount = prevResendCount + 1;
      }
    }

    const nextWaitSec = RESEND_COOLDOWNS_SEC[Math.min(nextResendCount, RESEND_COOLDOWNS_SEC.length - 1)];

    // Generate cryptographically random 6-digit OTP, store SHA-256 hash + attempts + resendCount + lastSentTs
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    const expiry = new Date(nowMs + 10 * 60 * 1000); // 10 minutes

    user.reset_token = `${otpHash}:0:${nextResendCount}:${nowMs}`;
    user.reset_token_expiry = expiry;
    await user.save();

    const mailHtml = `
      <div style="font-family: Inter, sans-serif; max-width: 560px; margin: 0 auto; padding: 28px; border: 1px solid #e2e8f0; border-radius: 16px; background: #ffffff;">
        <h2 style="color: #0B1730; margin: 0 0 12px;">Password Reset Verification Code</h2>
        <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0 0 20px;">
          Use the 6-digit code below to reset your Aux AssetCare password. This code is valid for <strong>10 minutes</strong>.
        </p>
        <div style="margin: 24px 0; padding: 18px; background: #F4F6FA; border: 1px dashed #0D9488; border-radius: 12px; text-align: center;">
          <span style="font-size: 32px; font-weight: 800; letter-spacing: 0.3em; color: #0B1730; font-family: monospace;">${otp}</span>
        </div>
        <p style="color: #64748b; font-size: 12px; margin: 0;">If you did not request a password reset, you can safely ignore this email.</p>
      </div>
    `;

    await sendEmail({
      to: user.email,
      subject: 'Aux AssetCare — Your 6-Digit Password Reset Code',
      html: mailHtml
    });

    await logAction({
      userId: user.id,
      action: 'USER_PASSWORD_RESET_REQUEST',
      entityType: 'User',
      entityId: user.id,
      details: `Password reset OTP requested for email: ${user.email}`,
      req
    });

    return res.json({
      message: 'A 6-digit verification code has been sent to your email.',
      retryAfter: nextWaitSec
    });
  } catch (error) {
    console.error('Forgot password error:', error);
    return res.status(500).json({ error: 'Internal server error processing request.' });
  }
}

/**
 * Helper to verify hashed 6-digit reset OTP with max 5 attempts & 10-min expiry
 */
async function validateStoredResetOtp(user, otp) {
  if (!user || !user.reset_token || !user.reset_token_expiry) {
    return { ok: false, status: 400, error: 'Invalid or expired verification code.' };
  }

  if (new Date(user.reset_token_expiry) <= new Date()) {
    user.reset_token = null;
    user.reset_token_expiry = null;
    await user.save();
    return { ok: false, status: 400, error: 'Verification code has expired. Please request a new one.' };
  }

  const [storedHash, attemptsStr, resendCountStr = '0', lastSentTsStr = '0'] = String(user.reset_token).split(':');
  const attempts = parseInt(attemptsStr || '0', 10);

  if (!storedHash || storedHash.length !== 64) {
    return { ok: false, status: 400, error: 'Invalid verification code.' };
  }

  if (attempts >= 5) {
    user.reset_token = null;
    user.reset_token_expiry = null;
    await user.save();
    return { ok: false, status: 429, error: 'Too many failed attempts. Please request a new code.' };
  }

  const incomingHash = crypto.createHash('sha256').update(String(otp).trim()).digest('hex');
  const match = crypto.timingSafeEqual(Buffer.from(storedHash, 'hex'), Buffer.from(incomingHash, 'hex'));

  if (!match) {
    const nextAttempts = attempts + 1;
    if (nextAttempts >= 5) {
      user.reset_token = null;
      user.reset_token_expiry = null;
      await user.save();
      return { ok: false, status: 429, error: 'Too many failed attempts. Please request a new code.' };
    }
    user.reset_token = `${storedHash}:${nextAttempts}:${resendCountStr}:${lastSentTsStr}`;
    await user.save();
    return {
      ok: false,
      status: 400,
      error: `Invalid verification code. ${5 - nextAttempts} attempt${5 - nextAttempts === 1 ? '' : 's'} remaining.`
    };
  }

  return { ok: true };
}

/**
 * Verify 6-Digit Password Reset OTP (step before entering new password)
 */
async function verifyResetOtp(req, res) {
  const email = String(req.body.email || '').trim().toLowerCase();
  const otp = String(req.body.otp || '').trim();

  if (!isValidEmail(email) || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ valid: false, error: 'Valid email and 6-digit verification code are required.' });
  }

  try {
    const user = await User.findOne({ where: { email } });
    if (!user || user.status !== 'active') {
      return res.status(400).json({ valid: false, error: 'Invalid or expired verification code.' });
    }

    const check = await validateStoredResetOtp(user, otp);
    if (!check.ok) {
      return res.status(check.status).json({ valid: false, error: check.error });
    }

    return res.json({ valid: true, message: 'Verification code confirmed.' });
  } catch (error) {
    console.error('Verify reset OTP error:', error);
    return res.status(500).json({ valid: false, error: 'Internal server error verifying code.' });
  }
}

/**
 * Reset Password using 6-Digit OTP (or legacy Token)
 */
async function resetPassword(req, res) {
  const { token, email, otp, newPassword } = req.body;

  if (!newPassword || !isValidSha256(newPassword)) {
    return res.status(400).json({ error: 'Invalid password format.' });
  }

  try {
    let user = null;

    if (email && otp) {
      const normalizedEmail = String(email).trim().toLowerCase();
      if (!isValidEmail(normalizedEmail) || !/^\d{6}$/.test(String(otp).trim())) {
        return res.status(400).json({ error: 'Valid email and 6-digit verification code are required.' });
      }
      user = await User.findOne({ where: { email: normalizedEmail } });
      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired verification code.' });
      }
      if (user.status !== 'active') {
        return res.status(403).json({ error: 'This user account is inactive.' });
      }
      const check = await validateStoredResetOtp(user, otp);
      if (!check.ok) {
        return res.status(check.status).json({ error: check.error });
      }
    } else {
      if (!token || !isValidResetToken(token)) {
        return res.status(400).json({ error: 'Invalid or expired password reset token.' });
      }
      const { Op } = require('sequelize');
      user = await User.findOne({
        where: {
          reset_token: token,
          reset_token_expiry: { [Op.gt]: new Date() }
        }
      });
      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired password reset token.' });
      }
      if (user.status !== 'active') {
        return res.status(403).json({ error: 'This user account is inactive.' });
      }
    }

    // Hash and update
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedPassword;
    user.reset_token = null;
    user.reset_token_expiry = null;
    await user.save();

    await logAction({
      userId: user.id,
      action: 'USER_PASSWORD_RESET_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      details: `Password reset successfully for user: ${user.email}`,
      req
    });

    return res.json({ message: 'Password has been reset successfully.' });
  } catch (error) {
    console.error('Reset password error:', error);
    return res.status(500).json({ error: 'Internal server error resetting password.' });
  }
}

/**
 * Change Password (Authenticated)
 */
async function changePassword(req, res) {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current password and new password are required.' });
  }

  if (!isValidSha256(currentPassword) || !isValidSha256(newPassword)) {
    return res.status(400).json({ error: 'Invalid password format.' });
  }

  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    // Verify current password
    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Invalid current password.' });
    }

    // Hash and update
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedPassword;
    await user.save();

    await logAction({
      userId: user.id,
      action: 'USER_PASSWORD_CHANGE_SUCCESS',
      entityType: 'User',
      entityId: user.id,
      details: `Password changed successfully for user: ${user.email}`,
      req
    });

    return res.json({ message: 'Password has been updated successfully.' });
  } catch (error) {
    console.error('Change password error:', error);
    return res.status(500).json({ error: 'Internal server error changing password.' });
  }
}

/**
 * Update Profile Details (Authenticated)
 */
async function updateProfile(req, res) {
  const { name, phone } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Name is required.' });
  }

  if (!isValidName(name)) {
    return res.status(400).json({ error: 'Name must be between 2 and 100 characters, containing only letters, spaces, hyphens, and apostrophes.' });
  }

  if (phone && !isValidPhone(phone)) {
    return res.status(400).json({ error: 'Invalid contact phone format. Please use standard characters (+, digits, spaces, hyphens).' });
  }

  try {
    const user = await User.findByPk(req.user.id, {
      include: [
        {
          model: Role,
          as: 'role',
          include: [{ model: Permission, as: 'permissions' }]
        },
        {
          model: Location,
          as: 'location'
        }
      ]
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    // Check if phone is being changed and is already taken
    if (phone && phone !== user.phone) {
      const existingPhone = await User.findOne({ where: { phone } });
      if (existingPhone && existingPhone.id !== user.id) {
        return res.status(400).json({ error: 'This contact phone number is already registered to another user.' });
      }
    }

    user.name = name.trim();
    user.phone = phone || null;
    await user.save();

    await logAction({
      userId: user.id,
      action: 'USER_PROFILE_UPDATE',
      entityType: 'User',
      entityId: user.id,
      details: `Profile details updated for user: ${user.email}`,
      req
    });

    const permissions = user.role && user.role.permissions 
      ? user.role.permissions.map(p => p.name) 
      : [];

    return res.json({
      message: 'Profile updated successfully.',
      user: {
        id: user.id,
        employee_id: user.employee_id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role ? user.role.name : 'User',
        location: user.location ? user.location.name : null,
        location_id: user.location_id,
        permissions
      }
    });
  } catch (error) {
    console.error('Update profile error:', error);
    return res.status(500).json({ error: 'Internal server error updating profile.' });
  }
}

/**
 * Check if an account exists for the given email before password step
 */
async function checkEmail(req, res) {
  const rawIdentifier = req.body.email || req.body.loginIdentifier || '';
  const trimmed = String(rawIdentifier).trim();

  if (!trimmed || trimmed.length < 2) {
    return res.status(400).json({ exists: false, error: 'Please enter a valid email address or username.' });
  }

  try {
    const user = await User.findOne({
      where: {
        [User.sequelize.Sequelize.Op.or]: [
          { email: trimmed.toLowerCase() },
          { name: trimmed },
          { phone: trimmed }
        ]
      },
      attributes: ['id', 'name', 'email', 'status', 'mfa_enabled']
    });

    if (!user) {
      return res.json({ exists: false, error: 'No account found with this email or username.' });
    }

    if (user.status === 'resigned') {
      return res.status(403).json({ exists: false, error: 'This account has been deactivated. Contact your administrator.' });
    }

    return res.json({
      exists: true,
      user: {
        name: user.name,
        email: user.email,
        mfaEnabled: Boolean(user.mfa_enabled)
      }
    });
  } catch (error) {
    console.error('Check email error:', error);
    return res.status(500).json({ exists: false, error: 'Internal server error checking account.' });
  }
}

module.exports = {
  login,
  checkEmail,
  logout,
  me,
  verifyMfa,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  changePassword,
  updateProfile
};
