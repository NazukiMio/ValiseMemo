#!/usr/bin/env -S node --no-warnings
// `valise` command. Store commands (inspect / forget / export / tier / approve / privacy) run in core;
// `valise hermes ...` is handed to the @valisememo/hermes package when it is installed.
const HERMES_USAGE = `Hermes:
  hermes init --profile-dir <dir>     create a new Hermes trial profile with the ValiseMemo plugin linked
`;

const argv = process.argv.slice(2);

if (argv[0] === 'hermes') {
  let hermes;
  try {
    hermes = await import('@valisememo/hermes/init.ts');
  } catch (e) {
    if (e?.code !== 'ERR_MODULE_NOT_FOUND' && e?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e;
    process.stderr.write('valise hermes: the @valisememo/hermes package is not installed\n');
    process.exit(1);
  }
  process.exitCode = await hermes.runHermesCli(argv.slice(1));
} else if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
  const { USAGE } = await import('../src/control/cli.ts');
  process.stdout.write(`${USAGE}\n${HERMES_USAGE}`);
} else {
  await import('../src/control/valise.ts'); // reads process.argv and sets the exit code
}
