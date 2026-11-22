// The external session id the v2 API hands to hosts: stable for one (agent, host session), across rollovers.
// Kept in its own tiny module so a hook process can compute it without loading the memory runtime.
import { createHash } from 'node:crypto';

export function sessionHandle(agent: string, hostSessionId: string): string {
  return 'vs_' + createHash('sha256').update(`${agent}\0${hostSessionId}`).digest('hex').slice(0, 20);
}
