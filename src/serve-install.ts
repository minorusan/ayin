/**
 * `ayin serve install` — start `ayin serve` when the machine boots, on each OS the way that OS does it.
 *
 *   Linux    a systemd USER unit, restarted when it exits. KillMode=process: a daemon restart must not
 *            take its sessions with it (they are adopted again). Starting at boot WITHOUT a login needs
 *            lingering, which only root can grant — the command for it is printed, not run.
 *   macOS    a launchd agent in ~/Library/LaunchAgents, RunAtLoad + KeepAlive.
 *   Windows  a hidden launcher in the Startup folder: runs at logon. Not restarted if it dies — the
 *            Startup folder has no supervisor.
 *
 * The unit runs THIS node and THIS entry point, and carries this shell's PATH: a service starts with a
 * minimal PATH, and a session's `bash` needs the operator's git, node and compilers.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, platform, userInfo } from 'node:os';
import { join } from 'node:path';

function run(cmd: string, args: string[]): void {
  execFileSync(cmd, args, { stdio: 'inherit' });
}

/** A systemd double-quoted word: backslash and quote escaped, `%` doubled (systemd's specifier prefix). */
function sdq(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

export function installServeService(): number {
  const node = process.execPath;
  const entry = process.argv[1];
  const path = process.env.PATH ?? '';
  const os = platform();

  if (os === 'linux') {
    const dir = join(homedir(), '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    const unit = join(dir, 'ayin-serve.service');
    writeFileSync(unit, [
      '[Unit]',
      'Description=ayin serve — starts ayin sessions for a client on the network',
      'After=network-online.target',
      '',
      '[Service]',
      // Quoted: systemd splits unquoted words on spaces, and a path with one would not start.
      `ExecStart=${sdq(node)} ${sdq(entry)} serve`,
      `Environment=${sdq(`PATH=${path}`)}`,
      `WorkingDirectory=${homedir()}`,
      'Restart=always',
      'RestartSec=5',
      'KillMode=process',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'), 'utf-8');
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', 'ayin-serve.service']);
    process.stdout.write(`installed ${unit} and started it.\n`
      + `To start at boot before anyone logs in: sudo loginctl enable-linger ${userInfo().username}\n`
      + 'Logs: journalctl --user -u ayin-serve -f\n');
    return 0;
  }

  if (os === 'darwin') {
    const dir = join(homedir(), 'Library', 'LaunchAgents');
    mkdirSync(dir, { recursive: true });
    const label = 'dev.ayin.serve';
    const plist = join(dir, `${label}.plist`);
    const logFile = join(homedir(), '.ayin-cli', 'serve', 'daemon.log');
    mkdirSync(join(homedir(), '.ayin-cli', 'serve'), { recursive: true });
    const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${esc(node)}</string><string>${esc(entry)}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(path)}</string></dict>
  <key>WorkingDirectory</key><string>${esc(homedir())}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict></plist>
`, 'utf-8');
    const uid = String(userInfo().uid);
    // bootout of an agent that was never loaded fails; that is the first-install case, not an error.
    try { execFileSync('launchctl', ['bootout', `gui/${uid}/${label}`], { stdio: 'ignore' }); } catch { /* not loaded */ }
    run('launchctl', ['bootstrap', `gui/${uid}`, plist]);
    process.stdout.write(`installed ${plist} and started it. Log: ${logFile}\n`);
    return 0;
  }

  if (os === 'win32') {
    const appData = process.env.APPDATA;
    if (!appData) throw new Error('APPDATA is not set — cannot find the Startup folder');
    const dir = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbs = join(dir, 'ayin-serve.vbs');
    const q = (s: string): string => s.replace(/"/g, '""');
    // Window style 0: no console window. False: do not wait.
    writeFileSync(vbs, `CreateObject("WScript.Shell").Run """${q(node)}"" ""${q(entry)}"" serve", 0, False\r\n`, 'utf-8');
    run('wscript', [vbs]);
    process.stdout.write(`installed ${vbs} and started it. It runs at logon; it is not restarted if it exits.\n`);
    return 0;
  }

  process.stderr.write(`ayin serve install: no service recipe for ${os} — run \`ayin serve\` under your own supervisor.\n`);
  return 1;
}
