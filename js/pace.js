// Moving-time estimates by mode of transport.
//
// MapTracer joins waypoints with straight lines instead of following roads or paths, so the mode
// can't change the route itself. What it changes is how long that line is expected to take,
// using the elevation profile for walking and cycling.

import { clamp } from './geo.js';

export const MODES = {
  walk: { label: 'Walk', activity: 'Walking', gpx: 'hiking' },
  run: { label: 'Run', activity: 'Running', gpx: 'running' },
  bike: { label: 'Bike', activity: 'Cycling', gpx: 'cycling' },
  car: { label: 'Car', activity: 'Driving', gpx: 'driving' },
};
export const DEFAULT_MODE = 'walk';
export const DEFAULT_RUN_KMH = 10; // 6:00 per km

/** Which mode's paths a mode follows: running uses walking's. */
export const routeMode = (mode) => (mode === 'run' ? 'walk' : mode);

const KMH = 1 / 3.6;

// Tobler's hiking function: 5 km/h on the flat, 6 km/h at best on a gentle 5% descent, and
// slower on climbs and steep descents.
function walkSpeed(grade) {
  return 6 * Math.exp(-3.5 * Math.abs(clamp(grade, -1, 1) + 0.05)) * KMH;
}

// Running: the speed you set on the flat, scaled by hills in the same proportion as walking.
function runSpeed(grade, flatKmh = DEFAULT_RUN_KMH) {
  return flatKmh * KMH * (walkSpeed(grade) / walkSpeed(0));
}

// A recreational rider holding a steady 110 W: the speed at which that power balances rolling
// resistance, gravity and air drag on the grade. About 22 km/h on the flat, never below 4 km/h
// (walking the bike up a wall), and capped at 40 km/h downhill for braking.
const RIDER = { watts: 110, kg: 85, crr: 0.008, cda: 0.5, rho: 1.2 };
function bikeSpeed(grade) {
  const { watts, kg, crr, cda, rho } = RIDER;
  const theta = Math.atan(clamp(grade, -1, 1));
  const force = kg * 9.81 * (crr * Math.cos(theta) + Math.sin(theta));
  const drag = 0.5 * rho * cda;
  // Power needed, drag·v³ + force·v, crosses `watts` exactly once for v > 0, so bisect for it.
  let lo = 0;
  let hi = 30;
  for (let i = 0; i < 40; i++) {
    const v = (lo + hi) / 2;
    if (drag * v ** 3 + force * v < watts) lo = v;
    else hi = v;
  }
  return clamp(lo, 4 * KMH, 40 * KMH);
}

// On a straight segment there are no roads to time, so driving is a flat average along the line.
// Segments that follow roads use the router's own travel time instead (see app.js).
const CAR_SPEED = 60 * KMH;

const SPEED = { walk: walkSpeed, run: runSpeed, bike: bikeSpeed, car: () => CAR_SPEED };

/** Speed in m/s for a mode on a grade (rise / run); `runKmh` is the running speed on the flat. */
export function speedFor(mode, grade = 0, runKmh = DEFAULT_RUN_KMH) {
  return (SPEED[mode] || walkSpeed)(grade, runKmh);
}

/**
 * Cumulative moving time along the route, as [{d, t}] in meters and seconds.
 * `samples` is the elevation profile ([{d, e}]); without one the route is treated as flat.
 */
export function timeline(mode, samples, total, runKmh = DEFAULT_RUN_KMH) {
  const speed = (grade) => speedFor(mode, grade, runKmh);
  if (!(samples?.length > 1)) return [{ d: 0, t: 0 }, { d: total, t: total / speed(0) }];
  const out = [{ d: samples[0].d, t: 0 }];
  let t = 0;
  for (let i = 0; i < samples.length - 1; ) {
    // Stretches of at least 50 m, so terrain-model noise doesn't read as steep grades.
    let j = i + 1;
    while (j < samples.length - 1 && samples[j].d - samples[i].d < 50) j++;
    const run = samples[j].d - samples[i].d;
    const a = samples[i].e;
    const b = samples[j].e;
    if (run > 0) t += run / speed(a != null && b != null ? (b - a) / run : 0);
    out.push({ d: samples[j].d, t });
    i = j;
  }
  return out;
}

/** Moving time (seconds) to distance d along a timeline. */
export function timeAt(line, d) {
  if (!line.length) return 0;
  let lo = 0;
  let hi = line.length - 1;
  if (d <= line[0].d) return line[0].t;
  if (d >= line[hi].d) return line[hi].t;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (line[mid].d <= d) lo = mid;
    else hi = mid;
  }
  const span = line[hi].d - line[lo].d;
  return span > 0 ? line[lo].t + ((line[hi].t - line[lo].t) * (d - line[lo].d)) / span : line[lo].t;
}

/** A duration split into number and unit: "42" min under an hour, otherwise "3:05" h. */
export function durationParts(seconds) {
  const mins = Math.round(seconds / 60);
  if (mins < 60) return { value: String(seconds > 0 ? Math.max(1, mins) : 0), unit: 'min' };
  return { value: `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`, unit: 'h' };
}

export function formatDuration(seconds) {
  const { value, unit } = durationParts(seconds);
  return `${value} ${unit}`;
}
