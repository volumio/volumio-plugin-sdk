// G5: judges how the plugin behaved when stopped and when started with the network cut.
// Pure: the sandbox run collects the facts, this only judges them.

// Seconds. Start: at boot Volumio stops waiting for onStart after 30 s.
// ponytail: stop 10 s is a first guess; the calibration runs say whether it holds.
export const LIMITS = { start: 30, stop: 10 };

/**
 * @typedef {{
 *   restarts: number,          times the backend restarted or died during the run
 *   startSeconds?: number,     how long onStart took, recorded to set a start limit; not judged yet
 *   stopSeconds?: number,      how long the plugin took to stop; none when it did not stop
 *   leftovers: string[],       command lines still running after the stop that did not run before the start
 *   startedOffline?: boolean,  whether it started with the network cut; none when that was not tried
 *   broken?: string,           why the run could not go on, when it could not
 *   started?: boolean,         false when the plugin never started: only crashes are judged then
 * }} Faults
 */

/**
 * Every finding is an error, whatever file the plugin's manifest comes from.
 * @param {Faults} faults   the sandbox run of the plugin
 * @param {{ baseline?: Faults }} [options]  baseline: the same run of the hello example
 */
export function g5(faults, { baseline } = {}) {
  const finding = (rule, message, fix) => ({ rule, severity: 'error', message, fix });
  const leftovers = faults.leftovers.filter((p) => !(baseline?.leftovers ?? []).includes(p));
  const stop = faults.stopSeconds;
  const crash = faults.restarts > (baseline?.restarts ?? 0);
  if (faults.started === false) {
    return crash ? [finding('G5.crash', 'Volumio\'s backend restarted or died while the plugin was starting',
      'Catch every error in onStart: an exception or a rejected promise must not reach the backend')] : [];
  }
  return [
    ...(crash
      ? [finding('G5.crash', `Volumio's backend restarted or died while the plugin ran${faults.broken ? `: ${faults.broken}` : ''}`,
        'Catch every error in the plugin: an exception or a rejected promise must not reach the backend')]
      : faults.broken ? [finding('G5.crash', `the fault run could not finish: ${faults.broken}`, 'Run volumio-plugin deploy on a device and read the log')] : []),
    ...(stop === undefined && !faults.broken ? [finding('G5.stop', 'it did not stop', 'Resolve the promise onStop returns')] : []),
    ...(stop > LIMITS.stop ? [finding('G5.stop', `it took ${stop} s to stop, more than ${LIMITS.stop}`, 'Resolve onStop once the plugin has let go of what it holds; do not wait on the network')] : []),
    ...leftovers.map((p) => finding('G5.leftover', `still running after the plugin stopped: ${p}`, 'Stop every process and service the plugin started, in onStop')),
    ...(faults.startedOffline === false
      ? [finding('G5.offline', `with the network cut it did not start within ${LIMITS.start} s`, 'Resolve onStart even when the network is down: report the error and retry later')]
      : []),
  ];
}
