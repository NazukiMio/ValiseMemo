// The host agent's process id, for binding a per-session MCP server to the session its hooks registered
// (P1 Q3). Hooks and stdio MCP servers are children of the host process; we walk up a few levels to the first
// ancestor whose command name matches, because a shell may sit in between.

import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

function parentOf(pid: number): { ppid: number; comm: string } | null {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const m = /^(\d+)\s+(.*)$/.exec(out);
    return m ? { ppid: Number(m[1]), comm: basename(m[2]!.trim()) } : null;
  } catch {
    return null;
  }
}

function commOf(pid: number): string | null {
  try {
    return basename(execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 500, stdio: ['ignore', 'pipe', 'ignore'] }).trim()) || null;
  } catch {
    return null;
  }
}

/** First ancestor named one of `names` (default: claude), at most `depth` levels up; else the direct parent. */
export function findHostPid(names: readonly string[] = ['claude'], depth = 4, start = process.ppid): { pid: number; matched: boolean; chain: string[] } {
  const chain: string[] = [];
  if (process.platform === 'win32') return { pid: start, matched: false, chain };
  let pid = start;
  for (let i = 0; i < depth && pid > 1; i++) {
    const comm = commOf(pid);
    chain.push(`${pid}:${comm ?? '?'}`);
    if (comm && names.includes(comm)) return { pid, matched: true, chain };
    const up = parentOf(pid);
    if (!up) break;
    pid = up.ppid;
  }
  return { pid: start, matched: false, chain };
}
