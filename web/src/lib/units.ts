/** Imperial display: the viewer works in metres, people read feet and inches. */
export const M_PER_FT = 0.3048

/** 1.7 -> 5′ 7″ */
export function ftIn(m: number): string {
  const neg = m < 0
  let inches = Math.round(Math.abs(m) / 0.0254)
  const ft = Math.floor(inches / 12)
  inches -= ft * 12
  return `${neg ? '−' : ''}${ft}′ ${inches}″`
}

/** 12.3 m -> 40.4 ft (one decimal under 100 ft) */
export function feet(m: number): string {
  const f = m / M_PER_FT
  return `${Math.abs(f) >= 100 ? Math.round(f).toLocaleString() : f.toFixed(1)} ft`
}

export function ftPerS(mps: number): string {
  return `${(mps / M_PER_FT).toFixed(1)} ft/s`
}

export function sqft(m2: number): string {
  return `${Math.round(m2 / (M_PER_FT * M_PER_FT)).toLocaleString()} sq ft`
}
