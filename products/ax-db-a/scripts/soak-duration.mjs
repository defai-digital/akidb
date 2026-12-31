// Licensed under the Apache License, Version 2.0.

export const hour = 3_600_000;
export const releaseHours = 4;
export const extendedHours = 24;

export function soakMode(hours) {
  if (hours === undefined) return 'smoke';
  if (hours === releaseHours) return 'candidate-4h';
  if (hours === extendedHours) return 'extended-24h';
  return 'trial';
}
