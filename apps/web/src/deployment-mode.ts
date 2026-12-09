/** Build-time separation: the demo never falls back to a real API. */
export const demoMode = import.meta.env.MODE === 'demo';
