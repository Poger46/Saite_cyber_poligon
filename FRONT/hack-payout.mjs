// Both wallets use the target's level at the start of the incident.
export function hackPayout(level, multiplier = 1) {
  if (!Number.isInteger(level) || level < 1 || level > 5) throw new RangeError('Invalid target level');
  if (![0, 0.5, 1].includes(multiplier)) throw new RangeError('Invalid repeat multiplier');
  return {
    credits: Math.round(250 * level * multiplier),
    personalCredits: Math.round(50 * level * multiplier)
  };
}

export function splitHackCredits(reward, percent) {
  const total = reward.credits + reward.personalCredits;
  const personalCredits = Math.floor(total * percent / 100);
  return {credits:total - personalCredits, personalCredits};
}
