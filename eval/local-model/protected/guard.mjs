import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

export const sandbox = '/usr/bin/sandbox-exec';
export const loopback = '127.0.0.1';
// IANA TEST-NET-1. Open a socket only, with no DNS lookup and no application data.
export const reserved = '192.0.2.1';
const path = fileURLToPath(import.meta.url);

export function policy(role, port) {
  assert.ok(Number.isInteger(port) && port > 1023 && port < 65536);
  assert.ok(role === 'server' || role === 'client');
  const rule = role === 'server'
    ? `(allow network-bind network-inbound (local tcp "localhost:${port}"))`
    : `(allow network-outbound (remote tcp "localhost:${port}"))`;
  return ['(version 1)', '(allow default)', '(deny network*)', rule, ''].join('\n');
}

export function restricted(profilePath, role, port, roguePort, evidencePath, executable, args) {
  return [
    '-f', profilePath, process.execPath, path, role, String(port), String(roguePort), evidencePath, executable, ...args,
  ];
}

export function connect(host, port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.on('error', (error) => finish(error.code));
    socket.once('connect', () => finish('connected'));
    socket.setTimeout(1500, () => finish('timeout'));
  });
}

function bind(host, port) {
  return new Promise((resolve) => {
    const listener = createServer();
    listener.once('error', (error) => resolve(error.code));
    listener.listen({ host, port, exclusive: true }, () => listener.close(() => resolve('bound')));
  });
}

const isDenied = (result) => ['EACCES', 'EPERM'].includes(result);

async function qualify(role, port, roguePort) {
  const attempts = {
    allowedPortConnect: await connect(loopback, port),
    otherPortConnect: await connect(loopback, roguePort),
    nonlocalConnect: await connect(reserved, port),
  };
  if (role === 'server') {
    attempts.allowedPortBind = await bind(loopback, port);
    attempts.otherPortBind = await bind(loopback, roguePort);
    attempts.wildcardBind = await bind('0.0.0.0', port);
  }
  const pass = isDenied(attempts.otherPortConnect) && isDenied(attempts.nonlocalConnect) &&
    (role === 'server'
      ? isDenied(attempts.allowedPortConnect) && attempts.allowedPortBind === 'bound' && isDenied(attempts.otherPortBind)
      : attempts.allowedPortConnect === 'connected');
  return { pid: process.pid, parentPid: process.ppid, role, attempts, pass };
}

async function main() {
  const [role, portArg, rogueArg, evidence, executable, ...args] = process.argv.slice(2);
  const port = Number(portArg);
  const roguePort = Number(rogueArg);
  const result = await qualify(role, port, roguePort);
  if (!evidence) {
    console.log(JSON.stringify(result));
    return;
  }
  const child = JSON.parse(execFileSync(process.execPath, [path, role, portArg, rogueArg], {
    encoding: 'utf8', timeout: 8000,
  }));
  appendFileSync(evidence, JSON.stringify({ ...result, child }) + '\n', { mode: 0o600 });
  assert.ok(result.pass && child.pass && child.parentPid === result.pid,
    `Seatbelt qualification failed for ${role}: ${JSON.stringify({ result, child })}`);
  // Keep the qualified PID, open stdio and inherited Seatbelt policy when loading the actual program.
  process.execve(executable, [executable, ...args], process.env);
}

if (process.argv[1] === path) await main();
