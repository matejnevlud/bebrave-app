export function stripePaymentId(value?: string | null): string | null {
  return value && /^pi_[A-Za-z0-9]+$/.test(value) ? value : null;
}
