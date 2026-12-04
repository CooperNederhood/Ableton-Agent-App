// Live reports linear dial travel in the LOM; Max applies the exponent for display and DSP.
export const lfoRateMaxHz = 40;
export const lfoRateExponent = 8 / 3;

export function lfoRateHz(position: number): number {
  return lfoRateMaxHz * position ** lfoRateExponent;
}

export function lfoRatePosition(hz: number): number {
  return (hz / lfoRateMaxHz) ** (1 / lfoRateExponent);
}
