// Opt-in test preloader. Inherit through NODE_OPTIONS, never ship in a client.
const net = process.getBuiltinModule('node:net');
const dns = process.getBuiltinModule('node:dns');
const dgram = process.getBuiltinModule('node:dgram');
const local = host => host == null || ['localhost', '127.0.0.1', '::1', '[::1]', '::ffff:127.0.0.1'].includes(String(host).toLowerCase());
function reject() { throw new Error('External network denied in isolated tests'); }
function protect(object, key, check) {
  const original = object[key];
  object[key] = function (...args) {
    check(...args);
    return Reflect.apply(original, this, args);
  };
}
protect(net.Socket.prototype, 'connect', (...args) => {
  const [options] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
  if (options.path && process.platform === 'win32' && !/^\/\/[.?]\/pipe\//i.test(options.path.replaceAll('\\', '/'))) reject();
  if (!local(options.host)) reject();
});
for (const target of [dns, dns.promises]) {
  for (const name of Object.keys(target).filter(key => /^(lookup$|resolve|reverse)/.test(key))) {
    if (typeof target[name] === 'function') protect(target, name, host => { if (!local(host)) reject(); });
  }
}
protect(dgram.Socket.prototype, 'send', reject);
process.getBuiltinModule('node:module').syncBuiltinESMExports();
