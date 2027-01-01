/**
 * Access gate evaluator for PLOTBook boards, secret transcript units, and protected notes.
 * Keeps original locked definitions untouched so non-destructive exports stay intact.
 */

export function normalizeGateDescriptor(accessControl) {
  if (!accessControl || typeof accessControl !== 'object') {
    return { gated: false, mode: 'public', hint: '', prompt: '' };
  }
  const mode = String(accessControl.mode || 'public');
  if (mode === 'public' || Boolean(accessControl.isUnlockedInSession)) {
    return { gated: false, mode, hint: accessControl.hint || '', prompt: accessControl.unlockPrompt || '' };
  }
  return {
    gated: true,
    mode,
    hint: String(accessControl.hint || ''),
    prompt: String(accessControl.unlockPrompt || ''),
  };
}

export function normalizeSecretGate(secretGate) {
  if (!secretGate || !secretGate.isSecret) {
    return { secret: false, unlockType: 'none', label: '' };
  }
  return {
    secret: true,
    unlockType: String(secretGate.unlockType || 'click_to_reveal'),
    label: String(secretGate.secretLabel || 'Contenido reservado'),
    blurPreview: Boolean(secretGate.blurPreview),
  };
}

export function verifyPasscodeOrPin(expectedCode, attempt) {
  const cleanExpected = String(expectedCode || '').trim();
  const cleanAttempt = String(attempt || '').trim();
  if (!cleanExpected) return true;
  return cleanAttempt.toLowerCase() === cleanExpected.toLowerCase();
}

export function evaluateBoardAccess(board, attempt = '', unlockedSet = null) {
  if (!board || typeof board !== 'object') return { unlocked: false, reason: 'missing-board' };
  if (unlockedSet?.has(board.id)) return { unlocked: true, mode: 'unlocked' };
  const ac = board.accessControl;
  if (!ac || ac.mode === 'public' || ac.isUnlockedInSession) {
    return { unlocked: true, mode: ac?.mode || 'public' };
  }
  if (ac.mode === 'members_only') {
    return { unlocked: false, mode: 'members_only', hint: ac.hint || '', prompt: ac.unlockPrompt || '' };
  }
  if (attempt && verifyPasscodeOrPin(ac.pinCode, attempt)) {
    return { unlocked: true, mode: ac.mode };
  }
  return {
    unlocked: false,
    mode: ac.mode,
    hint: ac.hint || '',
    prompt: ac.unlockPrompt || '',
  };
}

export function evaluateSecretUnitAccess(unit, attempt = '', unlockedSet = null) {
  if (!unit || !unit.secretGate?.isSecret) return { unlocked: true, secret: false };
  if (unlockedSet?.has(unit.id)) return { unlocked: true, secret: true };
  const gate = unit.secretGate;
  if (gate.unlockType === 'click_to_reveal' && attempt === true) {
    return { unlocked: true, secret: true };
  }
  if (gate.unlockType === 'passcode' && verifyPasscodeOrPin(gate.passcode, attempt)) {
    return { unlocked: true, secret: true };
  }
  return {
    unlocked: false,
    secret: true,
    unlockType: gate.unlockType || 'click_to_reveal',
    label: gate.secretLabel || 'Sección protegida',
  };
}
