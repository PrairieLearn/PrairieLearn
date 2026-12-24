import { floor } from 'es-toolkit/compat';

export function formatFloat(x: number | null, numDecDigits = 2) {
  if (Number.isFinite(x) && typeof x === 'number') {
    return x.toFixed(numDecDigits);
  } else {
    return '—';
  }
}

export function formatPoints(x: number | null, numDecDigits = 2) {
  if (Number.isFinite(x) && typeof x === 'number') {
    const formatted = formatFloat(floor(x, numDecDigits), numDecDigits);
    return formatted.includes('.') ? formatted.replace(/\.?0+$/, '') : formatted;
  } else {
    return '—';
  }
}

export function formatPointsOrList(v: number | number[] | null) {
  if (Array.isArray(v)) {
    return v.map((p) => formatPoints(p)).join(', ');
  } else {
    return formatPoints(v);
  }
}
