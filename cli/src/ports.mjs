import net from 'node:net';
export function isPortFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '0.0.0.0', exclusive: true }, () => server.close(() => resolve(true)));
  });
}
// Call under withLock; persist the reservation before releasing the lock.
export async function allocatePorts(keys, states, range = [21000, 21999], reserved = []) {
  const used = new Set([...states.flatMap(e => Object.values(e.ports || {})), ...reserved]);
  const result = {};
  let next = range[0];
  for (const key of keys) {
    while (next <= range[1] && (used.has(next) || !await isPortFree(next))) next++;
    if (next > range[1]) throw new Error('No free testbed ports in configured range');
    result[key] = next; used.add(next++);
  }
  return result;
}
