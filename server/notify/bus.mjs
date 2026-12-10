// The one import any server module needs to send a phone alert:
//
//   import { notify } from '../notify/bus.mjs';
//   notify('container-down', { title: 'plex stopped', body: 'Exited (137) 2m ago', url: '/#dashboard', key: 'plex' });
//   notify.clear('container-down', 'plex');   // recovered: the next failure alerts again
//
// payload: { title, body?, url?, key?, urgent? }
//   key     dedupes: the same type + key alerts once until cleared (or the
//           type's repeat window passes, 6 hours by default).
//   url     where a tap opens the app ('/#calls', '/#digest', ...).
//   urgent  lets it through quiet hours when "urgent alerts" is on.
// Types the Alerts settings know: see TYPES in ./index.mjs. Unknown types
// are delivered under the generic 'system' toggle.
//
// Calls made before the notifier starts (or when push isn't set up) are
// dropped, so modules can call this unconditionally.
let target = null;

export function notify(type, payload = {}) {
  if (!target) return Promise.resolve({ sent: 0, reason: 'notifier not started' });
  return Promise.resolve()
    .then(() => target.notify(type, payload))
    .catch((err) => {
      console.warn(`[notify] ${type}: ${err.message}`);
      return { sent: 0, reason: err.message };
    });
}
notify.clear = (type, key) => (target ? target.clear(type, key) : Promise.resolve());

export function attachNotifier(n) {
  target = n;
}
